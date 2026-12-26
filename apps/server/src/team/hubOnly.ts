import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TerminalCwdStatError } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as TeamRepository from "./TeamRepository.ts";

export const TEAM_HUB_ONLY_AGENT_ERROR_MESSAGE =
  "This server was explicitly started with --team-hub-only and cannot spawn coding agents locally. Personal Teams require each member’s own local environment and account. Professional Teams can use an attached runner (such as t3runner).";

const TEAM_HUB_ONLY_TERMINAL_ERROR_MESSAGE =
  "This server was explicitly started with --team-hub-only and cannot spawn local shell terminals. Personal Teams require each member’s own local environment. Professional Teams can use terminals on an attached runner (such as t3runner).";

export class TeamHubOnlyExecutionRefusedError extends Schema.TaggedError<TeamHubOnlyExecutionRefusedError>()(
  "TeamHubOnlyExecutionRefusedError",
  {
    operation: Schema.Literals(["agent", "terminal"]),
    message: Schema.String,
  },
) {}

export const isPersonalTeamServer = Effect.gen(function* () {
  const repository = yield* Effect.serviceOption(TeamRepository.TeamRepository);
  if (Option.isNone(repository)) return false;
  return yield* repository.value.getWorkspace().pipe(
    Effect.map((team) => Option.isSome(team) && team.value.teamType === "personal"),
    Effect.orElseSucceed(() => true),
  );
});

export const assertPersonalTeamRemoteAccessAllowed = isPersonalTeamServer.pipe(
  Effect.flatMap((personal) =>
    personal
      ? Effect.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            requiredPermission: "team:personal_collaboration_only",
            message:
              "Personal Team hubs cannot attach or relay private remote environments. Read explicitly shared context through the team hub.",
          }),
        )
      : Effect.void,
  ),
);

export const isTeamHubOnlyServer = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  return Option.isSome(config) && config.value.teamHubOnly === true;
});

export const assertLocalAgentRpcExecutionAllowed = isTeamHubOnlyServer.pipe(
  Effect.flatMap((hubOnly) =>
    hubOnly
      ? Effect.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            requiredPermission: "team:hub_runner_required",
            message: TEAM_HUB_ONLY_AGENT_ERROR_MESSAGE,
          }),
        )
      : Effect.void,
  ),
);

export const assertLocalAgentMcpExecutionAllowed = isTeamHubOnlyServer.pipe(
  Effect.flatMap((hubOnly) =>
    hubOnly
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: TEAM_HUB_ONLY_AGENT_ERROR_MESSAGE,
          }),
        )
      : Effect.void,
  ),
);

export const assertLocalTerminalRpcExecutionAllowed = isTeamHubOnlyServer.pipe(
  Effect.flatMap((hubOnly) =>
    hubOnly
      ? Effect.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthTerminalOperateScope,
            requiredPermission: "team:hub_runner_required",
            message: TEAM_HUB_ONLY_TERMINAL_ERROR_MESSAGE,
          }),
        )
      : Effect.void,
  ),
);

export const teamHubOnlyTerminalError = (
  cwd: string,
  message = TEAM_HUB_ONLY_TERMINAL_ERROR_MESSAGE,
) =>
  new TerminalCwdStatError({
    cwd,
    cause: new TeamHubOnlyExecutionRefusedError({
      operation: "terminal",
      message,
    }),
  });
