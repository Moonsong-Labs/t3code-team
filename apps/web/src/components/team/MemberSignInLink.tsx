import { useAtomValue } from "@effect/atom-react";
import { canAssignTeamRole, type EnvironmentId, type TeamMember } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { useState } from "react";
import { useEnvironment, useEnvironmentHttpBaseUrl } from "~/state/environments";
import { teamEnvironment, useTeamEnvironmentState } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatTeamJoinSshTarget } from "../settings/EnvironmentRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function MemberSignInLink({
  environmentId,
  actor,
  member,
}: {
  readonly environmentId: EnvironmentId;
  readonly actor: TeamMember | null;
  readonly member: TeamMember;
}) {
  const gt = useGT();
  const baseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const environment = useEnvironment(environmentId);
  const teamState = useTeamEnvironmentState(environmentId);
  const allowed = useAtomValue(
    teamEnvironment.createMemberReconnectLink.permissionAtom(environmentId),
  );
  const run = useAtomCommand(teamEnvironment.createMemberReconnectLink);
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const environmentProfile = environment?.entry?.profile
    ? Option.getOrNull(environment.entry.profile)
    : null;
  const sshHost =
    !teamState.team?.publicServerUrl && environmentProfile?._tag === "SshConnectionProfile"
      ? formatTeamJoinSshTarget(environmentProfile.target)
      : null;
  const httpUrl = sshHost ? null : (teamState.team?.publicServerUrl ?? baseUrl);
  if (
    !allowed ||
    (!httpUrl && !sshHost) ||
    !actor ||
    actor.status !== "active" ||
    member.status !== "active" ||
    (actor.role !== "owner" && actor.role !== "admin") ||
    !canAssignTeamRole(actor.role, member.role)
  )
    return null;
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
  if (token) {
    if (web) web.hash = new URLSearchParams({ reconnect: token }).toString();
    desktop.searchParams.set("reconnect", token);
  }
  return (
    <div className="space-y-2">
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={async () => {
          if (pending) return;
          setPending(true);
          const result = await run({ environmentId, input: { memberId: member.id } });
          setPending(false);
          if (result._tag === "Success") setToken(result.value.token);
        }}
      >
        {gt`Sign-in link`}
      </Button>
      {token ? (
        <>
          {web ? (
            <Input
              aria-label={gt`Web sign-in link`}
              readOnly
              value={web.toString()}
              onFocus={(event) => event.currentTarget.select()}
            />
          ) : null}
          <Input
            aria-label={gt`Desktop sign-in link`}
            readOnly
            value={desktop.toString()}
            onFocus={(event) => event.currentTarget.select()}
          />
        </>
      ) : null}
    </div>
  );
}
