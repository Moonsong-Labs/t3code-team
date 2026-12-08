import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TeamMemberCodexAuthStatus,
  TeamMemberCodexLoginStatusResult,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CheckCircle2Icon, ExternalLinkIcon, KeyRoundIcon, LogOutIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { confirmTeamDestructiveAction } from "./confirmTeamDestructiveAction";

export function TeamMemberCodexCard({
  environmentId,
  myCodexAuth = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly myCodexAuth?: TeamMemberCodexAuthStatus | null;
}) {
  const gt = useGT();
  const runStartMyCodexLogin = useAtomCommand(teamEnvironment.startMyCodexLogin, {
    reportFailure: false,
  });
  const runGetMyCodexLoginStatus = useAtomCommand(teamEnvironment.getMyCodexLoginStatus, {
    reportFailure: false,
  });
  const runCancelMyCodexLogin = useAtomCommand(teamEnvironment.cancelMyCodexLogin, {
    reportFailure: false,
  });
  const runDisconnectMyCodex = useAtomCommand(teamEnvironment.disconnectMyCodex, {
    reportFailure: false,
  });

  const [codexLoginFlow, setCodexLoginFlow] = useState<TeamMemberCodexLoginStatusResult | null>(
    null,
  );
  const [startingCodexLogin, setStartingCodexLogin] = useState(false);
  const [disconnectingCodex, setDisconnectingCodex] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollGenerationRef = useRef(0);
  const mountedRef = useRef(true);

  const stopPolling = () => {
    pollGenerationRef.current += 1;
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active Codex device-code polling and invalidates in-flight continuations on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollGenerationRef.current += 1;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const reportError = (title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? title,
    });
  };

  const pollOnce = async (generation: number) => {
    const result = await runGetMyCodexLoginStatus({ environmentId, input: {} });
    if (!mountedRef.current || pollGenerationRef.current !== generation) {
      return;
    }
    if (result._tag !== "Success") {
      stopPolling();
      return;
    }
    const status = result.value;
    setCodexLoginFlow(status);
    if (status.status === "pending") {
      pollTimerRef.current = setTimeout(() => {
        void pollOnce(generation);
      }, 2_000);
      return;
    }
    stopPolling();
    if (status.status === "completed") {
      setCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`ChatGPT Enterprise account connected for Codex`,
      });
    } else if (status.status === "failed" && status.error) {
      reportError(gt`Codex sign-in failed`, new Error(status.error));
    }
  };

  const handleStartLogin = async () => {
    stopPolling();
    const generation = pollGenerationRef.current;
    setStartingCodexLogin(true);
    const result = await runStartMyCodexLogin({
      environmentId,
      input: { mode: "deviceCode" },
    });
    if (!mountedRef.current || pollGenerationRef.current !== generation) {
      return;
    }
    setStartingCodexLogin(false);
    if (result._tag === "Success") {
      setCodexLoginFlow(result.value);
      if (result.value.status === "pending") {
        pollTimerRef.current = setTimeout(() => {
          void pollOnce(generation);
        }, 2_000);
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not start Codex sign-in`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelLogin = async () => {
    stopPolling();
    await runCancelMyCodexLogin({ environmentId, input: {} });
    if (mountedRef.current) {
      setCodexLoginFlow(null);
    }
  };

  const handleDisconnect = async () => {
    const confirmed = await confirmTeamDestructiveAction(
      gt`Disconnect your ChatGPT Enterprise account from Codex on this Team Server?`,
    );
    if (!confirmed || !mountedRef.current) return;
    stopPolling();
    setDisconnectingCodex(true);
    const result = await runDisconnectMyCodex({ environmentId, input: {} });
    if (!mountedRef.current) return;
    setDisconnectingCodex(false);
    if (result._tag === "Success") {
      setCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`Disconnected Codex account`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not disconnect Codex account`, squashAtomCommandFailure(result));
    }
  };

  const effectiveCodexAuth = myCodexAuth ?? null;
  const isConnected = effectiveCodexAuth?.connected === true;
  const isPending = !isConnected && codexLoginFlow?.status === "pending";

  return (
    <div
      className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5"
      data-testid="team-member-codex-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium">
            <T>Your Codex account</T>
          </span>
          {isConnected ? (
            <Badge variant="success" size="sm" data-testid="team-member-codex-connected">
              <CheckCircle2Icon className="mr-1 size-3" />
              <T>Connected</T>
            </Badge>
          ) : (
            <Badge variant="outline" size="sm" data-testid="team-member-codex-not-connected">
              <T>Not connected</T>
            </Badge>
          )}
          {isConnected && effectiveCodexAuth?.planType ? (
            <Badge variant="secondary" size="sm">
              {effectiveCodexAuth.planType}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {isConnected ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disconnectingCodex}
              onClick={() => void handleDisconnect()}
              data-testid="team-member-codex-disconnect"
            >
              {disconnectingCodex ? <Spinner className="size-3" /> : <LogOutIcon />}
              <T>Disconnect</T>
            </Button>
          ) : isPending ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void handleCancelLogin()}
              data-testid="team-member-codex-cancel"
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={startingCodexLogin}
              onClick={() => void handleStartLogin()}
              data-testid="team-member-codex-connect"
            >
              {startingCodexLogin ? <Spinner className="size-3" /> : <KeyRoundIcon />}
              <T>Connect ChatGPT account</T>
            </Button>
          )}
        </div>
      </div>

      {isConnected ? (
        <p className="text-xs text-muted-foreground">
          {effectiveCodexAuth?.accountLabel ? (
            <T>
              Signed in as <Var>{effectiveCodexAuth.accountLabel}</Var> in your isolated Codex
              profile.
            </T>
          ) : (
            <T>Signed in with your own isolated ChatGPT Codex profile.</T>
          )}
        </p>
      ) : isPending && codexLoginFlow?.verificationUrl ? (
        <div
          className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
          data-testid="team-member-codex-device-flow"
        >
          <p className="text-muted-foreground">
            <T>
              Open the verification link in your browser and enter this one-time code to connect
              your own ChatGPT Enterprise account:
            </T>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {codexLoginFlow.userCode ? (
              <code
                className="rounded border border-border bg-background px-2 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                data-testid="team-member-codex-user-code"
              >
                {codexLoginFlow.userCode}
              </code>
            ) : null}
            <a
              href={codexLoginFlow.verificationUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
            >
              <span>{codexLoginFlow.verificationUrl}</span>
              <ExternalLinkIcon className="size-3" />
            </a>
          </div>
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Spinner className="size-3" />
            <span>
              <T>Waiting for sign-in confirmation…</T>
            </span>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>
            Optional. Teammates without a ChatGPT Enterprise account can use all other configured
            Team Providers seamlessly.
          </T>
        </p>
      )}
    </div>
  );
}
