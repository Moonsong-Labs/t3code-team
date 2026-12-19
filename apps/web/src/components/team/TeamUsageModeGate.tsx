import { UpstreamSetupGate } from "./UpstreamSetup";
import { useDirectTeamWeb, usePrimaryTeamWebPending } from "./useDirectTeamWeb";
import { useAtomValue } from "@effect/atom-react";
import { parseTeamJoinLink } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  connectionErrorText,
  connectionRoutes,
  connectionStatusTitle,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { useState } from "react";
import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import { useTeamStatesByEnvironment } from "~/state/team";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogAction,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { AddEnvironmentDialog } from "../settings/AddEnvironmentDialog";
import { TeamJoinForm } from "./TeamJoinForm";
import { TeamsSettings } from "./TeamsSettings";
import { useWorkspaceTeams } from "./TeamWorkspaceBar";
import {
  closeTeamJoinDialog,
  teamJoinDialogRequestAtom,
  type TeamJoinDialogRequest,
} from "./teamJoinDialogState";

function TeamConnectionDialog({
  environment,
  switchLabel,
  onSwitch,
}: {
  readonly environment: EnvironmentPresentation;
  readonly switchLabel: string;
  readonly onSwitch: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const retry = useAtomCommand(environmentCatalog.retryNow);
  const { connection, label, environmentId } = environment;
  const detail = connectionErrorText(connection, messages);
  return (
    <Dialog open disablePointerDismissal onOpenChange={() => {}}>
      <DialogPopup showCloseButton={false} className="max-w-md" data-testid="team-connection-gate">
        <DialogHeader>
          <DialogTitle>
            <span className="wrap-anywhere">{label}</span>
          </DialogTitle>
          <DialogDescription>
            <span role="status">{connectionStatusTitle(connection, messages)}</span>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {detail ? (
            <p
              className="mb-4 max-h-40 overflow-auto wrap-anywhere text-sm text-muted-foreground"
              role="alert"
            >
              {detail}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={onSwitch}>
              {switchLabel}
            </Button>
            <DialogAction onClick={() => void retry(environmentId)}>{gt`Retry`}</DialogAction>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function TeamUsageModeGateContent({
  inviteRequest,
  requireConnectedEnvironment = false,
}: {
  readonly inviteRequest?: TeamJoinDialogRequest;
  readonly requireConnectedEnvironment?: boolean;
}) {
  const directTeamWeb = useDirectTeamWeb();
  const primaryTeamPending = usePrimaryTeamWebPending();
  const gt = useGT();
  const navigate = useNavigate();
  const hydrated = useClientSettingsHydrated();
  const settings = useClientSettings();
  const teams = useWorkspaceTeams();
  const teamStates = useTeamStatesByEnvironment();
  const teamSnapshotKey = JSON.stringify(
    [...teamStates].map(([id, state]) => [id, state.team !== null]).sort(),
  );
  const [knownTeams, setKnownTeams] = useState({
    snapshotKey: teamSnapshotKey,
    environmentIds: new Set([...teamStates].flatMap(([id, state]) => (state.team ? [id] : []))),
    resolvedEnvironmentIds: new Set(teamStates.keys()),
  });
  if (knownTeams.snapshotKey !== teamSnapshotKey) {
    const environmentIds = new Set(knownTeams.environmentIds);
    for (const [id, state] of teamStates) {
      if (state.team) environmentIds.add(id);
      else environmentIds.delete(id);
    }
    setKnownTeams({
      snapshotKey: teamSnapshotKey,
      environmentIds,
      resolvedEnvironmentIds: new Set([...knownTeams.resolvedEnvironmentIds, ...teamStates.keys()]),
    });
  }
  const pendingInvite = useAtomValue(teamJoinDialogRequestAtom);
  const { environments, isReady } = useEnvironments();
  const [mode, setMode] = useState<"join" | "create">("join");
  const [inviteLink, setInviteLink] = useState("");
  const [addingServer, setAddingServer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [joining, setJoining] = useState(false);
  const [switching, setSwitching] = useState(false);
  const choose = async (personalWorkspaceEnabled: boolean) => {
    setError(null);
    setSaving(true);
    try {
      await updateClientSettings({
        personalWorkspaceEnabled,
        usageModeConfiguredAt: new Date().toISOString(),
      });
      setSwitching(false);
    } catch {
      setError(gt`Could not save your choice. Please try again.`);
    }
    setSaving(false);
  };
  if (directTeamWeb || primaryTeamPending || !hydrated || !isReady) return null;
  const unconfigured = settings.usageModeConfiguredAt === null;
  if (
    !unconfigured &&
    !joining &&
    !switching &&
    (settings.personalWorkspaceEnabled || teams.length > 0)
  )
    return null;

  const requestedSetup =
    switching || inviteRequest !== undefined || pendingInvite !== null || joining;
  const pending = environments.filter(
    ({ connection, entry, environmentId }) =>
      connection.phase !== "connected" &&
      entry.enabled &&
      (knownTeams.environmentIds.has(environmentId) ||
        !knownTeams.resolvedEnvironmentIds.has(environmentId)),
  );
  const boundTeam = pending.find(
    ({ entry, environmentId, serverConfig, connection }) =>
      knownTeams.environmentIds.has(environmentId) ||
      (!unconfigured &&
        (serverConfig?.environment.teamConfigured === true || connection.teamSignInRequired)) ||
      connectionRoutes(entry).some(
        ({ profile }) => Option.isSome(profile) && profile.value.teamMember,
      ),
  );
  // Relay routes have no profile, and older URL invitations did not record membership.
  const savedTeam =
    boundTeam ??
    (!unconfigured
      ? pending.find(({ entry }) =>
          connectionRoutes(entry).some(
            ({ target, profile }) =>
              target._tag === "RelayConnectionTarget" ||
              (Option.isSome(profile) &&
                (profile.value._tag === "SshConnectionProfile" ||
                  (!isDesktopLocalConnectionTarget(target) &&
                    !profile.value.learned &&
                    !profile.value.authorization))),
          ),
        )
      : undefined);
  if (!requestedSetup) {
    if (savedTeam && teams.length === 0) {
      if (
        environments.some(
          ({ connection, entry, environmentId, serverConfig }) =>
            entry.enabled &&
            connection.phase === "connected" &&
            serverConfig?.environment.teamConfigured !== false &&
            !knownTeams.resolvedEnvironmentIds.has(environmentId) &&
            !teamStates.has(environmentId),
        )
      )
        return null;
      return (
        <TeamConnectionDialog
          environment={savedTeam}
          switchLabel={unconfigured ? gt`Choose how to use T3 Code Team` : gt`Join another team`}
          onSwitch={() => setSwitching(true)}
        />
      );
    }
    if (
      requireConnectedEnvironment &&
      !environments.some(({ connection }) => connection.phase === "connected")
    )
      return null;
    const loading = environments.some(({ entry, environmentId, connection }) => {
      if (!entry.enabled || teamStates.has(environmentId)) return false;
      if (knownTeams.resolvedEnvironmentIds.has(environmentId))
        return knownTeams.environmentIds.has(environmentId);
      return (
        connection.phase === "connected" ||
        connection.phase === "connecting" ||
        (connection.phase === "reconnecting" && (!connection.error || connection.awaitingApproval))
      );
    });
    if (!unconfigured && loading) return null;
  }
  const parsed = parseTeamJoinLink(inviteLink);
  const invite = inviteRequest ?? pendingInvite ?? parsed;
  return (
    <Dialog open disablePointerDismissal onOpenChange={() => {}}>
      <DialogPopup
        showCloseButton={false}
        className={unconfigured ? "max-w-md" : "max-w-2xl"}
        data-testid={unconfigured ? "team-usage-mode-gate" : "team-company-gate"}
      >
        <DialogHeader>
          <DialogTitle>
            {unconfigured ? gt`How will you use T3 Code?` : gt`Connect your company workspace`}
          </DialogTitle>
          <DialogDescription>
            {unconfigured
              ? gt`Will you use T3 Code for personal projects as well, or exclusively for your company or organization?`
              : gt`Join an existing team or create a new team to continue.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {unconfigured ? (
            <div className="grid gap-3">
              <Button
                disabled={saving}
                data-testid="team-usage-personal"
                onClick={() => void choose(true)}
              >
                {gt`Personal + company / Personal use`}
              </Button>
              <Button
                disabled={saving}
                variant="outline"
                data-testid="team-usage-company"
                onClick={() => void choose(false)}
              >
                {gt`Company / Organization only`}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex gap-2" role="tablist" aria-label={gt`Team setup`}>
                <Button
                  role="tab"
                  aria-selected={mode === "join"}
                  variant={mode === "join" ? "default" : "outline"}
                  onClick={() => setMode("join")}
                >
                  {gt`Join a team`}
                </Button>
                <Button
                  role="tab"
                  aria-selected={mode === "create"}
                  variant={mode === "create" ? "default" : "outline"}
                  onClick={() => setMode("create")}
                >
                  {gt`Create a new team`}
                </Button>
              </div>
              {mode === "join" ? (
                <div className="space-y-4">
                  <label htmlFor="team-usage-invite" className="block text-xs font-medium">
                    {gt`Team invite link`}
                  </label>
                  <Input
                    id="team-usage-invite"
                    aria-label={gt`Team invite link`}
                    placeholder="t3code-team://team/join?..."
                    value={inviteLink}
                    onChange={(event) => setInviteLink(event.currentTarget.value)}
                  />
                  <TeamJoinForm
                    key={`${invite?.serverUrl ?? ""}:${invite?.sshHost ?? ""}:${invite?.token ?? ""}`}
                    initialServerUrl={invite?.serverUrl ?? ""}
                    initialSshHost={invite?.sshHost ?? null}
                    initialToken={invite?.token ?? ""}
                    initialPseudo={invite?.prefilledPseudo ?? null}
                    onSubmittingChange={setJoining}
                    onJoined={() => {
                      setSwitching(false);
                      closeTeamJoinDialog();
                      void navigate({ to: "/" });
                    }}
                  />
                </div>
              ) : (
                <>
                  <Button variant="outline" onClick={() => setAddingServer(true)}>
                    {gt`Connect to a Team Server`}
                  </Button>
                  <TeamsSettings
                    onboarding
                    onInitializingChange={setJoining}
                    onInitialized={() => {
                      setSwitching(false);
                      closeTeamJoinDialog();
                      void navigate({ to: "/" });
                    }}
                  />
                  <AddEnvironmentDialog
                    open={addingServer}
                    onOpenChange={setAddingServer}
                    routeTarget={null}
                    error={error}
                    onErrorChange={setError}
                    savedEnvironments={environments}
                  />
                </>
              )}
              <Button
                variant="link"
                disabled={saving}
                data-testid="team-enable-personal"
                onClick={() => void choose(true)}
              >
                {gt`Enable personal workspace instead`}
              </Button>
            </div>
          )}
          {!joining && (switching || (savedTeam && (inviteRequest || pendingInvite))) ? (
            <div className="mt-3">
              <Button
                variant="outline"
                onClick={() => {
                  setSwitching(false);
                  closeTeamJoinDialog();
                  if (inviteRequest) void navigate({ to: "/" });
                }}
              >{gt`Back`}</Button>
            </div>
          ) : null}
          {error ? (
            <p className="mt-3 text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function TeamUsageModeGate(props: Parameters<typeof TeamUsageModeGateContent>[0]) {
  return (
    <UpstreamSetupGate>
      <TeamUsageModeGateContent {...props} />
    </UpstreamSetupGate>
  );
}
