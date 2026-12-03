import { SettingsRow } from "../settings/settingsLayout";
import type { UpstreamMigrationStatus } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";

function useUpstreamMigrationStatus() {
  const [status, setStatus] = useState<UpstreamMigrationStatus | null>(null);
  const [error, setError] = useState(false);
  const bridge = window.desktopBridge;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the mounted desktop setup UI with the native migration status through IPC.
  useEffect(() => {
    if (!bridge?.getUpstreamMigrationStatus) return;
    let active = true;
    void bridge.getUpstreamMigrationStatus().then(
      (value) => {
        if (active) setStatus(value);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [bridge]);
  return {
    status,
    setStatus,
    error,
    loading: Boolean(bridge?.getUpstreamMigrationStatus) && status === null && !error,
  };
}

function UpstreamSetup({
  status,
  onRefresh,
  late = false,
}: {
  status: UpstreamMigrationStatus;
  onRefresh: (status: UpstreamMigrationStatus) => void;
  late?: boolean;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const complete = async (mode: "separate" | "unified") => {
    if (mode === "unified" && status.hasLocalPersonalData && !confirm) {
      setConfirm(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await window.desktopBridge!.completeUpstreamSetup({
        mode,
        allowOverwrite: confirm,
      });
      setError(
        result.imported
          ? gt("Import complete. {count} remote environments need re-authentication. Restarting…", {
              count: result.remoteEnvironmentsNeedingReauth,
            })
          : gt("Setup complete. Restarting…"),
      );
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message.includes("upstream connection catalog")
          ? gt(
              "The encrypted upstream connection catalog could not be imported. Your data and existing Team connections are unchanged. Use the separate app until your upstream remote connection details can be recovered.",
            )
          : gt(
              "Setup could not complete. Quit upstream T3 Code, check again, and retry. Your original data is preserved.",
            ),
      );
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <p>
        {gt(
          "Keep T3 Code for personal use, or import its data into T3 Code Team. Upstream data and worktrees stay in place as a backup.",
        )}
      </p>
      <div className="grid gap-3">
        {!late ? (
          <Button disabled={busy} onClick={() => void complete("separate")}>
            {gt("Separate app: Teams only (Recommended)")}
          </Button>
        ) : null}
        {status.running ? (
          <p role="alert">
            {gt("Upstream T3 Code is running. Quit it before importing your data.")}
          </p>
        ) : null}
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            void window
              .desktopBridge!.getUpstreamMigrationStatus()
              .then(onRefresh)
              .catch(() => setError(gt("Could not check upstream T3 Code. Please try again.")));
          }}
        >
          {gt("Check again")}
        </Button>
        {confirm ? (
          <p role="alert">
            {gt(
              "Import will replace existing local data and server settings in T3 Code Team. A recovery copy will be kept. Remote environments will need re-authentication. Continue?",
            )}
          </p>
        ) : null}
        <Button
          variant="outline"
          disabled={busy || status.running}
          onClick={() => void complete("unified")}
        >
          {confirm
            ? gt("Confirm import and restart")
            : late
              ? gt("Import data from upstream T3 Code")
              : gt("Unified app: Personal + Teams")}
        </Button>
        {confirm ? (
          <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
            {gt("Cancel")}
          </Button>
        ) : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

export function UpstreamSetupGate({ children }: { children: React.ReactNode }) {
  const gt = useGT();
  const { status, setStatus, loading, error } = useUpstreamMigrationStatus();
  const [continueWithoutImport, setContinueWithoutImport] = useState(false);
  if (loading) return null;
  if (!continueWithoutImport && (error || status?.setupRequired))
    return (
      <Dialog open disablePointerDismissal onOpenChange={() => {}}>
        <DialogPopup showCloseButton={false} className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{gt("Choose how to use T3 Code Team")}</DialogTitle>
            <DialogDescription>
              {status?.setupRequired
                ? gt("Your upstream T3 Code installation was detected.")
                : gt("Could not check upstream T3 Code. Please try again.")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {status ? (
              <UpstreamSetup status={status} onRefresh={setStatus} />
            ) : error ? (
              <>
                <p role="alert">{gt("Could not check upstream T3 Code. Please try again.")}</p>
                <Button onClick={() => window.location.reload()}>{gt("Check again")}</Button>
                <Button variant="outline" onClick={() => setContinueWithoutImport(true)}>
                  {gt("Continue without importing")}
                </Button>
              </>
            ) : (
              gt("Checking upstream T3 Code…")
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    );
  return children;
}

export function UpstreamMigrationSettings({ personalEnabled }: { personalEnabled: boolean }) {
  const gt = useGT();
  const { status, setStatus } = useUpstreamMigrationStatus();
  return (
    <SettingsRow
      title={personalEnabled ? gt("Unified: Personal + Teams") : gt("Separate: Teams only")}
    >
      {status?.imported && (status.remoteEnvironmentsNeedingReauth ?? 0) > 0 ? (
        <p>
          {gt("{count} imported remote environments need re-authentication.", {
            count: status.remoteEnvironmentsNeedingReauth ?? 0,
          })}
        </p>
      ) : null}
      {status?.detected && !status.imported && status.importAvailable !== false ? (
        <UpstreamSetup status={status} onRefresh={setStatus} late />
      ) : null}
    </SettingsRow>
  );
}
