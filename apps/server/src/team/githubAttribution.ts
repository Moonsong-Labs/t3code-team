import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";

// A user can select the next model while the current run is still posting.
export const githubAuthorModel = Effect.fn("githubAuthorModel")(function* (
  engine: OrchestratorV2Shape,
  thread: OrchestrationV2ThreadShell,
) {
  if (thread.activeRunId == null) return thread.modelSelection.model;
  const records = yield* engine
    .getThreadRecords(thread.id, ["runs", "providerTurns"], {
      runIds: [thread.activeRunId],
      runningProviderTurnsOnly: true,
    })
    .pipe(Effect.orElseSucceed(() => null));
  const run = records?.runs[0];
  if (!records || !run) return undefined;
  return (
    latestProviderTurnForAttempt(records.providerTurns, run.activeAttemptId)?.model ??
    run.modelSelection.model
  );
});

export function githubBody(body: string, model: string | null | undefined): string {
  const name = model
    ?.replaceAll(/[^\p{L}\p{N} ._:@/+[\]-]/gu, " ")
    .replaceAll(/(?<![\p{L}\p{N}])@/gu, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!name || /(?:^|\/)(?:auto|default|antigravity-default)$/i.test(name) || !body.trim())
    return body;

  const prefix = "co-authored by t3code-team with ";
  // A suggestion's contents are replacement code, even when they look like a credit.
  let fence: string | undefined;
  let inPre = false;
  const content = body
    .replaceAll(
      /^ {0,3}<pre\b[^<>]*>|<\/pre\b[^<>]*>|^ {0,3}(`{3,}|~{3,})([^\r\n]*)|^co-authored by t3code-team with ([^\r\n]+)(?:\r?\n){0,2}/gim,
      (line, marker: string | undefined, rest: string, previous: string) => {
        if (line.trimStart().startsWith("<")) {
          if (!fence) inPre = !line.startsWith("</");
          return line;
        }
        if (inPre) return line;
        if (!marker) {
          const slug =
            /^[\p{L}\p{N}._:@/+[\]-]+(?: [\p{Lu}\p{N}][\p{L}\p{N}._:@/+[\]-]*)*(?: \p{Ll}+)?$/u;
          const prior = previous.trim();
          return fence || (prior !== name && (!slug.test(prior) || prior.endsWith(".")))
            ? line
            : "";
        }
        if (!fence) {
          if (marker.startsWith("~") || !rest.includes("`")) fence = marker;
        } else if (marker.startsWith(fence) && !rest.trim()) {
          fence = undefined;
        }
        return line;
      },
    )
    .trimEnd();
  if (fence || inPre) return body;
  const signed = (content ? content + "\n\n" : "") + prefix + name;
  return signed.length <= 65_536 ? signed : body;
}
