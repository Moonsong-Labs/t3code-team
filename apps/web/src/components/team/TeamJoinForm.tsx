import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { TeamInviteJoinResult } from "@t3tools/client-runtime/team";
import {
  parseTeamJoinLink,
  normalizeTeamPseudo,
  type DesktopSshEnvironmentTarget,
  type TeamInvitePreviewResult,
  type TeamRole,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useState, type FormEvent } from "react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { previewTeamInvite, redeemTeamInvite } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { parseManualDesktopSshTarget } from "../settings/ConnectionsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { openTeamGitHubOnboarding } from "./teamGitHubOnboardingState";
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
  onJoined,
  onCancel,
  onSubmittingChange,
}: {
  readonly initialServerUrl: string;
  readonly initialSshHost?: string | null;
  readonly initialToken: string;
  readonly initialPseudo: string | null;
  readonly sameOriginOnly?: boolean;
  readonly onJoined: (result: TeamInviteJoinResult) => void;
  readonly onCancel?: () => void;
  readonly onSubmittingChange?: (submitting: boolean) => void;
}) {
  const gt = useGT();
  const trimmedInitialSshHost = initialSshHost?.trim() ?? "";
  const trimmedInitialServerUrl = initialServerUrl.trim();
  const hasInitialTarget = trimmedInitialSshHost.length > 0 || trimmedInitialServerUrl.length > 0;
  const hasInitialInvite = hasInitialTarget && initialToken.trim().length > 0;
  const [transport, setTransport] = useState<"url" | "ssh">(
    trimmedInitialSshHost.length > 0 ? "ssh" : "url",
  );
  const [serverUrl, setServerUrl] = useState(
    initialServerUrl || (!isElectron ? window.location.origin : ""),
  );
  const [sshHost, setSshHost] = useState(trimmedInitialSshHost);
  const [autoPreviewSsh, setAutoPreviewSsh] = useState(
    trimmedInitialSshHost.length > 0 && initialToken.trim().length > 0,
  );
  const [token, setToken] = useState(initialToken);
  const [password, setPassword] = useState("");
  const [passwordMode, setPasswordMode] = useState(false);
  const [pseudo, setPseudo] = useState(initialPseudo ?? "");
  const [preview, setPreview] = useState<Omit<TeamInvitePreviewResult, "teamId"> | null>(null);
  const [previewing, setPreviewing] = useState(
    hasInitialInvite && (trimmedInitialSshHost.length === 0 || isElectron),
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    trimmedInitialSshHost.length > 0 && !isElectron
      ? gt`SSH team invites require the T3 Code Team desktop app.`
      : null,
  );

  const runPreview = useAtomCommand(previewTeamInvite, { reportFailure: false });
  const runRedeem = useAtomCommand(redeemTeamInvite, { reportFailure: false });

  const fetchPreview = useEffectEvent(
    async (
      targetMode: "url" | "ssh",
      targetServerUrl: string,
      targetSshHost: string,
      targetToken: string,
    ): Promise<
      | { readonly kind: "result"; readonly result: Awaited<ReturnType<typeof runPreview>> }
      | { readonly kind: "invalid-ssh"; readonly message: string }
    > => {
      if (targetMode === "ssh") {
        let sshTarget: DesktopSshEnvironmentTarget;
        try {
          sshTarget = parseManualDesktopSshTarget({
            host: targetSshHost,
            username: "",
            port: "",
          });
        } catch (error) {
          return {
            kind: "invalid-ssh",
            message: error instanceof Error ? error.message : gt`Enter a valid SSH host or alias.`,
          };
        }
        return {
          kind: "result",
          result: await runPreview({
            serverUrl: "",
            sshTarget,
            token: targetToken.trim(),
          }),
        };
      }
      return {
        kind: "result",
        result: await runPreview({
          serverUrl: targetServerUrl.trim(),
          token: targetToken.trim(),
        }),
      };
    },
  );

  const applyPreviewOutcome = useEffectEvent(
    (outcome: Awaited<ReturnType<typeof fetchPreview>>) => {
      setPreviewing(false);
      if (outcome.kind === "invalid-ssh") {
        setErrorMessage(outcome.message);
        return;
      }
      const { result } = outcome;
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
      setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not verify this team invite.`);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads invite preview metadata when opening a team join link
  useEffect(() => {
    if (passwordMode) return;
    if (transport === "ssh") {
      if (!isElectron || !autoPreviewSsh || !sshHost.trim() || !token.trim()) return;
    } else if (!hasInitialInvite && !token.trim()) {
      return;
    }

    let cancelled = false;
    void fetchPreview(transport, serverUrl, sshHost, token).then((outcome) => {
      if (!cancelled) applyPreviewOutcome(outcome);
    });
    return () => {
      cancelled = true;
    };
  }, [hasInitialInvite, transport, serverUrl, sshHost, autoPreviewSsh, token, passwordMode]);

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
      if (!isElectron) {
        setErrorMessage(gt`SSH team invites require the T3 Code Team desktop app.`);
        return;
      }
      let sshTarget: DesktopSshEnvironmentTarget;
      try {
        sshTarget = parseManualDesktopSshTarget({
          host: sshHost,
          username: "",
          port: "",
        });
      } catch (error) {
        setErrorMessage(
          error instanceof Error ? error.message : gt`Enter a valid SSH host or alias.`,
        );
        return;
      }
      setSubmitting(true);
      onSubmittingChange?.(true);
      setErrorMessage(null);
      const result = await runRedeem({
        serverUrl: "",
        sshTarget,
        token: trimmedToken,
        pseudo: normalizedPseudo,
        ...(passwordMode || preview?.requiresPassword ? { password } : {}),
        signInWithPassword: passwordMode,
        establishBrowserSession: false,
      });
      setSubmitting(false);
      onSubmittingChange?.(false);

      if (result._tag === "Success") {
        openTeamGitHubOnboarding(result.value.environmentId);
        onJoined(result.value);
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not join the team.`);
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
      openTeamGitHubOnboarding(result.value.environmentId);
      onJoined(result.value);
      if (sameOrigin) window.location.assign("/");
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not join the team.`);
  };

  return (
    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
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
              setPasswordMode(true);
              setPreviewing(false);
              setErrorMessage(null);
            }}
          >
            <T>Sign in with password</T>
          </Button>
        )}
      </div>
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
            <span className="text-sm font-medium text-foreground">{preview.teamName}</span>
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

      {!hasInitialTarget ? (
        <div className="space-y-2">
          {isElectron && !sameOriginOnly ? (
            <div className="flex gap-2">
              <Button
                type="button"
                size="xs"
                variant={transport === "url" ? "secondary" : "outline"}
                onClick={() => {
                  setTransport("url");
                  setAutoPreviewSsh(false);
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
                  setTransport("ssh");
                  setAutoPreviewSsh(false);
                  setPreviewing(false);
                  setErrorMessage(null);
                }}
              >
                <T>SSH host</T>
              </Button>
            </div>
          ) : null}
          {transport === "ssh" ? (
            <div className="space-y-1.5">
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="team-join-ssh-host"
              >
                <T>SSH host</T>
              </label>
              <Input
                id="team-join-ssh-host"
                data-testid="team-join-ssh-host-input"
                value={sshHost}
                onChange={(event) => {
                  setSshHost(event.currentTarget.value);
                  setAutoPreviewSsh(false);
                }}
                placeholder={gt`user@host or SSH config alias`}
                disabled={submitting}
              />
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
                onChange={(event) => setServerUrl(event.currentTarget.value)}
                placeholder="https://team.example.com"
                disabled={submitting}
              />
            </div>
          )}
        </div>
      ) : null}

      {!passwordMode && initialToken.trim().length === 0 ? (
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
              const link = parseTeamJoinLink(value);
              setToken(link?.token ?? value.trim());
              if (link && !sameOriginOnly) {
                if (link.sshHost) {
                  setTransport("ssh");
                  setSshHost(link.sshHost);
                  setAutoPreviewSsh(true);
                  if (isElectron) {
                    setPreviewing(true);
                    setErrorMessage(null);
                  } else {
                    setPreviewing(false);
                    setErrorMessage(gt`SSH team invites require the T3 Code Team desktop app.`);
                  }
                } else {
                  setTransport("url");
                  setAutoPreviewSsh(false);
                  setServerUrl(link.serverUrl);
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

      {passwordMode || !token.startsWith("t3team_reconnect_") ? (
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
        <p className="text-xs text-destructive" role="alert" data-testid="team-join-error">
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
          disabled={
            submitting ||
            (!passwordMode &&
              token.startsWith("t3team_reconnect_") &&
              transport !== "ssh" &&
              !preview?.prefilledPseudo)
          }
          data-testid="team-join-submit"
        >
          {submitting ? (
            <>
              <Spinner />
              <T>Joining…</T>
            </>
          ) : token.startsWith("t3team_reconnect_") ? (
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
