import type { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isTeamHubOnlyServer } from "../team/hubOnly.ts";
import * as TeamService from "../team/TeamService.ts";

export const canOperateThreadPreview = Effect.fn("preview.canOperateThreadPreview")(function* (
  sessionId: AuthSessionId,
  threadId: ThreadId,
) {
  if (yield* isTeamHubOnlyServer) return false;
  const team = yield* Effect.serviceOption(TeamService.TeamService);
  if (Option.isNone(team)) return true;
  return yield* team.value.assertCanPostInThread(sessionId, threadId).pipe(
    Effect.andThen(team.value.assertCanExecuteOnThreadEnvironment(sessionId, threadId)),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});
