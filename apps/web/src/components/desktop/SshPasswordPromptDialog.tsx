import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopSshPasswordPromptRequest,
  DesktopSshHostKeyPromptRequest,
} from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { type M, msg, T, useGT, Var } from "gt-react";
import { useId, useRef, useState, useSyncExternalStore } from "react";

import { m } from "../../i18n/messages";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

type SshPromptRequest = DesktopSshPasswordPromptRequest | DesktopSshHostKeyPromptRequest;

function describeSshTarget(request: SshPromptRequest): string {
  const host = request.destination.includes(":") ? `[${request.destination}]` : request.destination;
  const target = request.username ? `${request.username}@${host}` : host;
  return "port" in request && request.port !== null ? `${target}:${request.port}` : target;
}

function formatRemainingSeconds(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function getPromptErrorMessage(error: unknown, m: M): string {
  const message = thrownErrorMessage(error, m) ?? m(msg("SSH verification prompt failed."));
  return message.includes("expired") || message.includes("no longer pending")
    ? m(msg("This SSH verification prompt expired. Try connecting again."))
    : message;
}

let promptQueue: readonly SshPromptRequest[] = [];
const promptQueueListeners = new Set<() => void>();

function setPromptQueue(next: readonly SshPromptRequest[]) {
  promptQueue = next;
  for (const listener of promptQueueListeners) listener();
}

/**
 * Queues the desktop's SSH prompts for the life of the page, so a prompt
 * that arrives while no dialog is mounted still waits for one.
 */
export function startSshPromptQueue(): () => void {
  const bridge = window.desktopBridge;
  if (!bridge) return () => undefined;
  const enqueue = (request: SshPromptRequest) => {
    if (promptQueue.some((queued) => queued.requestId === request.requestId)) return;
    setPromptQueue([...promptQueue, request]);
  };
  const stopPrompts = bridge.onSshPasswordPrompt(enqueue);
  const stopHostKeys = bridge.onSshHostKeyPrompt?.(enqueue);
  const stopSettled = bridge.onSshPasswordPromptSettled(removeSshPrompt);
  return () => {
    stopPrompts();
    stopHostKeys?.();
    stopSettled();
  };
}

function subscribePromptQueue(listener: () => void): () => void {
  promptQueueListeners.add(listener);
  return () => {
    promptQueueListeners.delete(listener);
  };
}

const readPromptQueue = () => promptQueue;

function removeSshPrompt(requestId: string) {
  if (!promptQueue.some((request) => request.requestId === requestId)) return;
  setPromptQueue(promptQueue.filter((request) => request.requestId !== requestId));
}

export function SshPromptDialog() {
  const queue = useSyncExternalStore(subscribePromptQueue, readPromptQueue, readPromptQueue);
  const currentRequest = queue[0] ?? null;

  if (!currentRequest) {
    return null;
  }

  if ("fingerprint" in currentRequest) {
    return <SshHostKeyPromptDialog key={currentRequest.requestId} request={currentRequest} />;
  }
  return <ActiveSshPasswordPrompt key={currentRequest.requestId} request={currentRequest} />;
}

function useSshPrompt<Answer>(
  request: SshPromptRequest,
  resolve: (requestId: string, answer: Answer | null) => Promise<void> | undefined,
) {
  const gt = useGT();
  const [isResponding, setIsResponding] = useState(false);
  const [responseError, setResponseError] = useState<string | null>(null);
  const isRespondingRef = useRef(false);

  const expiresAtMs = Date.parse(request.expiresAt);
  const now = useNowSecond();
  const isExpired = useDeadlinePassed(Number.isFinite(expiresAtMs) ? expiresAtMs : null);
  const remainingMs = Number.isFinite(expiresAtMs)
    ? isExpired
      ? 0
      : Math.max(0, expiresAtMs - now)
    : null;
  const remainingSeconds = remainingMs === null ? null : Math.floor(remainingMs / 1_000);
  const remainingLabel =
    remainingSeconds === null ? null : formatRemainingSeconds(remainingSeconds);
  const visibleResponseError = isExpired
    ? gt`This SSH verification prompt expired. Try connecting again.`
    : responseError;

  const respond = async (answer: Answer | null) => {
    if (isRespondingRef.current) {
      return;
    }

    const requestId = request.requestId;
    if (answer !== null && isExpired) {
      setResponseError(gt`This SSH verification prompt expired. Try connecting again.`);
      return;
    }

    isRespondingRef.current = true;
    setIsResponding(true);
    setResponseError(null);
    const result = await settlePromise(async () => resolve(requestId, answer));
    if (AsyncResult.isSuccess(result) || answer === null) {
      removeSshPrompt(requestId);
    } else {
      setResponseError(getPromptErrorMessage(Cause.squash(result.cause), m));
    }
    isRespondingRef.current = false;
    setIsResponding(false);
  };

  const dismissExpiredPrompt = () => {
    removeSshPrompt(request.requestId);
  };

  const cancelPrompt = () => {
    if (isExpired) {
      dismissExpiredPrompt();
      return;
    }
    void respond(null);
  };

  return { isResponding, isExpired, visibleResponseError, remainingLabel, respond, cancelPrompt };
}

function SshHostKeyPromptDialog({ request }: { readonly request: DesktopSshHostKeyPromptRequest }) {
  const gt = useGT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { isResponding, isExpired, visibleResponseError, remainingLabel, respond, cancelPrompt } =
    useSshPrompt<boolean>(request, (id, approved) =>
      window.desktopBridge?.resolveSshHostKeyPrompt(id, approved === true),
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancelPrompt();
      }}
    >
      <DialogPopup initialFocus={cancelRef} showCloseButton={false}>
        <DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <DialogTitle>
              <T>Verify SSH host key</T>
            </DialogTitle>
            {remainingLabel || isExpired ? (
              <span
                className={
                  isExpired
                    ? "shrink-0 text-xs font-medium text-destructive"
                    : "shrink-0 text-xs tabular-nums text-muted-foreground"
                }
              >
                {isExpired ? gt`Expired` : remainingLabel}
              </span>
            ) : null}
          </div>
          <DialogDescription>
            <T>
              Before trusting this host, check the entire fingerprint with your server
              administrator.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <div className="space-y-4 text-sm">
            <div className="space-y-1 break-all">
              <p className="font-mono font-medium select-text" dir="ltr">
                {describeSshTarget(request)}
              </p>
              <p className="font-mono text-xs text-muted-foreground select-text" dir="ltr">
                {request.host}
              </p>
            </div>
            <div className="space-y-2 rounded-lg border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{request.algorithm}</span>
                <Button
                  size="sm"
                  variant="outline"
                  type="button"
                  onClick={() => copyToClipboard(request.fingerprint)}
                >
                  {isCopied ? gt`Copied` : gt`Copy fingerprint`}
                </Button>
              </div>
              <code className="block font-mono text-sm break-all select-all" dir="ltr">
                {request.fingerprint}
              </code>
            </div>
            <p className="text-muted-foreground">
              <T>
                Trusting this host saves its key in your local SSH <code>known_hosts</code> file.
              </T>
            </p>
            {visibleResponseError ? (
              <p role="alert" className="text-destructive">
                {visibleResponseError}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            ref={cancelRef}
            disabled={isResponding}
            type="button"
            variant="outline"
            onClick={cancelPrompt}
          >
            {isExpired ? gt`Dismiss` : gt`Cancel`}
          </Button>
          <Button
            disabled={isResponding || isExpired}
            type="button"
            onClick={() => void respond(true)}
          >
            <T>Trust host &amp; continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ActiveSshPasswordPrompt({
  request,
}: {
  readonly request: DesktopSshPasswordPromptRequest;
}) {
  const gt = useGT();
  const [password, setPassword] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formId = useId();
  const { isResponding, isExpired, visibleResponseError, remainingLabel, respond, cancelPrompt } =
    useSshPrompt<string>(request, (id, answer) =>
      window.desktopBridge?.resolveSshPasswordPrompt(id, answer),
    );
  const target = describeSshTarget(request);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancelPrompt();
        }
      }}
    >
      <DialogPopup className="max-w-md" initialFocus={inputRef} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>SSH verification required</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Enter the password or verification code required by{" "}
              <code>
                <Var>{target}</Var>
              </code>
              . T3 Code passes your response to the local SSH process and keeps it in memory to
              reuse for this host. T3 Code does not write it to disk.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <form
            className="space-y-3"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void respond(password);
            }}
          >
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm font-medium text-foreground">{request.prompt}</p>
                {remainingLabel ? (
                  <span
                    className={
                      isExpired
                        ? "shrink-0 text-xs font-medium text-destructive"
                        : "shrink-0 text-xs text-muted-foreground"
                    }
                  >
                    {isExpired ? gt`Expired` : remainingLabel}
                  </span>
                ) : null}
              </div>
              <Input
                ref={inputRef}
                autoComplete="current-password"
                disabled={isResponding || isExpired}
                name="ssh-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {visibleResponseError ? (
              <p className="text-sm text-destructive">{visibleResponseError}</p>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>
                  SSH keys may replace a password, but your server can still require a verification
                  code.
                </T>
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button disabled={isResponding} type="button" variant="outline" onClick={cancelPrompt}>
            {isExpired ? gt`Dismiss` : gt`Cancel`}
          </Button>
          <Button disabled={isResponding || isExpired} form={formId} type="submit">
            <T>Continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
