import { useAtomValue } from "@effect/atom-react";
import { canAssignTeamRole, type EnvironmentId, type TeamMember } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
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
  const allowed = useAtomValue(
    teamEnvironment.createMemberReconnectLink.permissionAtom(environmentId),
  );
  const run = useAtomCommand(teamEnvironment.createMemberReconnectLink);
  const [pending, setPending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  if (
    !allowed ||
    !baseUrl ||
    !actor ||
    actor.status !== "active" ||
    member.status !== "active" ||
    (actor.role !== "owner" && actor.role !== "admin") ||
    !canAssignTeamRole(actor.role, member.role)
  )
    return null;
  const web = new URL("/team/join", baseUrl);
  const desktop = new URL("t3code-team://team/join");
  desktop.searchParams.set("server", baseUrl);
  if (token) {
    web.hash = new URLSearchParams({ reconnect: token }).toString();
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
        {gt("Sign-in link", { $id: "team.reconnect.action" })}
      </Button>
      {token ? (
        <>
          <Input
            aria-label={gt("Web sign-in link", { $id: "team.reconnect.web" })}
            readOnly
            value={web.toString()}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Input
            aria-label={gt("Desktop sign-in link", { $id: "team.reconnect.desktop" })}
            readOnly
            value={desktop.toString()}
            onFocus={(event) => event.currentTarget.select()}
          />
        </>
      ) : null}
    </div>
  );
}
