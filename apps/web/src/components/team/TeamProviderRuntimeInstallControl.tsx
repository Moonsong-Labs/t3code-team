import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT, useMessages } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

/**
 * Inline runtime installer for virtual `team:<teamId>:*` provider instances whose CLI/runtime
 * is missing on the target environment (e.g. Antigravity ACP runtime on a local machine).
 */
export function TeamProviderRuntimeInstallControl({
  environmentId,
  instanceId,
  providerName,
  installLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providerName: string;
  readonly installLabel?: string | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    messages,
  );
  const installation = installQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const [pending, setPending] = useState(false);
  const [startedOperationId, setStartedOperationId] = useState<string | null>(null);
  const pendingRef = useRef(false);

  const installActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const refreshingAfterInstall =
    installation?.phase === "succeeded" &&
    installation.operationId !== null &&
    installation.operationId === startedOperationId;

  const progressText = refreshingAfterInstall
    ? gt`Checking ${{ name: providerName }}.`
    : installation?.phase === "downloading"
      ? installation.totalBytes !== null && installation.totalBytes > 0
        ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB.`
        : installation.downloadedBytes > 0
          ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB.`
          : gt`Installing…`
      : installation?.phase === "extracting"
        ? gt`Extracting ${{ name: providerName }}.`
        : installation?.phase === "verifying"
          ? gt`Checking ${{ name: providerName }}.`
          : null;

  const failedMessage =
    installation?.phase === "failed"
      ? (installation.message ?? installQuery.error)
      : installQuery.error;

  const reportFailure = (title: string, failure: unknown) => {
    const description =
      failure instanceof Error ? (thrownErrorMessage(failure, m) ?? failure.message) : undefined;
    toastManager.add({
      type: "error",
      title,
      ...(description && description !== title ? { description } : {}),
    });
  };

  const handleInstall = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    const settled = await settlePromise(() => startInstall(target));
    pendingRef.current = false;
    setPending(false);
    if (settled._tag === "Failure") {
      reportFailure(gt`Provider setup failed. Try again.`, undefined);
      return;
    }
    if (settled.value._tag === "Success") {
      setStartedOperationId(settled.value.value.operationId ?? null);
      return;
    }
    if (!isAtomCommandInterrupted(settled.value)) {
      reportFailure(gt`Provider setup failed.`, squashAtomCommandFailure(settled.value));
    }
  };

  const handleCancel = async () => {
    const operationId = installation?.operationId;
    if (!operationId || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    const settled = await settlePromise(() =>
      cancelInstall({ environmentId, input: { instanceId, operationId } }),
    );
    pendingRef.current = false;
    setPending(false);
    if (settled._tag === "Failure") {
      reportFailure(gt`Provider setup failed. Try again.`, undefined);
      return;
    }
    if (settled.value._tag === "Failure" && !isAtomCommandInterrupted(settled.value)) {
      reportFailure(gt`Provider setup failed.`, squashAtomCommandFailure(settled.value));
    }
  };

  const resolvedInstallLabel = installLabel ?? gt`Install ${{ name: providerName }}`;

  if (installActive || refreshingAfterInstall) {
    return (
      <div className="inline-flex flex-wrap items-center gap-2">
        <span
          role="status"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
        >
          <Spinner className="size-3" />
          {progressText}
        </span>
        {installActive && installation?.operationId ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => void handleCancel()}
            data-testid={`team-provider-install-cancel-${environmentId}-${instanceId}`}
          >
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      {failedMessage ? (
        <span role="alert" className="text-xs text-destructive">
          {failedMessage}
        </span>
      ) : null}
      <Button
        type="button"
        size="xs"
        disabled={pending}
        onClick={() => void handleInstall()}
        data-testid={`team-provider-install-${environmentId}-${instanceId}`}
      >
        {pending ? <Spinner className="size-3" /> : <DownloadIcon className="size-3" />}
        {resolvedInstallLabel}
      </Button>
    </div>
  );
}
