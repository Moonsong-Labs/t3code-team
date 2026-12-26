import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TeamRepository } from "./TeamRepository.ts";

export const seedAssignedPersonalThread = Effect.fn("test.seedAssignedPersonalThread")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* TeamRepository;
  const team = Option.getOrThrow(yield* repo.getWorkspace());
  const projectId = ProjectId.make(`project:${threadId}`);
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json) VALUES (${threadId}, ${projectId}, 'Shared thread', 'codex', 'full-access', 'default', NULL, ${now}, ${now}, NULL, NULL, '{}')`;
  yield* repo.upsertProjectAssignment({
    projectId,
    teamId: team.id,
    defaultViewId: null,
    repoIdentityKey: null,
    assignedByMemberId: team.creatorMemberId!,
    createdAt: now,
    updatedAt: now,
  });
  return projectId;
});
