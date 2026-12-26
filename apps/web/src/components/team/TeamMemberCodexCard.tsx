import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isTeamHubOnlyServerConfig } from "@t3tools/client-runtime/team";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamId,
  TeamMemberCodexAuthStatus,
  TeamMemberCodexLoginMode,
  TeamMemberCodexLoginStatusResult,
} from "@t3tools/contracts/team";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LaptopIcon,
  LogOutIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { ensureLocalApi } from "~/localApi";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { teamEnvironment, useTeamEnvironmentState } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { confirmTeamDestructiveAction } from "./confirmTeamDestructiveAction";

export function useCanShowLocalDeviceCodexPanel(
  environmentId: EnvironmentId,
  teamId: TeamId | undefined,
): { readonly primaryEnvironmentId: EnvironmentId | null; readonly showLocalDevicePanel: boolean } {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryTeamState = useTeamEnvironmentState(primaryEnvironmentId);
  const { environments, presentationById } = useEnvironments();
  const primaryEnvironment =
    primaryEnvironmentId !== null
      ? (presentationById?.get(primaryEnvironmentId) ??
        environments?.find((env) => env.environmentId === primaryEnvironmentId) ??
        null)
      : null;
  const showLocalDevicePanel =
    teamId !== undefined &&
    primaryEnvironmentId !== null &&
    primaryEnvironmentId !== environmentId &&
    primaryTeamState.team === null &&
    primaryEnvironment?.connection.phase === "connected" &&
    !isTeamHubOnlyServerConfig(primaryEnvironment.serverConfig);
  return { primaryEnvironmentId, showLocalDevicePanel };
}

export function TeamMemberCodexCard({
  environmentId,
  teamId,
  singleAccountMode = true,
  myCodexAuth = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly teamId?: TeamId | undefined;
  readonly singleAccountMode?: boolean;
  readonly myCodexAuth?: TeamMemberCodexAuthStatus | null;
}) {
  const { primaryEnvironmentId, showLocalDevicePanel } = useCanShowLocalDeviceCodexPanel(
    environmentId,
    teamId,
  );

  if (!singleAccountMode && !showLocalDevicePanel) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      {singleAccountMode ? (
        <TeamServerCodexPanel
          environmentId={environmentId}
          myCodexAuth={myCodexAuth}
          showScopeSuffix={showLocalDevicePanel}
        />
      ) : null}
      {showLocalDevicePanel && primaryEnvironmentId !== null && teamId !== undefined ? (
        <TeamLocalDeviceCodexPanel localEnvironmentId={primaryEnvironmentId} teamId={teamId} />
      ) : null}
    </div>
  );
}

function TeamServerCodexPanel({
  environmentId,
  myCodexAuth = null,
  showScopeSuffix = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly myCodexAuth?: TeamMemberCodexAuthStatus | null;
  readonly showScopeSuffix?: boolean;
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
            {showScopeSuffix ? <T>Your Codex account (Team Server)</T> : <T>Your Codex account</T>}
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

function TeamLocalDeviceCodexPanel({
  localEnvironmentId,
  teamId,
}: {
  readonly localEnvironmentId: EnvironmentId;
  readonly teamId: TeamId;
}) {
  const gt = useGT();
  const canManageLocalProviders = useAtomValue(
    teamEnvironment.startLocalCodexLogin.permissionAtom(localEnvironmentId),
  );
  const runGetStatus = useAtomCommand(teamEnvironment.getLocalCodexStatus, {
    reportFailure: false,
  });
  const runStartLogin = useAtomCommand(teamEnvironment.startLocalCodexLogin, {
    reportFailure: false,
  });
  const runCancelLogin = useAtomCommand(teamEnvironment.cancelLocalCodexLogin, {
    reportFailure: false,
  });
  const runDisconnect = useAtomCommand(teamEnvironment.disconnectLocalCodex, {
    reportFailure: false,
  });
  const runRefreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const [localAuth, setLocalAuth] = useState<TeamMemberCodexAuthStatus | null>(null);
  const [loginFlow, setLoginFlow] = useState<TeamMemberCodexLoginStatusResult | null>(null);
  const [startingLogin, setStartingLogin] = useState(false);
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

  const reportError = (title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? title,
    });
  };

  const pollLoop = useEffectEvent(
    async (envId: EnvironmentId, currentTeamId: TeamId, generation: number) => {
      while (mountedRef.current && pollGenerationRef.current === generation) {
        await new Promise<void>((resolve) => {
          pollTimerRef.current = setTimeout(() => {
            pollTimerRef.current = null;
            resolve();
          }, 2_000);
        });
        if (!mountedRef.current || pollGenerationRef.current !== generation) {
          return;
        }
        const result = await runGetStatus({
          environmentId: envId,
          input: { teamId: currentTeamId },
        });
        if (!mountedRef.current || pollGenerationRef.current !== generation) {
          return;
        }
        if (result._tag !== "Success") {
          stopPolling();
          return;
        }
        const status = result.value;
        setLocalAuth(status.codexAuth);
        setLoginFlow(status);
        if (status.status === "pending") {
          continue;
        }
        stopPolling();
        if (status.status === "completed") {
          setLoginFlow(null);
          void runRefreshProviders({ environmentId: envId, input: {} });
          toastManager.add({
            type: "success",
            title: gt`ChatGPT Enterprise account connected on this device`,
          });
        } else if (status.status === "failed" && status.error) {
          reportError(gt`Local Codex sign-in failed`, new Error(status.error));
        }
        return;
      }
    },
  );

  const applyInitialStatus = useEffectEvent(
    (
      result: Awaited<ReturnType<typeof runGetStatus>>,
      envId: EnvironmentId,
      currentTeamId: TeamId,
      generation: number,
    ) => {
      if (!mountedRef.current || pollGenerationRef.current !== generation) return;
      if (result._tag === "Success") {
        setLocalAuth(result.value.codexAuth);
        if (result.value.status === "pending") {
          setLoginFlow(result.value);
          void pollLoop(envId, currentTeamId, generation);
        } else {
          setLoginFlow(null);
        }
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial local device Codex auth state and cancels polling on unmount
  useEffect(() => {
    mountedRef.current = true;
    const generation = ++pollGenerationRef.current;
    void runGetStatus({
      environmentId: localEnvironmentId,
      input: { teamId },
    }).then((result) => {
      applyInitialStatus(result, localEnvironmentId, teamId, generation);
    });
    return () => {
      mountedRef.current = false;
      pollGenerationRef.current += 1;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [localEnvironmentId, runGetStatus, teamId]);

  const handleStartLogin = async (mode: TeamMemberCodexLoginMode) => {
    stopPolling();
    const generation = pollGenerationRef.current;
    setStartingLogin(true);
    const result = await runStartLogin({
      environmentId: localEnvironmentId,
      input: { teamId, mode },
    });
    if (!mountedRef.current || pollGenerationRef.current !== generation) {
      return;
    }
    setStartingLogin(false);
    if (result._tag === "Success") {
      setLocalAuth(result.value.codexAuth);
      setLoginFlow(result.value);
      if (mode === "browser" && result.value.verificationUrl) {
        const url = result.value.verificationUrl;
        void ensureLocalApi()
          .shell.openExternal(url)
          .catch(() => {
            window.open(url, "_blank", "noopener,noreferrer");
          });
      }
      if (result.value.status === "pending") {
        void pollLoop(localEnvironmentId, teamId, generation);
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not start local Codex sign-in`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelLogin = async () => {
    stopPolling();
    await runCancelLogin({ environmentId: localEnvironmentId, input: { teamId } });
    if (mountedRef.current) {
      setLoginFlow(null);
    }
  };

  const handleDisconnect = async () => {
    const confirmed = await confirmTeamDestructiveAction(
      gt`Disconnect your ChatGPT Enterprise account from local threads for this team on this device?`,
    );
    if (!confirmed || !mountedRef.current) return;
    stopPolling();
    setDisconnecting(true);
    const result = await runDisconnect({ environmentId: localEnvironmentId, input: { teamId } });
    if (!mountedRef.current) return;
    setDisconnecting(false);
    if (result._tag === "Success") {
      setLocalAuth(null);
      setLoginFlow(null);
      void runRefreshProviders({ environmentId: localEnvironmentId, input: {} });
      toastManager.add({
        type: "success",
        title: gt`Disconnected local Codex account`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not disconnect local Codex account`, squashAtomCommandFailure(result));
    }
  };

  const isConnected = localAuth?.connected === true;
  const isPending = !isConnected && loginFlow?.status === "pending";

  return (
    <div
      className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5"
      data-testid="team-local-codex-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <LaptopIcon className="size-3.5 text-muted-foreground" />
          <span className="text-sm font-medium">
            <T>Your Codex account (This device)</T>
          </span>
          {isConnected ? (
            <Badge variant="success" size="sm" data-testid="team-local-codex-connected">
              <CheckCircle2Icon className="mr-1 size-3" />
              <T>Connected</T>
            </Badge>
          ) : (
            <Badge variant="outline" size="sm" data-testid="team-local-codex-not-connected">
              <T>Not connected</T>
            </Badge>
          )}
          {isConnected && localAuth?.planType ? (
            <Badge variant="secondary" size="sm">
              {localAuth.planType}
            </Badge>
          ) : null}
        </div>
        {canManageLocalProviders ? (
          <div className="flex items-center gap-1.5">
            {isConnected ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disconnecting}
                onClick={() => void handleDisconnect()}
                data-testid="team-local-codex-disconnect"
              >
                {disconnecting ? <Spinner className="size-3" /> : <LogOutIcon />}
                <T>Disconnect</T>
              </Button>
            ) : isPending ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void handleCancelLogin()}
                data-testid="team-local-codex-cancel"
              >
                <T>Cancel</T>
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={startingLogin}
                  onClick={() => void handleStartLogin("browser")}
                  data-testid="team-local-codex-connect"
                >
                  {startingLogin ? <Spinner className="size-3" /> : <KeyRoundIcon />}
                  <T>Connect ChatGPT account</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={startingLogin}
                  onClick={() => void handleStartLogin("deviceCode")}
                  data-testid="team-local-codex-connect-device-code"
                >
                  <T>Device code</T>
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      {isConnected ? (
        <p className="text-xs text-muted-foreground">
          {localAuth?.accountLabel ? (
            <T>
              Signed in as <Var>{localAuth.accountLabel}</Var> for local threads on this team's
              projects.
            </T>
          ) : (
            <T>Signed in with your isolated organization ChatGPT account for local threads.</T>
          )}
        </p>
      ) : isPending && loginFlow?.verificationUrl ? (
        <div
          className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
          data-testid="team-local-codex-flow"
        >
          <p className="text-muted-foreground">
            {loginFlow.userCode ? (
              <T>
                Open the verification link in your browser and enter this one-time code to connect
                your organization ChatGPT account on this device:
              </T>
            ) : (
              <T>
                Finish signing in with your organization ChatGPT account in the browser window that
                opened:
              </T>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {loginFlow.userCode ? (
              <code
                className="rounded border border-border bg-background px-2 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                data-testid="team-local-codex-user-code"
              >
                {loginFlow.userCode}
              </code>
            ) : null}
            <a
              href={loginFlow.verificationUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
            >
              <span>{loginFlow.verificationUrl}</span>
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
            Connect your organization ChatGPT account on this device to use Codex alongside team
            providers in local threads for this team's projects.
          </T>
        </p>
      )}
    </div>
  );
}
