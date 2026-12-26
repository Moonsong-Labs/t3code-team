import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { PullRequestService } from "../pullRequest/PullRequestService.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import { TeamRepository } from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";
import {
  safeGitHubHost,
  withFailClosedTeamGitHubCredential,
  withResolvedTeamGitHubCredential,
} from "./mcpGitHubAccess.ts";

export const makeSessionGitHubAccess = Effect.gen(function* () {
  const team = Option.getOrUndefined(yield* Effect.serviceOption(TeamService.TeamService));
  const repository = Option.getOrUndefined(yield* Effect.serviceOption(TeamRepository));
  const broker = Option.getOrUndefined(
    yield* Effect.serviceOption(TeamGitHubBroker.TeamGitHubBroker),
  );

  return sessionGitHubAccess(team, repository, broker);
});

export function sessionGitHubAccess(
  team:
    | Pick<TeamService.TeamService["Service"], "isTeamConfigured" | "resolveMemberIdForSession">
    | undefined,
  repository: Pick<TeamRepository["Service"], "getWorkspace"> | undefined,
  broker: Pick<TeamGitHubBroker.TeamGitHubBroker["Service"], "resolveMcpCredential"> | undefined,
) {
  return Effect.fn("Team.withSessionGitHubCredential")(function* <A, E, R, F = never>(
    sessionId: AuthSessionId,
    operation: Effect.Effect<A, E, R>,
    unavailable?: Effect.Effect<never, F>,
  ) {
    if (!team || !(yield* team.isTeamConfigured())) return yield* operation;
    const workspace = repository
      ? yield* repository.getWorkspace().pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    if (Option.isSome(workspace) && workspace.value.teamType === "personal")
      return yield* operation;

    const member = yield* team
      .resolveMemberIdForSession(sessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const credential =
      broker && Option.isSome(member)
        ? yield* broker.resolveMcpCredential({ authorKind: "member", authorMemberId: member.value })
        : null;
    if (!credential || !credential.token || safeGitHubHost(credential.apiBaseUrl) === null) {
      // Multi-provider operations can still use other hosts, but GitHub must never select host auth.
      return yield* unavailable ?? withFailClosedTeamGitHubCredential(operation);
    }
    return yield* withResolvedTeamGitHubCredential(credential, operation);
  });
}

export function pullRequestViewerForSession(
  sessionId: AuthSessionId,
  pullRequests: PullRequestService["Service"],
  access: ReturnType<typeof sessionGitHubAccess>,
): PullRequestService["Service"]["withRoutingCredential"] {
  // Routing verifies the account behind the active pin, so the member pin must wrap verification.
  return (input, operation) =>
    access(sessionId, pullRequests.withRoutingCredential(input, operation));
}
