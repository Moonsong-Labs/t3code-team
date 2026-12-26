import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { TeamInviteJoinResult } from "@t3tools/client-runtime/team";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import {
  parseTeamJoinLink,
  normalizeTeamPseudo,
  type TeamInvitePreviewResult,
  type TeamRole,
} from "@t3tools/contracts/team";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { previewTeamInvite, redeemTeamInvite } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  formatDesktopSshConnectionError,
  parseManualDesktopSshTarget,
} from "../settings/ConnectionsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { openTeamGitHubOnboarding } from "./teamGitHubOnboardingState";
import { selectSidebarWorkspace } from "./TeamWorkspaceBar";
import { Spinner } from "../ui/spinner";

export function formatTeamRoleLabel(role: TeamRole, gt: ReturnType<typeof useGT>): string {
  switch (role) {
    case "owner":
      return gt({ context: "team member role" })`Owner`;
    case "admin":
      return gt({ context: "team member role" })`Admin`;
    case "modo":
      return gt({ context: "team member role" })`Modo`;
    case "regular":
      return gt({ context: "team member role" })`Regular`;
  }
}

export function TeamJoinForm({
  initialServerUrl,
  initialSshHost = null,
  initialToken,
  initialPseudo,
  sameOriginOnly = false,
  sshSupported = isElectron,
  onJoined,
  onCancel,
  onSubmittingChange,
}: {
  readonly initialServerUrl: string;
  readonly initialSshHost?: string | null;
  readonly initialToken: string;
  readonly initialPseudo: string | null;
  readonly sameOriginOnly?: boolean;
  readonly sshSupported?: boolean;
  readonly onJoined: (result: TeamInviteJoinResult & { readonly isReconnect?: boolean }) => void;
  readonly onCancel?: () => void;
  readonly onSubmittingChange?: (submitting: boolean) => void;
}) {
  const gt = useGT();
  const trimmedInitialSshHost = initialSshHost?.trim() ?? "";
  const trimmedInitialServerUrl = initialServerUrl.trim();
  const unsupportedInitialSsh = trimmedInitialSshHost.length > 0 && !sshSupported;
  const hasInitialUrlInvite =
    !unsupportedInitialSsh && trimmedInitialServerUrl.length > 0 && initialToken.trim().length > 0;
  const [transport, setTransport] = useState<"url" | "ssh">(
    trimmedInitialSshHost.length > 0 && sshSupported ? "ssh" : "url",
  );
  const [serverUrl, setServerUrl] = useState(
    initialServerUrl || (!isElectron ? window.location.origin : ""),
  );
  const [sshHost, setSshHost] = useState(trimmedInitialSshHost);
  const [token, setToken] = useState(unsupportedInitialSsh ? "" : initialToken);
  const [password, setPassword] = useState("");
  const [passwordMode, setPasswordMode] = useState(false);
  const [pseudo, setPseudo] = useState(initialPseudo ?? "");
  const [preview, setPreview] = useState<Omit<TeamInvitePreviewResult, "teamId"> | null>(null);
  const [previewing, setPreviewing] = useState(hasInitialUrlInvite);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    unsupportedInitialSsh ? gt`SSH team invites require the T3 Code Team desktop app.` : null,
  );
  const sshPreviewAbortRef = useRef<AbortController | null>(null);

  const runPreview = useAtomCommand(previewTeamInvite, { reportFailure: false });
  const runRedeem = useAtomCommand(redeemTeamInvite, { reportFailure: false });

  const cancelPendingSshPreview = () => {
    sshPreviewAbortRef.current?.abort();
    sshPreviewAbortRef.current = null;
    setPreviewing(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts any in-flight SSH invite preview when the form unmounts
  useEffect(() => {
    return () => {
      sshPreviewAbortRef.current?.abort();
      sshPreviewAbortRef.current = null;
    };
  }, []);

  const fetchUrlPreview = useEffectEvent(
    (targetServerUrl: string, targetToken: string, signal: AbortSignal) =>
      runPreview(
        {
          serverUrl: targetServerUrl.trim(),
          token: targetToken.trim(),
        },
        { signal },
      ),
  );

  const applyPreviewResult = useEffectEvent((result: Awaited<ReturnType<typeof runPreview>>) => {
    setPreviewing(false);
    if (result._tag === "Success") {
      setPreview(result.value);
      if (result.value.prefilledPseudo) {
        setPseudo((current) =>
          current.trim().length === 0 ? (result.value.prefilledPseudo ?? "") : current,
        );
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(
      transport === "ssh"
        ? formatDesktopSshConnectionError(error, m, gt`Could not verify this team invite.`)
        : (thrownErrorMessage(error, m) ?? gt`Could not verify this team invite.`),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads HTTP invite preview metadata; SSH invites require explicit user confirmation before connecting
  useEffect(() => {
    if (transport !== "url" || passwordMode) return;
    if (!hasInitialUrlInvite && !token.trim()) return;

    const controller = new AbortController();
    void fetchUrlPreview(serverUrl, token, controller.signal).then((result) => {
      if (!controller.signal.aborted) applyPreviewResult(result);
    });
    return () => {
      controller.abort();
    };
  }, [hasInitialUrlInvite, transport, serverUrl, token, passwordMode]);

  const parseSshHostOrSetError = (): DesktopSshEnvironmentTarget | null => {
    try {
      return parseManualDesktopSshTarget({
        host: sshHost,
        username: "",
        port: "",
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : gt`Enter a valid SSH host or alias.`,
      );
      return null;
    }
  };

  const handleCheckSshInvite = async () => {
    if (!sshSupported) {
      setErrorMessage(gt`SSH team invites require the T3 Code Team desktop app.`);
      return;
    }
    const parsedInvite = parseTeamJoinLink(token);
    const trimmedToken = parsedInvite?.token ?? token.trim();
    if (trimmedToken.length === 0) {
      setErrorMessage(gt`Enter a team invite token.`);
      return;
    }
    const sshTarget = parseSshHostOrSetError();
    if (sshTarget === null) return;

    cancelPendingSshPreview();
    const controller = new AbortController();
    sshPreviewAbortRef.current = controller;
    setPreviewing(true);
    setErrorMessage(null);
    const result = await runPreview(
      {
        serverUrl: "",
        sshTarget,
        token: trimmedToken,
      },
      { signal: controller.signal },
    );
    if (sshPreviewAbortRef.current === controller) {
      sshPreviewAbortRef.current = null;
    }
    if (!controller.signal.aborted) {
      applyPreviewResult(result);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedInvite = parseTeamJoinLink(token);
    const trimmedToken = parsedInvite?.token ?? token.trim();
    const normalizedPseudo = normalizeTeamPseudo(pseudo);

    if (!passwordMode && trimmedToken.length === 0) {
      setErrorMessage(gt`Enter a team invite token.`);
      return;
    }
    if (!trimmedToken.startsWith("t3team_reconnect_") && normalizedPseudo.length < 2) {
      setErrorMessage(gt`Choose a pseudo with at least 2 characters.`);
      return;
    }

    if (transport === "ssh") {
      if (!sshSupported) {
        setErrorMessage(gt`SSH team invites require the T3 Code Team desktop app.`);
        return;
      }
      const sshTarget = parseSshHostOrSetError();
      if (sshTarget === null) return;

      cancelPendingSshPreview();
      setSubmitting(true);
      onSubmittingChange?.(true);
      setErrorMessage(null);

      let resolvedPreview = preview;
      if (
        !passwordMode &&
        resolvedPreview === null &&
        !trimmedToken.startsWith("t3team_reconnect_")
      ) {
        const controller = new AbortController();
        sshPreviewAbortRef.current = controller;
        const previewResult = await runPreview(
          {
            serverUrl: "",
            sshTarget,
            token: trimmedToken,
          },
          { signal: controller.signal },
        );
        if (sshPreviewAbortRef.current === controller) {
          sshPreviewAbortRef.current = null;
        }
        if (controller.signal.aborted || isAtomCommandInterrupted(previewResult)) {
          setSubmitting(false);
          onSubmittingChange?.(false);
          return;
        }
        if (previewResult._tag !== "Success") {
          setSubmitting(false);
          onSubmittingChange?.(false);
          const error = squashAtomCommandFailure(previewResult);
          setErrorMessage(
            formatDesktopSshConnectionError(error, m, gt`Could not verify this team invite.`),
          );
          return;
        }
        resolvedPreview = previewResult.value;
        setPreview(previewResult.value);
        if (previewResult.value.requiresPassword && password.length === 0) {
          setSubmitting(false);
          onSubmittingChange?.(false);
          setErrorMessage(gt`Enter the invite password to join this team.`);
          return;
        }
      }

      const result = await runRedeem({
        serverUrl: "",
        sshTarget,
        token: trimmedToken,
        pseudo: normalizedPseudo,
        ...(passwordMode || resolvedPreview?.requiresPassword ? { password } : {}),
        signInWithPassword: passwordMode,
        establishBrowserSession: false,
      });
      setSubmitting(false);
      onSubmittingChange?.(false);

      if (result._tag === "Success") {
        selectSidebarWorkspace(result.value.team.id);
        openTeamGitHubOnboarding(result.value.environmentId);
        onJoined({
          ...result.value,
          ...(trimmedToken.startsWith("t3team_reconnect_") && !passwordMode
            ? { isReconnect: true }
            : {}),
        });
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      setErrorMessage(formatDesktopSshConnectionError(error, m, gt`Could not join the team.`));
      return;
    }

    const trimmedServer = serverUrl.trim();
    if (trimmedServer.length === 0) {
      setErrorMessage(gt`Enter a team server URL.`);
      return;
    }

    const sameOrigin =
      !isElectron &&
      URL.canParse(trimmedServer) &&
      new URL(trimmedServer).origin === window.location.origin;
    setSubmitting(true);
    onSubmittingChange?.(true);
    setErrorMessage(null);
    const result = await runRedeem({
      serverUrl: trimmedServer,
      token: trimmedToken,
      pseudo: normalizedPseudo,
      ...(passwordMode || preview?.requiresPassword ? { password } : {}),
      signInWithPassword: passwordMode,
      establishBrowserSession: sameOrigin,
    });
    setSubmitting(false);
    onSubmittingChange?.(false);

    if (result._tag === "Success") {
      selectSidebarWorkspace(result.value.team.id);
      openTeamGitHubOnboarding(result.value.environmentId);
      onJoined({
        ...result.value,
        ...(trimmedToken.startsWith("t3team_reconnect_") && !passwordMode
          ? { isReconnect: true }
          : {}),
      });
      if (sameOrigin) window.location.assign("/");
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not join the team.`);
  };

  const isReconnect = !passwordMode && token.trim().startsWith("t3team_reconnect_");

  return (
    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
      {!token.trim().startsWith("t3team_reconnect_") ? (
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant={passwordMode ? "outline" : "secondary"}
            onClick={() => {
              setPasswordMode(false);
              setErrorMessage(null);
            }}
          >
            <T>Join with invite</T>
          </Button>
          {preview?.teamType !== "professional" && (
            <Button
              type="button"
              size="sm"
              variant={passwordMode ? "secondary" : "outline"}
              onClick={() => {
                cancelPendingSshPreview();
                setPasswordMode(true);
                setErrorMessage(null);
              }}
            >
              <T>Sign in with password</T>
            </Button>
          )}
        </div>
      ) : null}
      {!passwordMode && previewing ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <Spinner />
          <span>
            <T>Checking team invite…</T>
          </span>
        </div>
      ) : !passwordMode && preview ? (
        <div
          className="space-y-1.5 rounded-lg border border-border/70 bg-muted/30 px-3.5 py-3"
          data-testid="team-join-preview"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">
              {isReconnect && preview.prefilledPseudo ? (
                <T>
                  Sign in as <Var>{preview.prefilledPseudo}</Var> to <Var>{preview.teamName}</Var>
                </T>
              ) : (
                preview.teamName
              )}
            </span>
            <Badge variant="secondary" size="sm">
              {preview.teamType === "personal"
                ? gt`Personal Team`
                : formatTeamRoleLabel(preview.role, gt)}
            </Badge>
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {transport === "ssh" ? (
              <T>
                SSH: <Var>{sshHost}</Var>
              </T>
            ) : (
              <T>
                Server: <Var>{serverUrl}</Var>
              </T>
            )}
          </p>
        </div>
      ) : null}

      {trimmedInitialServerUrl.length === 0 || transport === "ssh" ? (
        <div className="space-y-2">
          {sshSupported &&
          !sameOriginOnly &&
          trimmedInitialServerUrl.length === 0 &&
          trimmedInitialSshHost.length === 0 ? (
            <div className="flex gap-2">
              <Button
                type="button"
                size="xs"
                variant={transport === "url" ? "secondary" : "outline"}
                onClick={() => {
                  cancelPendingSshPreview();
                  setTransport("url");
                  setPreview(null);
                  setErrorMessage(null);
                }}
              >
                <T>Server URL</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant={transport === "ssh" ? "secondary" : "outline"}
                onClick={() => {
                  cancelPendingSshPreview();
                  setTransport("ssh");
                  setPreview(null);
                  setErrorMessage(null);
                }}
              >
                <T>SSH host</T>
              </Button>
            </div>
          ) : null}
          {transport === "ssh" ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="block text-xs font-medium text-foreground"
                  htmlFor="team-join-ssh-host"
                >
                  <T>SSH host</T>
                </label>
                {sshSupported && !passwordMode && !preview ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="team-join-check-ssh"
                    disabled={submitting || previewing || !sshHost.trim() || !token.trim()}
                    onClick={() => void handleCheckSshInvite()}
                  >
                    {token.startsWith("t3team_reconnect_") ? (
                      <T>Check sign-in link</T>
                    ) : (
                      <T>Check invite</T>
                    )}
                  </Button>
                ) : null}
              </div>
              <Input
                id="team-join-ssh-host"
                data-testid="team-join-ssh-host-input"
                value={sshHost}
                onChange={(event) => {
                  cancelPendingSshPreview();
                  setSshHost(event.currentTarget.value);
                  setPreview(null);
                  setErrorMessage(null);
                }}
                placeholder={gt`user@host or SSH config alias`}
                disabled={submitting}
              />
              <p className="text-xs text-muted-foreground">
                <T>
                  Confirm the SSH host or local alias before connecting. T3 Code opens the SSH
                  tunnel only when you check or join.
                </T>
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="team-join-server"
              >
                <T>Team server URL</T>
              </label>
              <Input
                id="team-join-server"
                type="url"
                value={serverUrl}
                onChange={(event) => {
                  setServerUrl(event.currentTarget.value);
                  setPreview(null);
                  setErrorMessage(null);
                }}
                placeholder="https://team.example.com"
                disabled={submitting}
              />
            </div>
          )}
        </div>
      ) : null}

      {!passwordMode && (initialToken.trim().length === 0 || unsupportedInitialSsh) ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="team-join-token">
            <T>Invite token</T>
          </label>
          <Input
            id="team-join-token"
            type="password"
            value={token}
            onChange={(event) => {
              const value = event.currentTarget.value;
              const trimmed = value.trim();
              const link = parseTeamJoinLink(value);
              cancelPendingSshPreview();
              setPreview(null);
              if (link === null && /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed)) {
                setToken("");
                setErrorMessage(
                  gt`Paste a valid team invite link (t3code-team://team/join?... or .../team/join?...).`,
                );
                return;
              }
              if (link?.sshHost && (!sshSupported || sameOriginOnly)) {
                setToken("");
                setErrorMessage(gt`SSH team invites require the T3 Code Team desktop app.`);
                return;
              }
              setToken(link?.token ?? trimmed);
              if (link && !sameOriginOnly) {
                if (link.sshHost) {
                  setTransport("ssh");
                  setSshHost(link.sshHost);
                  setErrorMessage(null);
                } else {
                  setTransport("url");
                  setServerUrl(link.serverUrl);
                  setErrorMessage(null);
                }
                if (link.prefilledPseudo) {
                  setPseudo((current) =>
                    current.trim().length === 0 ? (link.prefilledPseudo ?? "") : current,
                  );
                }
              }
            }}
            placeholder="t3team_..."
            disabled={submitting}
          />
        </div>
      ) : null}

      {passwordMode || !isReconnect ? (
        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-foreground" htmlFor="team-join-pseudo">
            <T>Your pseudo</T>
          </label>
          <Input
            id="team-join-pseudo"
            data-testid="team-join-pseudo-input"
            value={pseudo}
            onChange={(event) => setPseudo(event.currentTarget.value)}
            placeholder={gt`e.g. alice`}
            autoComplete={passwordMode ? "username" : "off"}
            disabled={submitting}
          />
          {preview?.teamType !== "personal" && (
            <p className="text-xs text-muted-foreground">
              <T>
                Threads you start on this team server appear with your pseudo prefix (for example,
                alice: Fix login bug).
              </T>
            </p>
          )}
        </div>
      ) : null}

      {(passwordMode || preview?.requiresPassword) && (
        <div className="space-y-1.5">
          <label htmlFor="team-join-password" className="block text-xs font-medium">
            <T>Password</T>
          </label>
          <Input
            id="team-join-password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={256}
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
            disabled={submitting}
          />
        </div>
      )}
      {errorMessage ? (
        <p
          className="text-xs whitespace-pre-wrap break-words text-destructive"
          role="alert"
          data-testid="team-join-error"
        >
          {errorMessage}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-1">
        {onCancel ? (
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
        <Button
          type="submit"
          disabled={submitting || (isReconnect && transport !== "ssh" && !preview?.prefilledPseudo)}
          data-testid="team-join-submit"
        >
          {submitting ? (
            <>
              <Spinner />
              {isReconnect || passwordMode ? <T>Signing in…</T> : <T>Joining…</T>}
            </>
          ) : isReconnect ? (
            preview?.prefilledPseudo ? (
              gt`Sign in as ${{ pseudo: preview.prefilledPseudo }}`
            ) : (
              gt`Sign in`
            )
          ) : passwordMode ? (
            <T>Sign in</T>
          ) : (
            <T>Join team</T>
          )}
        </Button>
      </div>
    </form>
  );
}
