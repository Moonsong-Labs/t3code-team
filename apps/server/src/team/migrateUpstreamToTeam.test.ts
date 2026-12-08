import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  migrateUpstreamToTeam,
  type UpstreamToTeamMigrationConfig,
} from "./migrateUpstreamToTeam.ts";

const makeTestLayer = () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-migrate-" }).pipe(
    Layer.provideMerge(platform),
  );
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(config));
  return Layer.mergeAll(persistence, config);
};

const seedUpstreamState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = "2026-04-01T10:00:00.000Z";

  // Seed live threads covering: override, direct pseudo prefix, alias prefix, scheduled prefix,
  // lineage parentThreadId, forkedFrom, subagent child, fallback, and soft-deleted (ignored).
  const threads = [
    {
      id: "t-override",
      projectId: "proj-1",
      title: "Fix flaky CI job",
      payload: {
        id: "t-override",
        title: "Fix flaky CI job",
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
      },
      deletedAt: null,
    },
    {
      id: "t-prefix-alice",
      projectId: "proj-1",
      title: "Alice: Implement billing webhook",
      payload: { id: "t-prefix-alice", title: "Alice: Implement billing webhook" },
      deletedAt: null,
    },
    {
      id: "t-alias-bob",
      projectId: "proj-1",
      title: "bob-gh: Refactor auth middleware",
      payload: { id: "t-alias-bob", title: "bob-gh: Refactor auth middleware" },
      deletedAt: null,
    },
    {
      id: "t-scheduled",
      projectId: "proj-1",
      title: "scheduled: Nightly triage report",
      payload: { id: "t-scheduled", title: "scheduled: Nightly triage report" },
      deletedAt: null,
    },
    {
      id: "t-child-lineage",
      projectId: "proj-1",
      title: "Investigate webhook retry edge case",
      payload: {
        id: "t-child-lineage",
        title: "Investigate webhook retry edge case",
        lineage: { parentThreadId: "t-prefix-alice" },
      },
      deletedAt: null,
    },
    {
      id: "t-child-fork",
      projectId: "proj-1",
      title: "Forked middleware cleanup",
      payload: {
        id: "t-child-fork",
        title: "Forked middleware cleanup",
        forkedFrom: "t-alias-bob",
      },
      deletedAt: null,
    },
    {
      id: "t-child-subagent",
      projectId: "proj-1",
      title: "Subagent verification worker",
      payload: { id: "t-child-subagent", title: "Subagent verification worker" },
      deletedAt: null,
    },
    {
      id: "t-unmatched",
      projectId: "proj-1",
      title: "Legacy untagged thread",
      payload: { id: "t-unmatched", title: "Legacy untagged thread" },
      deletedAt: null,
    },
    {
      id: "t-deleted",
      projectId: "proj-1",
      title: "Deleted thread should be ignored",
      payload: { id: "t-deleted", title: "Deleted thread should be ignored" },
      deletedAt: now,
    },
  ];

  for (const t of threads) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode,
        interaction_mode, active_provider_thread_id, created_at, updated_at,
        archived_at, deleted_at, payload_json
      )
      VALUES (
        ${t.id}, ${t.projectId}, ${t.title}, 'claudeAgent', 'full-access',
        'default', NULL, ${now}, ${now},
        NULL, ${t.deletedAt}, ${JSON.stringify(t.payload)}
      )
    `;
  }

  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider,
      provider_thread_id, child_thread_id, origin, status,
      started_at, completed_at, updated_at, payload_json
    )
    VALUES (
      'sub-1', 't-child-lineage', 'run-1', 'node-1', 'claudeAgent',
      NULL, 't-child-subagent', 'delegate', 'completed',
      ${now}, ${now}, ${now}, '{}'
    )
  `;

  yield* sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, last_run_status, run_count
    )
    VALUES (
      'task-nightly',
      'scheduled: Nightly triage',
      'Run nightly triage',
      1,
      '{"kind":"cron","expression":"0 2 * * *"}',
      'proj-1',
      NULL,
      '{"kind":"project"}',
      '{"instanceId":"claudeAgent","model":"claude-sonnet-4-6"}',
      'full-access',
      'default',
      'user',
      'ui',
      ${now},
      ${now},
      'never',
      0
    )
  `;

  yield* sql`
    INSERT INTO auth_sessions (
      session_id, subject, scopes, method, client_device_type,
      issued_at, expires_at, revoked_at
    )
    VALUES (
      'legacy-session-1', 'legacy-user', '["orchestration:read"]', 'bearer', 'desktop',
      ${now}, '2027-01-01T00:00:00.000Z', NULL
    )
  `;

  yield* sql`
    INSERT INTO auth_pairing_links (
      id, credential, method, scopes, subject, label,
      created_at, expires_at, consumed_at, revoked_at
    )
    VALUES (
      'legacy-pair-1', 'cred-hash-1', 'pairing', '["orchestration:read"]', 'legacy-user', 'Old link',
      ${now}, '2027-01-01T00:00:00.000Z', NULL, NULL
    )
  `;
});

const baseConfig: UpstreamToTeamMigrationConfig = {
  team: {
    id: "team-msl",
    name: "Moonsong Labs",
    allowMemberCodexLogin: true,
  },
  environmentId: "env-local-1",
  members: [
    { pseudo: "alice", role: "owner", githubLogin: "alice-gh" },
    { pseudo: "bob", role: "admin", githubLogin: "bob-gh" },
  ],
  threadOverrides: {
    "t-override": "bob",
  },
  projectIds: ["proj-1"],
  providerInstanceMap: {
    claudeAgent: "team:{{teamId}}:company-claude",
  },
  revokeLegacyAuth: true,
};

describe("migrateUpstreamToTeam", () => {
  it.effect(
    "dry-run reports attribution plan and unmatched threads without modifying the database",
    () =>
      Effect.gen(function* () {
        yield* seedUpstreamState;
        const sql = yield* SqlClient.SqlClient;

        const report = yield* migrateUpstreamToTeam({
          config: baseConfig,
          mode: "dry-run",
          now: "2026-04-02T00:00:00.000Z",
        });

        expect(report.mode).toBe("dry-run");
        expect(report.createdWorkspace).toBe(true);
        expect(report.membersPreprovisioned).toHaveLength(2);
        expect(report.threads.totalLive).toBe(8);
        expect(report.threads.byOverride).toBe(1);
        expect(report.threads.byPrefix).toBe(3);
        expect(report.threads.byLineage).toBe(3);
        expect(report.threads.unmatched).toEqual([
          {
            threadId: "t-unmatched",
            projectId: "proj-1",
            title: "Legacy untagged thread",
          },
        ]);
        expect(report.threads.prefixesStripped).toBe(3);
        expect(report.scheduledTasks.migrated).toBe(1);
        expect(report.scheduledTasks.prefixesStripped).toBe(1);
        expect(report.scheduledTasks.providersRemapped).toBe(1);
        expect(report.legacyAuth.sessionsToRevoke).toBe(1);
        expect(report.legacyAuth.pairingLinksToRevoke).toBe(1);

        // Database remains completely untouched (no team_workspaces table created).
        const teamTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'team_workspaces'
        `;
        expect(teamTables).toEqual([]);

        // --apply without fallbackMemberPseudo refuses when unmatched threads remain.
        const failedApply = yield* Effect.result(
          migrateUpstreamToTeam({
            config: baseConfig,
            mode: "apply",
            now: "2026-04-02T00:00:00.000Z",
          }),
        );
        expect(failedApply._tag).toBe("Failure");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "applies atomically, strips prefixes without double-stripping, migrates lineage & scheduled tasks, and is idempotent",
    () =>
      Effect.gen(function* () {
        yield* seedUpstreamState;
        const sql = yield* SqlClient.SqlClient;
        const configWithFallback: UpstreamToTeamMigrationConfig = {
          ...baseConfig,
          fallbackMemberPseudo: "alice",
        };

        const first = yield* migrateUpstreamToTeam({
          config: configWithFallback,
          mode: "apply",
          now: "2026-04-02T00:00:00.000Z",
        });

        expect(first.threads.unmatched).toEqual([]);
        expect(first.threads.byFallback).toBe(1);
        expect(first.threads.prefixesStripped).toBe(3);

        // Pre-provisioned active members exist.
        const members = yield* sql<{
          readonly id: string;
          readonly pseudo: string;
          readonly role: string;
          readonly status: string;
        }>`SELECT id, pseudo, role, status FROM team_members ORDER BY pseudo`;
        expect(members.map((m) => [m.pseudo, m.role, m.status])).toEqual([
          ["alice", "owner", "active"],
          ["bob", "admin", "active"],
        ]);
        const memberIdByPseudo = new Map(members.map((m) => [m.pseudo, m.id]));

        // Thread attributions + recursive lineage (t-child-subagent -> t-child-lineage -> t-prefix-alice).
        const threadMetas = yield* sql<{
          readonly thread_id: string;
          readonly owner_kind: string;
          readonly creator_member_id: string | null;
          readonly is_scheduled: number;
          readonly execution_environment_id: string | null;
        }>`SELECT thread_id, owner_kind, creator_member_id, is_scheduled, execution_environment_id FROM team_thread_meta ORDER BY thread_id`;
        const metaByThreadId = new Map(threadMetas.map((m) => [m.thread_id, m]));
        expect(threadMetas).toHaveLength(8);
        expect(metaByThreadId.get("t-override")?.creator_member_id).toBe(
          memberIdByPseudo.get("bob"),
        );
        expect(metaByThreadId.get("t-prefix-alice")?.creator_member_id).toBe(
          memberIdByPseudo.get("alice"),
        );
        expect(metaByThreadId.get("t-alias-bob")?.creator_member_id).toBe(
          memberIdByPseudo.get("bob"),
        );
        expect(metaByThreadId.get("t-child-lineage")?.creator_member_id).toBe(
          memberIdByPseudo.get("alice"),
        );
        expect(metaByThreadId.get("t-child-subagent")?.creator_member_id).toBe(
          memberIdByPseudo.get("alice"),
        );
        expect(metaByThreadId.get("t-child-fork")?.creator_member_id).toBe(
          memberIdByPseudo.get("bob"),
        );
        expect(metaByThreadId.get("t-unmatched")?.creator_member_id).toBe(
          memberIdByPseudo.get("alice"),
        );
        expect(metaByThreadId.get("t-scheduled")).toMatchObject({
          owner_kind: "team",
          creator_member_id: null,
          is_scheduled: 1,
          execution_environment_id: "env-local-1",
        });

        // Prefixes stripped from BOTH title column and payload_json.$.title.
        const updatedThreads = yield* sql<{
          readonly thread_id: string;
          readonly title: string;
          readonly payload_title: string;
        }>`
          SELECT thread_id, title, json_extract(payload_json, '$.title') AS payload_title
          FROM orchestration_v2_projection_threads
          WHERE thread_id IN ('t-prefix-alice', 't-alias-bob', 't-scheduled')
          ORDER BY thread_id
        `;
        expect(updatedThreads).toEqual([
          {
            thread_id: "t-alias-bob",
            title: "Refactor auth middleware",
            payload_title: "Refactor auth middleware",
          },
          {
            thread_id: "t-prefix-alice",
            title: "Implement billing webhook",
            payload_title: "Implement billing webhook",
          },
          {
            thread_id: "t-scheduled",
            title: "Nightly triage report",
            payload_title: "Nightly triage report",
          },
        ]);

        // Scheduled task migrated, prefix stripped, and model_selection_json remapped to team:<teamId>:*.
        const taskRow = (yield* sql<{
          readonly title: string;
          readonly instance_id: string;
        }>`
          SELECT title, json_extract(model_selection_json, '$.instanceId') AS instance_id
          FROM scheduled_tasks WHERE task_id = 'task-nightly'
        `)[0]!;
        expect(taskRow).toEqual({
          title: "Nightly triage",
          instance_id: "team:team-msl:company-claude",
        });
        const taskMeta = (yield* sql<{
          readonly owner_kind: string;
          readonly environment_id: string;
        }>`SELECT owner_kind, environment_id FROM team_scheduled_task_meta WHERE task_id = 'task-nightly'`)[0]!;
        expect(taskMeta).toEqual({ owner_kind: "team", environment_id: "env-local-1" });

        // Legacy auth sessions & pairing links revoked.
        const activeLegacySessions = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM auth_sessions WHERE revoked_at IS NULL
        `;
        const activeLegacyPairs = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM auth_pairing_links WHERE revoked_at IS NULL
        `;
        expect(activeLegacySessions[0]?.count).toBe(0);
        expect(activeLegacyPairs[0]?.count).toBe(0);

        // Idempotency: second run makes no duplicate changes and strips 0 prefixes.
        const second = yield* migrateUpstreamToTeam({
          config: configWithFallback,
          mode: "apply",
          now: "2026-04-02T01:00:00.000Z",
        });
        expect(second.createdWorkspace).toBe(false);
        expect(second.membersPreprovisioned.every((m) => m.alreadyExisted)).toBe(true);
        expect(second.projectsAssigned.every((p) => p.alreadyAssigned)).toBe(true);
        expect(second.threads.alreadyAttributed).toBe(8);
        expect(second.threads.prefixesStripped).toBe(0);

        // Re-running with remapThreadProviders enabled applies provider remap to already_attributed threads
        // and keeps default_provider, payload_json.$.providerInstanceId, and payload_json.$.modelSelection.instanceId in sync.
        const third = yield* migrateUpstreamToTeam({
          config: { ...configWithFallback, remapThreadProviders: true },
          mode: "apply",
          now: "2026-04-02T02:00:00.000Z",
        });
        expect(third.threads.providersRemapped).toBe(1);
        const remappedRow = (yield* sql<{
          readonly default_provider: string;
          readonly payload_provider: string;
          readonly payload_model_provider: string;
        }>`
          SELECT
            default_provider,
            json_extract(payload_json, '$.providerInstanceId') AS payload_provider,
            json_extract(payload_json, '$.modelSelection.instanceId') AS payload_model_provider
          FROM orchestration_v2_projection_threads
          WHERE thread_id = 't-override'
        `)[0]!;
        expect(remappedRow).toEqual({
          default_provider: "team:team-msl:company-claude",
          payload_provider: "team:team-msl:company-claude",
          payload_model_provider: "team:team-msl:company-claude",
        });
        expect(second.scheduledTasks.alreadyMigrated).toBe(1);
        expect(second.scheduledTasks.prefixesStripped).toBe(0);
        expect(second.scheduledTasks.providersRemapped).toBe(0);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
