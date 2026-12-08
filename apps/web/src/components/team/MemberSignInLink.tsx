import { useAtomValue } from "@effect/atom-react";
import { canAssignTeamRole, type EnvironmentId, type TeamMember } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironment, useEnvironmentHttpBaseUrl } from "~/state/environments";
import { teamEnvironment, useTeamEnvironmentState } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatTeamJoinSshTarget } from "../settings/EnvironmentRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  formatResolvedShareableSshTarget,
  isPersonalSshAlias,
  resolveEffectiveShareableSshHost,
  setShareableSshHostOverride,
  useShareableSshHostOverride,
} from "./shareableSshHost";

function useMemberSignInLinkAccess({
  environmentId,
  actor,
  member,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: TeamMember | null;
  readonly member: TeamMember;
}) {
  const baseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const environment = useEnvironment(environmentId);
  const teamState = useTeamEnvironmentState(environmentId);
  const allowed = useAtomValue(
    teamEnvironment.createMemberReconnectLink.permissionAtom(environmentId),
  );
  const sshHostOverride = useShareableSshHostOverride(environmentId);
  const environmentProfile = environment?.entry?.profile
    ? Option.getOrNull(environment.entry.profile)
    : null;
  const sshTarget =
    environmentProfile?._tag === "SshConnectionProfile" ? environmentProfile.target : null;
  const defaultSshHost = sshTarget !== null ? formatTeamJoinSshTarget(sshTarget) : null;
  const resolvedSshHost = sshTarget !== null ? formatResolvedShareableSshTarget(sshTarget) : null;
  const sshHost = resolveEffectiveShareableSshHost({
    publicServerUrl: teamState.team?.publicServerUrl,
    override: sshHostOverride,
    sshTarget,
  });
  const httpUrl = sshHost ? null : (teamState.team?.publicServerUrl ?? baseUrl);
  const canIssue =
    allowed &&
    Boolean(httpUrl || sshHost) &&
    actor !== null &&
    actor.status === "active" &&
    member.status === "active" &&
    (actor.role === "owner" || actor.role === "admin") &&
    canAssignTeamRole(actor.role, member.role);
  return {
    canIssue,
    baseUrl,
    teamState,
    sshHostOverride,
    sshTarget,
    defaultSshHost,
    resolvedSshHost,
    sshHost,
    httpUrl,
  };
}

export function MemberSignInLinkPanel({
  environmentId,
  actor,
  member,
  token,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: TeamMember | null;
  readonly member: TeamMember;
  readonly token: string;
}) {
  const gt = useGT();
  const [sshHostDraft, setSshHostDraft] = useState<string | null>(null);
  const { copyToClipboard: copyDesktopLink, isCopied: copiedDesktop } = useCopyToClipboard({
    target: {
      target: "desktop sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying sign-in link."),
      failureMessage: msg("Failed to copy sign-in link to the clipboard."),
    },
  });
  const { copyToClipboard: copyWebLink, isCopied: copiedWeb } = useCopyToClipboard({
    target: {
      target: "web sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying sign-in link."),
      failureMessage: msg("Failed to copy sign-in link to the clipboard."),
    },
  });
  const {
    canIssue,
    baseUrl,
    teamState,
    sshHostOverride,
    sshTarget,
    defaultSshHost,
    resolvedSshHost,
    sshHost,
    httpUrl,
  } = useMemberSignInLinkAccess({ environmentId, actor, member });
  if (!canIssue) return null;

  const web = httpUrl
    ? new URL("/team/join", httpUrl)
    : sshHost
      ? new URL("/team/join", baseUrl ?? "http://localhost:3773")
      : null;
  const desktop = new URL("t3code-team://team/join");
  if (sshHost) {
    desktop.searchParams.set("ssh", sshHost);
  } else if (httpUrl) {
    desktop.searchParams.set("server", httpUrl);
  }
  if (web) web.hash = new URLSearchParams({ reconnect: token }).toString();
  desktop.searchParams.set("reconnect", token);
  const desktopValue = desktop.toString();
  const webValue = web?.toString() ?? null;
  const showSshHostEditor =
    !teamState.team?.publicServerUrl && (sshTarget !== null || sshHost !== null);
  const usingPersonalAlias =
    sshTarget !== null &&
    isPersonalSshAlias(sshTarget) &&
    resolvedSshHost !== null &&
    sshHost === defaultSshHost;

  return (
    <div
      className="space-y-2.5 rounded-md border border-border/70 bg-muted/20 p-3"
      data-testid={`member-sign-in-link-panel-${member.pseudo}`}
    >
      {showSshHostEditor ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{gt`Shareable SSH host`}</span>
            {usingPersonalAlias ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid={`member-sign-in-use-resolved-ssh-${member.pseudo}`}
                onClick={() => {
                  setSshHostDraft(null);
                  setShareableSshHostOverride(environmentId, resolvedSshHost);
                }}
              >
                <T>
                  Use <Var>{resolvedSshHost}</Var>
                </T>
              </Button>
            ) : null}
          </div>
          <Input
            aria-label={gt`Shareable SSH host`}
            data-testid={`member-sign-in-ssh-host-${member.pseudo}`}
            placeholder={gt`e.g. t3@45.143.196.104`}
            value={sshHostDraft ?? sshHostOverride ?? defaultSshHost ?? ""}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setSshHostDraft(next);
              const trimmed = next.trim();
              if (trimmed.length > 0) {
                setShareableSshHostOverride(
                  environmentId,
                  trimmed === (defaultSshHost ?? "") ? null : trimmed,
                );
              }
            }}
            onBlur={() => {
              if (sshHostDraft !== null && sshHostDraft.trim().length === 0) {
                setShareableSshHostOverride(environmentId, null);
              }
              setSshHostDraft(null);
            }}
          />
          {usingPersonalAlias ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Your connection uses local SSH alias <Var>{defaultSshHost}</Var>. Teammates may need
                a reachable host like <Var>{resolvedSshHost}</Var>.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{gt`Desktop sign-in link`}</p>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Input
              aria-label={gt`Desktop sign-in link`}
              data-testid={`member-sign-in-desktop-link-${member.pseudo}`}
              readOnly
              value={desktopValue}
              onFocus={(event) => event.currentTarget.select()}
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => copyDesktopLink(desktopValue)}
          >
            {copiedDesktop ? <CheckIcon /> : <CopyIcon />}
            {copiedDesktop ? gt`Copied` : gt`Copy`}
          </Button>
        </div>
      </div>
      {webValue ? (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{gt`Web sign-in link`}</p>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                aria-label={gt`Web sign-in link`}
                data-testid={`member-sign-in-web-link-${member.pseudo}`}
                readOnly
                value={webValue}
                onFocus={(event) => event.currentTarget.select()}
              />
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => copyWebLink(webValue)}>
              {copiedWeb ? <CheckIcon /> : <CopyIcon />}
              {copiedWeb ? gt`Copied` : gt`Copy`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function MemberSignInLink({
  environmentId,
  actor,
  member,
  onTokenCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: TeamMember | null;
  readonly member: TeamMember;
  readonly onTokenCreated?: (token: string) => void;
}) {
  const gt = useGT();
  const run = useAtomCommand(teamEnvironment.createMemberReconnectLink);
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const { canIssue } = useMemberSignInLinkAccess({ environmentId, actor, member });
  if (!canIssue) return null;

  const button = (
    <Button
      size="xs"
      variant="outline"
      disabled={pending}
      data-testid={`member-sign-in-link-${member.pseudo}`}
      onClick={async () => {
        if (pending) return;
        setPending(true);
        const result = await run({ environmentId, input: { memberId: member.id } });
        setPending(false);
        if (result._tag === "Success") {
          if (onTokenCreated) {
            onTokenCreated(result.value.token);
          } else {
            setToken(result.value.token);
          }
        }
      }}
    >
      {gt`Sign-in link`}
    </Button>
  );

  if (onTokenCreated) {
    return button;
  }

  return (
    <div className="space-y-2">
      {button}
      {token ? (
        <MemberSignInLinkPanel
          environmentId={environmentId}
          actor={actor}
          member={member}
          token={token}
        />
      ) : null}
    </div>
  );
}
