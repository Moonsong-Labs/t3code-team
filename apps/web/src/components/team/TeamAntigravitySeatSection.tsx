import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamAntigravityAuthMethod,
  TeamAntigravityLoginStatusResult,
  TeamAntigravitySeatMode,
  TeamId,
  TeamMember,
  TeamMemberAntigravityAuthStatus,
  TeamMemberId,
  TeamSharedAntigravityAuthStatus,
} from "@t3tools/contracts/team";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LaptopIcon,
  LogOutIcon,
  SendIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";

import { m } from "~/i18n/messages";
import { serverEnvironment } from "~/state/server";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { confirmTeamDestructiveAction } from "./confirmTeamDestructiveAction";
import { useCanShowLocalDeviceCodexPanel } from "./TeamMemberCodexCard";

function formatSeatModeLabel(mode: TeamAntigravitySeatMode, gt: ReturnType<typeof useGT>): string {
  switch (mode) {
    case "shared":
      return gt`Shared seat for the whole team`;
    case "per_member":
      return gt`Seat per team member`;
    case "disabled":
      return gt`Disabled`;
  }
}

function formatAuthMethodLabel(
  method: TeamAntigravityAuthMethod,
  gt: ReturnType<typeof useGT>,
): string {
  switch (method) {
    case "oauth-business":
      return gt`Gemini Enterprise (GCP)`;
    case "oauth-personal":
      return gt`Google Workspace / Gemini for Business`;
  }
}

function formatAuthMethodBadge(
  method: TeamAntigravityAuthMethod,
  gt: ReturnType<typeof useGT>,
): string {
  return method === "oauth-business" ? gt`Enterprise (GCP)` : gt`Workspace / Team`;
}

function isAntigravityFlowActive(status: TeamAntigravityLoginStatusResult["status"] | undefined) {
  return status === "starting" || status === "waiting" || status === "verifying";
}

interface AntigravityAuthCardProps {
  readonly testId: string;
  readonly title: string;
  readonly icon?: "laptop" | undefined;
  readonly description: string;
  readonly connectedDescription?: string | undefined;
  readonly authMethod: TeamAntigravityAuthMethod;
  readonly authStatus: TeamMemberAntigravityAuthStatus | TeamSharedAntigravityAuthStatus | null;
  readonly updaterPseudo?: string | null | undefined;
  readonly canAct: boolean;
  readonly connectLabel: string;
  readonly disconnectConfirmText: string;
  readonly connectedToastTitle: string;
  readonly disconnectedToastTitle: string;
  readonly onStartLogin: () => Promise<TeamAntigravityLoginStatusResult | null>;
  readonly onSubmitLogin: (
    flowId: string,
    response: string,
  ) => Promise<TeamAntigravityLoginStatusResult | null>;
  readonly onPollStatus: () => Promise<TeamAntigravityLoginStatusResult | null>;
  readonly onCancelLogin: () => Promise<void>;
  readonly onDisconnect: () => Promise<boolean>;
  readonly initialFlow?: TeamAntigravityLoginStatusResult | null | undefined;
  readonly onConnected?: (() => void) | undefined;
}

function AntigravitySeatAuthCard({
  testId,
  title,
  icon,
  description,
  connectedDescription,
  authMethod,
  authStatus,
  updaterPseudo = null,
  canAct,
  connectLabel,
  disconnectConfirmText,
  connectedToastTitle,
  disconnectedToastTitle,
  onStartLogin,
  onSubmitLogin,
  onPollStatus,
  onCancelLogin,
  onDisconnect,
  initialFlow = null,
  onConnected,
}: AntigravityAuthCardProps) {
  const gt = useGT();
  const [loginFlow, setLoginFlow] = useState<TeamAntigravityLoginStatusResult | null>(initialFlow);
  const [responseInput, setResponseInput] = useState("");
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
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

  const reportError = (errorTitle: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title: errorTitle,
      description: thrownErrorMessage(error, m) ?? errorTitle,
    });
  };

  const pollLoop = useEffectEvent(async (generation: number) => {
    while (mountedRef.current && pollGenerationRef.current === generation) {
      await new Promise<void>((resolve) => {
        pollTimerRef.current = setTimeout(() => {
          pollTimerRef.current = null;
          resolve();
        }, 2_000);
      });
      if (!mountedRef.current || pollGenerationRef.current !== generation) return;
      const status = await onPollStatus();
      if (!mountedRef.current || pollGenerationRef.current !== generation) return;
      if (status === null) {
        stopPolling();
        return;
      }
      setLoginFlow(status);
      if (isAntigravityFlowActive(status.status)) {
        continue;
      }
      stopPolling();
      if (status.status === "completed") {
        setLoginFlow(null);
        setResponseInput("");
        onConnected?.();
        toastManager.add({
          type: "success",
          title: connectedToastTitle,
        });
      } else if (status.status === "failed" && status.error) {
        reportError(gt`Antigravity sign-in failed`, new Error(status.error));
      }
      return;
    }
  });

  const hydrateActiveFlow = useEffectEvent(async (generation: number) => {
    if (!canAct || authStatus?.connected === true) return;
    const status = await onPollStatus();
    if (!mountedRef.current || pollGenerationRef.current !== generation || status === null) return;
    if (isAntigravityFlowActive(status.status)) {
      setLoginFlow(status);
      void pollLoop(generation);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates any active Antigravity OAuth flow on mount and cancels polling on unmount
  useEffect(() => {
    mountedRef.current = true;
    const generation = pollGenerationRef.current;
    void hydrateActiveFlow(generation);
    return () => {
      mountedRef.current = false;
      pollGenerationRef.current += 1;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const handleStart = async () => {
    stopPolling();
    const generation = pollGenerationRef.current;
    setStarting(true);
    setSubmitting(false);
    setResponseInput("");
    const status = await onStartLogin();
    if (!mountedRef.current || pollGenerationRef.current !== generation) return;
    setStarting(false);
    if (status !== null) {
      setLoginFlow(status);
      if (isAntigravityFlowActive(status.status)) {
        void pollLoop(generation);
      } else if (status.status === "completed") {
        setLoginFlow(null);
        onConnected?.();
        toastManager.add({ type: "success", title: connectedToastTitle });
      } else if (status.status === "failed" && status.error) {
        reportError(gt`Antigravity sign-in failed`, new Error(status.error));
      }
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = responseInput.trim();
    const flowId = loginFlow?.flowId ?? null;
    if (trimmed.length === 0 || flowId === null) return;
    stopPolling();
    const generation = pollGenerationRef.current;
    setSubmitting(true);
    const status = await onSubmitLogin(flowId, trimmed);
    if (!mountedRef.current || pollGenerationRef.current !== generation) return;
    setSubmitting(false);
    if (status !== null) {
      setLoginFlow(status);
      if (status.status === "completed") {
        setLoginFlow(null);
        setResponseInput("");
        onConnected?.();
        toastManager.add({ type: "success", title: connectedToastTitle });
      } else if (isAntigravityFlowActive(status.status)) {
        void pollLoop(generation);
      } else if (status.status === "failed" && status.error) {
        reportError(gt`Antigravity sign-in failed`, new Error(status.error));
      }
    }
  };

  const handleCancel = async () => {
    stopPolling();
    setStarting(false);
    setSubmitting(false);
    await onCancelLogin();
    if (mountedRef.current) {
      setLoginFlow(null);
      setResponseInput("");
    }
  };

  const handleDisconnect = async () => {
    const confirmed = await confirmTeamDestructiveAction(disconnectConfirmText);
    if (!confirmed || !mountedRef.current) return;
    stopPolling();
    setDisconnecting(true);
    const ok = await onDisconnect();
    if (!mountedRef.current) return;
    setDisconnecting(false);
    if (ok) {
      setLoginFlow(null);
      setResponseInput("");
      toastManager.add({ type: "success", title: disconnectedToastTitle });
    }
  };

  const isConnected = authStatus?.connected === true;
  const isPending = !isConnected && isAntigravityFlowActive(loginFlow?.status);

  return (
    <div className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {icon === "laptop" ? <LaptopIcon className="size-3.5 text-muted-foreground" /> : null}
          <span className="text-sm font-medium">{title}</span>
          {isConnected ? (
            <Badge variant="success" size="sm" data-testid={`${testId}-connected`}>
              <CheckCircle2Icon className="mr-1 size-3" />
              <T>Connected</T>
            </Badge>
          ) : (
            <Badge variant="outline" size="sm" data-testid={`${testId}-not-connected`}>
              <T>Not connected</T>
            </Badge>
          )}
          {isConnected ? (
            <Badge variant="secondary" size="sm">
              {formatAuthMethodBadge(authMethod, gt)}
            </Badge>
          ) : null}
        </div>
        {canAct ? (
          <div className="flex items-center gap-1.5">
            {isConnected ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disconnecting}
                onClick={() => void handleDisconnect()}
                data-testid={`${testId}-disconnect`}
              >
                {disconnecting ? <Spinner className="size-3" /> : <LogOutIcon />}
                <T>Disconnect</T>
              </Button>
            ) : isPending ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void handleCancel()}
                data-testid={`${testId}-cancel`}
              >
                <T>Cancel</T>
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={starting}
                onClick={() => void handleStart()}
                data-testid={`${testId}-connect`}
              >
                {starting ? <Spinner className="size-3" /> : <KeyRoundIcon />}
                {connectLabel}
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {isConnected ? (
        <p className="text-xs text-muted-foreground">
          {authStatus?.accountEmail ? (
            <>
              {updaterPseudo ? (
                <T>
                  Signed in as <Var>{authStatus.accountEmail}</Var> (configured by{" "}
                  <Var>{updaterPseudo}</Var>).
                </T>
              ) : (
                <T>
                  Signed in as <Var>{authStatus.accountEmail}</Var>.
                </T>
              )}
              {connectedDescription ? ` ${connectedDescription}` : null}
            </>
          ) : (
            (connectedDescription ?? gt`Connected in an isolated Antigravity profile.`)
          )}
        </p>
      ) : canAct && isPending && loginFlow?.authorizationUrl ? (
        <div
          className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
          data-testid={`${testId}-oauth-flow`}
        >
          <p className="text-muted-foreground">
            {loginFlow.responseKind === "callbackUrl" ? (
              <T>
                Open the Google sign-in link below. After signing in, copy the full redirect URL
                from your browser&apos;s address bar and paste it here:
              </T>
            ) : (
              <T>
                Open the Google sign-in link below, complete sign-in, and paste the authorization
                code here:
              </T>
            )}
          </p>
          <div>
            <a
              href={loginFlow.authorizationUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 break-all font-medium text-primary underline underline-offset-2"
              data-testid={`${testId}-auth-url`}
            >
              <span>{loginFlow.authorizationUrl}</span>
              <ExternalLinkIcon className="size-3 shrink-0" />
            </a>
          </div>
          <form className="flex items-center gap-2" onSubmit={(event) => void handleSubmit(event)}>
            <div className="min-w-0 flex-1">
              <Input
                value={responseInput}
                onChange={(event) => setResponseInput(event.currentTarget.value)}
                placeholder={
                  loginFlow.responseKind === "callbackUrl"
                    ? "http://127.0.0.1:.../oauth2callback?code=...&state=..."
                    : gt`Paste authorization code`
                }
                disabled={submitting}
                data-testid={`${testId}-response-input`}
              />
            </div>
            <Button
              type="submit"
              size="xs"
              disabled={submitting || responseInput.trim().length === 0}
              data-testid={`${testId}-response-submit`}
            >
              {submitting ? <Spinner className="size-3" /> : <SendIcon />}
              <T>Submit</T>
            </Button>
          </form>
        </div>
      ) : canAct && isPending ? (
        <div
          className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs text-muted-foreground"
          data-testid={`${testId}-oauth-progress`}
        >
          <Spinner className="size-3" />
          <span>
            {loginFlow?.status === "verifying" ? (
              <T>Verifying Google sign-in…</T>
            ) : (
              <T>Starting Google sign-in…</T>
            )}
          </span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{description}</p>
      )}
    </div>
  );
}

function TeamLocalDeviceAntigravityPanel({
  localEnvironmentId,
  teamId,
  authMethod,
}: {
  readonly localEnvironmentId: EnvironmentId;
  readonly teamId: TeamId;
  readonly authMethod: TeamAntigravityAuthMethod;
}) {
  const gt = useGT();
  const canManageLocalProviders = useAtomValue(
    teamEnvironment.startLocalAntigravityLogin.permissionAtom(localEnvironmentId),
  );
  const runGetStatus = useAtomCommand(teamEnvironment.getLocalAntigravityStatus, {
    reportFailure: false,
  });
  const runStartLogin = useAtomCommand(teamEnvironment.startLocalAntigravityLogin, {
    reportFailure: false,
  });
  const runSubmitLogin = useAtomCommand(teamEnvironment.submitLocalAntigravityLogin, {
    reportFailure: false,
  });
  const runCancelLogin = useAtomCommand(teamEnvironment.cancelLocalAntigravityLogin, {
    reportFailure: false,
  });
  const runDisconnect = useAtomCommand(teamEnvironment.disconnectLocalAntigravity, {
    reportFailure: false,
  });
  const runRefreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const [localAuth, setLocalAuth] = useState<TeamMemberAntigravityAuthStatus | null>(null);
  const mountedRef = useRef(true);
  const liveSyncGenerationRef = useRef(0);

  const reportError = (title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? title,
    });
  };

  const applyInitialStatus = useEffectEvent((result: Awaited<ReturnType<typeof runGetStatus>>) => {
    if (!mountedRef.current) return;
    if (result._tag === "Success") {
      setLocalAuth(result.value.antigravityAuth ?? null);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial local device Antigravity auth state on mount and syncs with binding updates
  useEffect(() => {
    mountedRef.current = true;
    const gen = liveSyncGenerationRef.current;
    void runGetStatus({
      environmentId: localEnvironmentId,
      input: { teamId },
    }).then((result) => {
      if (liveSyncGenerationRef.current === gen) {
        applyInitialStatus(result);
      }
    });
    const handleBindingSynced = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          readonly teamId?: TeamId;
          readonly localAntigravityAuth?: TeamMemberAntigravityAuthStatus | null;
        }>
      ).detail;
      if (detail?.teamId === teamId && mountedRef.current) {
        liveSyncGenerationRef.current += 1;
        setLocalAuth(detail.localAntigravityAuth ?? null);
      }
    };
    window.addEventListener("t3:team-local-binding-synced", handleBindingSynced);
    return () => {
      mountedRef.current = false;
      liveSyncGenerationRef.current += 1;
      window.removeEventListener("t3:team-local-binding-synced", handleBindingSynced);
    };
  }, [localEnvironmentId, runGetStatus, teamId]);

  return (
    <AntigravitySeatAuthCard
      testId="team-local-antigravity-card"
      title={gt`Your Antigravity seat (This device)`}
      icon="laptop"
      description={gt`Sign in on this device to use your own Google Antigravity seat for local team threads.`}
      connectedDescription={gt`Used for local team threads on this device.`}
      authMethod={authMethod}
      authStatus={localAuth}
      canAct={canManageLocalProviders}
      connectLabel={gt`Connect Google seat`}
      disconnectConfirmText={gt`Disconnect your Google Antigravity seat for this team on this device?`}
      connectedToastTitle={gt`Google Antigravity seat connected on this device`}
      disconnectedToastTitle={gt`Disconnected local Antigravity seat`}
      onStartLogin={async () => {
        const result = await runStartLogin({
          environmentId: localEnvironmentId,
          input: { teamId },
        });
        if (result._tag === "Success") {
          setLocalAuth(result.value.antigravityAuth ?? null);
          return result.value;
        }
        if (!isAtomCommandInterrupted(result)) {
          reportError(
            gt`Could not start local Antigravity sign-in`,
            squashAtomCommandFailure(result),
          );
        }
        return null;
      }}
      onSubmitLogin={async (flowId, response) => {
        const result = await runSubmitLogin({
          environmentId: localEnvironmentId,
          input: { teamId, flowId, response },
        });
        if (result._tag === "Success") {
          setLocalAuth(result.value.antigravityAuth ?? null);
          return result.value;
        }
        if (!isAtomCommandInterrupted(result)) {
          reportError(
            gt`Could not submit local Antigravity sign-in`,
            squashAtomCommandFailure(result),
          );
        }
        return null;
      }}
      onPollStatus={async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const gen = liveSyncGenerationRef.current;
          const result = await runGetStatus({
            environmentId: localEnvironmentId,
            input: { teamId },
          });
          if (result._tag !== "Success") {
            return null;
          }
          if (liveSyncGenerationRef.current === gen) {
            setLocalAuth(result.value.antigravityAuth ?? null);
            return result.value;
          }
        }
        return null;
      }}
      onCancelLogin={async () => {
        await runCancelLogin({ environmentId: localEnvironmentId, input: { teamId } });
      }}
      onDisconnect={async () => {
        const result = await runDisconnect({
          environmentId: localEnvironmentId,
          input: { teamId },
        });
        if (result._tag === "Success") {
          setLocalAuth(null);
          void runRefreshProviders({ environmentId: localEnvironmentId, input: {} });
          return true;
        }
        if (!isAtomCommandInterrupted(result)) {
          reportError(
            gt`Could not disconnect local Antigravity seat`,
            squashAtomCommandFailure(result),
          );
        }
        return false;
      }}
      onConnected={() => {
        void runRefreshProviders({ environmentId: localEnvironmentId, input: {} });
      }}
    />
  );
}

export function TeamAntigravitySeatSection({
  environmentId,
  teamId,
  currentMember,
  memberById,
  canManage,
  singleAccountMode = false,
  antigravitySeatMode = "disabled",
  antigravityAuthMethod = "oauth-personal",
  antigravityGcpProject = null,
  antigravityGcpLocation = null,
  myAntigravityAuth = null,
  sharedAntigravityAuth = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly teamId?: TeamId | undefined;
  readonly currentMember: TeamMember | null;
  readonly memberById: ReadonlyMap<TeamMemberId, TeamMember>;
  readonly canManage: boolean;
  readonly singleAccountMode?: boolean;
  readonly antigravitySeatMode?: TeamAntigravitySeatMode;
  readonly antigravityAuthMethod?: TeamAntigravityAuthMethod;
  readonly antigravityGcpProject?: string | null;
  readonly antigravityGcpLocation?: string | null;
  readonly myAntigravityAuth?: TeamMemberAntigravityAuthStatus | null;
  readonly sharedAntigravityAuth?: TeamSharedAntigravityAuthStatus | null;
}) {
  const gt = useGT();
  const effectiveTeamId = teamId ?? currentMember?.teamId;
  const { primaryEnvironmentId, showLocalDevicePanel } = useCanShowLocalDeviceCodexPanel(
    environmentId,
    effectiveTeamId,
  );

  const runSetConfig = useAtomCommand(teamEnvironment.setAntigravitySeatConfig, {
    reportFailure: false,
  });
  const runStartMyLogin = useAtomCommand(teamEnvironment.startMyAntigravityLogin, {
    reportFailure: false,
  });
  const runSubmitMyLogin = useAtomCommand(teamEnvironment.submitMyAntigravityLogin, {
    reportFailure: false,
  });
  const runGetMyLoginStatus = useAtomCommand(teamEnvironment.getMyAntigravityLoginStatus, {
    reportFailure: false,
  });
  const runCancelMyLogin = useAtomCommand(teamEnvironment.cancelMyAntigravityLogin, {
    reportFailure: false,
  });
  const runDisconnectMy = useAtomCommand(teamEnvironment.disconnectMyAntigravity, {
    reportFailure: false,
  });
  const runStartSharedLogin = useAtomCommand(teamEnvironment.startSharedAntigravityLogin, {
    reportFailure: false,
  });
  const runSubmitSharedLogin = useAtomCommand(teamEnvironment.submitSharedAntigravityLogin, {
    reportFailure: false,
  });
  const runGetSharedLoginStatus = useAtomCommand(teamEnvironment.getSharedAntigravityLoginStatus, {
    reportFailure: false,
  });
  const runCancelSharedLogin = useAtomCommand(teamEnvironment.cancelSharedAntigravityLogin, {
    reportFailure: false,
  });
  const runDisconnectShared = useAtomCommand(teamEnvironment.disconnectSharedAntigravity, {
    reportFailure: false,
  });

  const [draftMode, setDraftMode] = useState<TeamAntigravitySeatMode>(antigravitySeatMode);
  const [draftAuthMethod, setDraftAuthMethod] =
    useState<TeamAntigravityAuthMethod>(antigravityAuthMethod);
  const [draftGcpProject, setDraftGcpProject] = useState(antigravityGcpProject ?? "");
  const [draftGcpLocation, setDraftGcpLocation] = useState(antigravityGcpLocation ?? "global");
  const [savingConfig, setSavingConfig] = useState(false);

  const [lastSyncedKey, setLastSyncedKey] = useState(
    `${antigravitySeatMode}:${antigravityAuthMethod}:${antigravityGcpProject ?? ""}:${antigravityGcpLocation ?? ""}`,
  );
  const currentConfigKey = `${antigravitySeatMode}:${antigravityAuthMethod}:${antigravityGcpProject ?? ""}:${antigravityGcpLocation ?? ""}`;
  if (currentConfigKey !== lastSyncedKey) {
    setLastSyncedKey(currentConfigKey);
    setDraftMode(antigravitySeatMode);
    setDraftAuthMethod(antigravityAuthMethod);
    setDraftGcpProject(antigravityGcpProject ?? "");
    setDraftGcpLocation(antigravityGcpLocation ?? "global");
  }

  const normalizedDraftProject =
    draftAuthMethod === "oauth-business" ? draftGcpProject.trim() || null : null;
  const normalizedDraftLocation =
    draftAuthMethod === "oauth-business" ? draftGcpLocation.trim() || "global" : null;
  const savedProject = antigravityAuthMethod === "oauth-business" ? antigravityGcpProject : null;
  const savedLocation =
    antigravityAuthMethod === "oauth-business" ? (antigravityGcpLocation ?? "global") : null;
  const isConfigDirty =
    draftMode !== antigravitySeatMode ||
    (draftMode !== "disabled" &&
      (draftAuthMethod !== antigravityAuthMethod ||
        normalizedDraftProject !== savedProject ||
        normalizedDraftLocation !== savedLocation));

  const reportError = (title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? title,
    });
  };

  const handleSaveConfig = async () => {
    if (
      draftMode !== "disabled" &&
      draftAuthMethod === "oauth-business" &&
      !normalizedDraftProject
    ) {
      reportError(
        gt`Could not save Antigravity seat settings`,
        new Error(gt`Enter a Google Cloud project ID for Gemini Enterprise.`),
      );
      return;
    }
    const authSettingsChanged =
      antigravitySeatMode !== "disabled" &&
      (draftAuthMethod !== antigravityAuthMethod ||
        normalizedDraftProject !== (antigravityGcpProject ?? null) ||
        normalizedDraftLocation !== (antigravityGcpLocation ?? null));
    if (draftMode === "disabled" && antigravitySeatMode !== "disabled") {
      const confirmed = await confirmTeamDestructiveAction(
        [
          gt`Disable Google Antigravity team seats?`,
          gt`All stored Antigravity credentials on this Team Server will be signed out and deleted immediately.`,
        ].join("\n"),
      );
      if (!confirmed) return;
    } else if (authSettingsChanged) {
      const confirmed = await confirmTeamDestructiveAction(
        [
          gt`Change Google Antigravity account settings?`,
          gt`All stored Antigravity credentials on this Team Server will be signed out and deleted immediately, and local device credentials will be cleared on their next sync.`,
        ].join("\n"),
      );
      if (!confirmed) return;
    } else if (draftMode === "shared" && antigravitySeatMode === "per_member") {
      const confirmed = await confirmTeamDestructiveAction(
        [
          gt`Switch to a single shared Antigravity seat?`,
          gt`All per-member isolated Antigravity logins on this Team Server will be signed out and deleted.`,
        ].join("\n"),
      );
      if (!confirmed) return;
    }

    setSavingConfig(true);
    const result = await runSetConfig({
      environmentId,
      input: {
        seatMode: draftMode,
        authMethod: draftAuthMethod,
        gcpProject: normalizedDraftProject,
        gcpLocation: normalizedDraftLocation,
      },
    });
    setSavingConfig(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Antigravity seat configuration saved`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not save Antigravity seat settings`, squashAtomCommandFailure(result));
    }
  };

  const isActiveMember = currentMember !== null && currentMember.status === "active";
  const showSharedCard = antigravitySeatMode === "shared" && singleAccountMode && isActiveMember;
  const showPerMemberServerCard =
    antigravitySeatMode === "per_member" && singleAccountMode && isActiveMember;
  const showPerMemberLocalCard =
    antigravitySeatMode === "per_member" &&
    showLocalDevicePanel &&
    primaryEnvironmentId !== null &&
    effectiveTeamId !== undefined &&
    isActiveMember;
  const showPerMemberAutomationCard =
    antigravitySeatMode === "per_member" && singleAccountMode && isActiveMember;

  if (
    !canManage &&
    !showSharedCard &&
    !showPerMemberServerCard &&
    !showPerMemberLocalCard &&
    !showPerMemberAutomationCard
  ) {
    return null;
  }

  const sharedUpdaterPseudo = sharedAntigravityAuth?.updatedByMemberId
    ? (memberById.get(sharedAntigravityAuth.updatedByMemberId)?.pseudo ?? null)
    : null;

  return (
    <SettingsRow
      title={gt`Google Antigravity (Gemini Team / Enterprise)`}
      description={gt`Connect Google Workspace or Gemini Enterprise seats for Antigravity. Choose either one shared seat hosted on the Team Server, or an isolated seat per team member.`}
    >
      <div className="mt-2 space-y-3 pb-3" data-testid="team-antigravity-seat-section">
        {canManage ? (
          <div className="space-y-2.5 rounded-lg border border-border/70 p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor="team-antigravity-seat-mode"
                >
                  <T>Seat setup</T>
                </label>
                <Select
                  value={draftMode}
                  onValueChange={(value) => {
                    if (value === "disabled" || value === "shared" || value === "per_member") {
                      setDraftMode(value);
                    }
                  }}
                >
                  <SelectTrigger
                    id="team-antigravity-seat-mode"
                    data-testid="team-antigravity-seat-mode-select"
                  >
                    <SelectValue>{formatSeatModeLabel(draftMode, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="disabled">{formatSeatModeLabel("disabled", gt)}</SelectItem>
                    {singleAccountMode || antigravitySeatMode === "shared" ? (
                      <SelectItem value="shared">{formatSeatModeLabel("shared", gt)}</SelectItem>
                    ) : null}
                    <SelectItem value="per_member">
                      {formatSeatModeLabel("per_member", gt)}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              {draftMode !== "disabled" ? (
                <div className="space-y-1">
                  <label
                    className="block text-xs font-medium text-muted-foreground"
                    htmlFor="team-antigravity-auth-method"
                  >
                    <T>Google account type</T>
                  </label>
                  <Select
                    value={draftAuthMethod}
                    onValueChange={(value) => {
                      if (value === "oauth-personal" || value === "oauth-business") {
                        setDraftAuthMethod(value);
                      }
                    }}
                  >
                    <SelectTrigger
                      id="team-antigravity-auth-method"
                      data-testid="team-antigravity-auth-method-select"
                    >
                      <SelectValue>{formatAuthMethodLabel(draftAuthMethod, gt)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="oauth-personal">
                        {formatAuthMethodLabel("oauth-personal", gt)}
                      </SelectItem>
                      <SelectItem value="oauth-business">
                        {formatAuthMethodLabel("oauth-business", gt)}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>

            {draftMode !== "disabled" && draftAuthMethod === "oauth-business" ? (
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    className="block text-xs font-medium text-muted-foreground"
                    htmlFor="team-antigravity-gcp-project"
                  >
                    <T>GCP Project ID</T>
                  </label>
                  <Input
                    id="team-antigravity-gcp-project"
                    data-testid="team-antigravity-gcp-project-input"
                    value={draftGcpProject}
                    onChange={(event) => setDraftGcpProject(event.currentTarget.value)}
                    placeholder="my-gcp-project"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    className="block text-xs font-medium text-muted-foreground"
                    htmlFor="team-antigravity-gcp-location"
                  >
                    <T>GCP Location</T>
                  </label>
                  <Input
                    id="team-antigravity-gcp-location"
                    data-testid="team-antigravity-gcp-location-input"
                    value={draftGcpLocation}
                    onChange={(event) => setDraftGcpLocation(event.currentTarget.value)}
                    placeholder="global"
                  />
                </div>
              </div>
            ) : null}

            {draftMode === "shared" ? (
              <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldAlertIcon className="size-3.5 shrink-0" />
                <T>
                  Shared seat runs on the Team Server only so OAuth credentials never leave the
                  server.
                </T>
              </p>
            ) : null}

            {isConfigDirty ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="xs"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                  data-testid="team-antigravity-config-save"
                >
                  {savingConfig ? <Spinner className="size-3" /> : null}
                  <T>Save Antigravity setup</T>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {showSharedCard ? (
          <AntigravitySeatAuthCard
            testId="team-shared-antigravity-card"
            title={gt`Shared team Antigravity seat`}
            description={
              canManage
                ? gt`Connect one Google Team or Enterprise seat on this Team Server. All active teammates and team scheduled threads share it on remote Team Server runs.`
                : gt`Configured by team admins on the Team Server. Runs on remote Team Server threads only.`
            }
            connectedDescription={gt`Shared across all active teammates and team scheduled threads on this Team Server (remote-only).`}
            authMethod={antigravityAuthMethod}
            authStatus={sharedAntigravityAuth}
            updaterPseudo={sharedUpdaterPseudo}
            canAct={canManage}
            connectLabel={gt`Connect shared Google seat`}
            disconnectConfirmText={gt`Disconnect the shared team Google Antigravity seat? Teammates will no longer be able to run turns with it.`}
            connectedToastTitle={gt`Shared team Antigravity seat connected`}
            disconnectedToastTitle={gt`Disconnected shared team Antigravity seat`}
            onStartLogin={async () => {
              const result = await runStartSharedLogin({ environmentId, input: {} });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not start shared Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onSubmitLogin={async (flowId, response) => {
              const result = await runSubmitSharedLogin({
                environmentId,
                input: { flowId, response },
              });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not complete shared Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onPollStatus={async () => {
              const result = await runGetSharedLoginStatus({ environmentId, input: {} });
              return result._tag === "Success" ? result.value : null;
            }}
            onCancelLogin={async () => {
              await runCancelSharedLogin({ environmentId, input: {} });
            }}
            onDisconnect={async () => {
              const result = await runDisconnectShared({ environmentId, input: {} });
              if (result._tag === "Success") return true;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not disconnect shared Antigravity seat`,
                  squashAtomCommandFailure(result),
                );
              }
              return false;
            }}
          />
        ) : null}

        {showPerMemberServerCard ? (
          <AntigravitySeatAuthCard
            testId="team-member-antigravity-card"
            title={
              showPerMemberLocalCard
                ? gt`Your Antigravity seat (Team Server)`
                : gt`Your Antigravity seat`
            }
            description={gt`Connect your own Google Team or Enterprise seat in an isolated profile on this Team Server.`}
            connectedDescription={gt`Signed in with your own isolated Antigravity profile on this Team Server.`}
            authMethod={antigravityAuthMethod}
            authStatus={myAntigravityAuth}
            canAct
            connectLabel={gt`Connect Google seat`}
            disconnectConfirmText={gt`Disconnect your Google Antigravity seat from this Team Server?`}
            connectedToastTitle={gt`Google Antigravity seat connected`}
            disconnectedToastTitle={gt`Disconnected Antigravity seat`}
            onStartLogin={async () => {
              const result = await runStartMyLogin({ environmentId, input: {} });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not start Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onSubmitLogin={async (flowId, response) => {
              const result = await runSubmitMyLogin({
                environmentId,
                input: { flowId, response },
              });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not complete Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onPollStatus={async () => {
              const result = await runGetMyLoginStatus({ environmentId, input: {} });
              return result._tag === "Success" ? result.value : null;
            }}
            onCancelLogin={async () => {
              await runCancelMyLogin({ environmentId, input: {} });
            }}
            onDisconnect={async () => {
              const result = await runDisconnectMy({ environmentId, input: {} });
              if (result._tag === "Success") return true;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not disconnect Antigravity seat`,
                  squashAtomCommandFailure(result),
                );
              }
              return false;
            }}
          />
        ) : null}

        {showPerMemberLocalCard ? (
          <TeamLocalDeviceAntigravityPanel
            key={`${antigravityAuthMethod}:${antigravityGcpProject ?? ""}:${antigravityGcpLocation ?? ""}`}
            localEnvironmentId={primaryEnvironmentId}
            teamId={effectiveTeamId}
            authMethod={antigravityAuthMethod}
          />
        ) : null}

        {showPerMemberAutomationCard ? (
          <AntigravitySeatAuthCard
            testId="team-automation-antigravity-card"
            title={gt`Team scheduled threads Antigravity seat`}
            description={gt`Optional dedicated Google Antigravity seat used exclusively by team-owned scheduled threads running on this Team Server.`}
            connectedDescription={gt`Used exclusively by team-owned scheduled threads running on this Team Server.`}
            authMethod={antigravityAuthMethod}
            authStatus={sharedAntigravityAuth}
            updaterPseudo={sharedUpdaterPseudo}
            canAct={canManage}
            connectLabel={gt`Connect team Google seat`}
            disconnectConfirmText={gt`Disconnect the team Google Antigravity seat used by team scheduled threads?`}
            connectedToastTitle={gt`Team Antigravity seat connected for scheduled threads`}
            disconnectedToastTitle={gt`Disconnected team Antigravity seat`}
            onStartLogin={async () => {
              const result = await runStartSharedLogin({ environmentId, input: {} });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not start team Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onSubmitLogin={async (flowId, response) => {
              const result = await runSubmitSharedLogin({
                environmentId,
                input: { flowId, response },
              });
              if (result._tag === "Success") return result.value;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not complete team Antigravity sign-in`,
                  squashAtomCommandFailure(result),
                );
              }
              return null;
            }}
            onPollStatus={async () => {
              const result = await runGetSharedLoginStatus({ environmentId, input: {} });
              return result._tag === "Success" ? result.value : null;
            }}
            onCancelLogin={async () => {
              await runCancelSharedLogin({ environmentId, input: {} });
            }}
            onDisconnect={async () => {
              const result = await runDisconnectShared({ environmentId, input: {} });
              if (result._tag === "Success") return true;
              if (!isAtomCommandInterrupted(result)) {
                reportError(
                  gt`Could not disconnect team Antigravity seat`,
                  squashAtomCommandFailure(result),
                );
              }
              return false;
            }}
          />
        ) : null}
      </div>
    </SettingsRow>
  );
}
