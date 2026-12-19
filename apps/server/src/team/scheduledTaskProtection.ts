import type { ScheduledTaskId } from "@t3tools/contracts";
import { ProcessSandbox } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { readRunnerBinding } from "./RunnerBinding.ts";
import { TeamRepository } from "./TeamRepository.ts";

// The environment descriptor is built before TeamService. Read the same workspace and
// runner binding as the scheduler so attaching a runner changes the advertised mode live.
export const makeScheduledTaskProtection = Effect.fnUntraced(function* (
  isTeamConfigured?: Effect.Effect<boolean>,
) {
  const repository = yield* Effect.serviceOption(TeamRepository);
  const store = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const sandbox = yield* ProcessSandbox;
  return Effect.fn("ScheduledTaskProtection.isProtected")(function* (taskId?: ScheduledTaskId) {
    if (
      sandbox.enabled ||
      (Option.isSome(config) && (config.value.teamBwrapSandbox || config.value.teamHubOnly))
    )
      return true;
    if (isTeamConfigured !== undefined && (yield* isTeamConfigured)) return true;
    if (Option.isSome(repository)) {
      if (
        isTeamConfigured === undefined &&
        (yield* repository.value.getWorkspace().pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => true),
        ))
      )
        return true;
      if (
        taskId !== undefined &&
        (yield* repository.value.getRunnerTaskTeam(taskId).pipe(
          Effect.map((team) => team !== null),
          Effect.orElseSucceed(() => true),
        ))
      )
        return true;
    }
    return (
      Option.isSome(store) &&
      (yield* readRunnerBinding(store.value).pipe(
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => true),
      ))
    );
  });
});
