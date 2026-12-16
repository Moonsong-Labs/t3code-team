import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "@effect/vitest";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runTeamMigrations, TEAM_MIGRATIONS } from "./migrations.ts";

describe("team sidecar migrations", () => {
  it.effect.each(["personal", "professional"] as const)(
    "migrates %s View rules without broadening access",
    (teamType) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE team_schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`;
        for (const migration of TEAM_MIGRATIONS.filter((migration) => migration.id < 22)) {
          yield* migration.up(sql);
          yield* sql`INSERT INTO team_schema_migrations VALUES (${migration.id}, ${migration.name}, '2026-01-01')`;
        }
        yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, creator_member_id, created_at, updated_at) VALUES ('team', 1, 'Team', 'default', ${teamType}, 'creator', '2026-01-01', '2026-01-01')`;
        for (const [id, role] of [
          ["creator", "owner"],
          ["staff", "admin"],
          ["explicit", "regular"],
        ])
          yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES (${id}, 'team', ${id}, ${role}, 'active', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES ('removed', 'team', 'removed', 'admin', 'removed', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_views (id, team_id, name, is_default, read_roles_json, read_member_ids_json, post_roles_json, post_member_ids_json, created_at, updated_at) VALUES ('default', 'team', 'Default', 1, '["owner","admin","modo","regular"]', '[]', '[]', '[]', '2026-01-01', '2026-01-01'), ('restricted', 'team', 'Restricted', 0, '["admin"]', '["explicit"]', '[]', '[]', '2026-01-01', '2026-01-01')`;
        yield* runTeamMigrations();
        const rows = yield* sql<{
          id: string;
          read_all: number;
          read_roles_json: string;
          read_member_ids_json: string;
        }>`SELECT id, read_all, read_roles_json, read_member_ids_json FROM team_views ORDER BY id`;
        expect(rows[0]?.read_all).toBe(teamType === "personal" ? 1 : 0);
        expect(rows[1]?.read_all).toBe(0);
        expect(JSON.parse(rows[1]!.read_roles_json)).toEqual(
          teamType === "personal" ? [] : ["admin"],
        );
        expect(JSON.parse(rows[1]!.read_member_ids_json).sort()).toEqual(
          teamType === "personal" ? ["explicit", "staff"] : ["explicit"],
        );
        expect(
          (yield* sql<{ role: string }>`SELECT role FROM team_members ORDER BY id`).map(
            (row) => row.role,
          ),
        ).toEqual(
          teamType === "personal"
            ? ["regular", "regular", "regular", "regular"]
            : ["owner", "regular", "admin", "admin"],
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "retires legacy subscription registrations and usage before new schemas decode them",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE team_schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`;
        for (const migration of TEAM_MIGRATIONS.filter((migration) => migration.id < 19)) {
          yield* migration.up(sql);
          yield* sql`INSERT INTO team_schema_migrations VALUES (${migration.id}, ${migration.name}, '2026-01-01')`;
        }
        yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, created_at, updated_at) VALUES ('legacy', 1, 'Legacy', 'view', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES ('owner', 'legacy', 'alice', 'owner', 'active', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_providers (id, team_id, provider_instance_id, driver, delivery_strategy, secret_key, config_json, enabled, updated_by_member_id, created_at, updated_at) VALUES ('old', 'legacy', 'consumer', 'codex', 'token-lease', 'retired-credential', '{}', 1, 'owner', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_provider_usage (id, team_id, provider_instance_id, member_id, strategy, status_code, created_at) VALUES ('usage', 'legacy', 'consumer', 'owner', 'token-lease', 200, '2026-01-01')`;
        const legacyBindings = JSON.stringify([
          {
            driver: "codex",
            deliveryStrategy: "proxy",
            providerInstanceId: "authorized-api",
            config: { linkedServerInstanceId: "old-link" },
          },
          {
            driver: "claudeAgent",
            deliveryStrategy: "token-lease",
            providerInstanceId: "consumer",
            config: {},
          },
        ]);
        yield* sql`INSERT INTO team_local_bindings (team_id, team_name, team_server_url, providers_json, projects_json, updated_at) VALUES ('legacy', 'Legacy', 'https://team.example', ${legacyBindings}, '[]', '2026-01-01')`;
        yield* runTeamMigrations();
        expect(yield* sql`SELECT creator_member_id FROM team_workspaces`).toEqual([
          { creator_member_id: "owner" },
        ]);
        expect(
          (yield* Effect.result(sql`UPDATE team_workspaces SET creator_member_id = NULL`))._tag,
        ).toBe("Failure");
        const bindings = yield* sql<{
          readonly providers_json: string;
        }>`SELECT providers_json FROM team_local_bindings`;
        expect(JSON.parse(bindings[0]!.providers_json)).toEqual([
          {
            driver: "codex",
            deliveryStrategy: "proxy",
            providerInstanceId: "authorized-api",
            config: {},
          },
        ]);
        expect(yield* sql`SELECT * FROM team_retired_provider_profiles ORDER BY driver`).toEqual([
          { team_id: "legacy", provider_instance_id: "consumer", driver: "claudeAgent" },
          { team_id: "legacy", provider_instance_id: "consumer", driver: "codex" },
        ]);
        expect(yield* sql`SELECT * FROM team_providers`).toEqual([]);
        expect(yield* sql`SELECT * FROM team_provider_usage`).toEqual([]);
        expect(yield* sql`SELECT secret_key FROM team_retired_provider_secrets`).toEqual([
          { secret_key: "retired-credential" },
        ]);
        expect(yield* sql`SELECT team_type FROM team_workspaces`).toEqual([
          { team_type: "professional" },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("defaults legacy workspaces to professional and prevents team type changes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runTeamMigrations();
      yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, created_at, updated_at) VALUES ('old-team', 1, 'Old', 'view', '2026-01-01', '2026-01-01')`;
      const rows = yield* sql<{
        readonly team_type: string;
      }>`SELECT team_type FROM team_workspaces`;
      expect(rows[0]?.team_type).toBe("professional");
      expect(
        (yield* Effect.result(sql`UPDATE team_workspaces SET team_type = 'personal'`))._tag,
      ).toBe("Failure");
      expect(
        (yield* Effect.result(
          sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at) VALUES ('invalid', 2, 'Invalid', 'view', 'other', 'now', 'now')`,
        ))._tag,
      ).toBe("Failure");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("creates all team_* tables independently without touching effect_sql_migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const upstreamBefore = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM effect_sql_migrations
      `;

      const firstRun = yield* runTeamMigrations();
      expect(firstRun).toEqual(TEAM_MIGRATIONS.map((m) => [m.id, m.name]));

      // Idempotent second run executes nothing.
      const secondRun = yield* runTeamMigrations();
      expect(secondRun).toEqual([]);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name
      `;
      expect(tables.map((row) => row.name)).toEqual([
        "team_asset_revisions",
        "team_asset_tombstones",
        "team_automation_codex_auth",
        "team_automation_turn_scopes",
        "team_environments",
        "team_github_app_config",
        "team_github_automation_credentials",
        "team_github_member_credentials",
        "team_invites",
        "team_local_antigravity_auth",
        "team_local_bindings",
        "team_local_codex_auth",
        "team_local_sync_tokens",
        "team_local_sync_watermarks",
        "team_member_antigravity_auth",
        "team_member_codex_auth",
        "team_member_preferences",
        "team_member_reconnect_tokens",
        "team_member_thread_pins",
        "team_member_thread_visits",
        "team_members",
        "team_pairing_meta",
        "team_pending_remote_revocations",
        "team_preprompts",
        "team_project_meta",
        "team_provider_usage",
        "team_providers",
        "team_relay_binding",
        "team_retired_provider_profiles",
        "team_retired_provider_secrets",
        "team_runner_scheduled_tasks",
        "team_scheduled_task_meta",
        "team_schema_migrations",
        "team_session_meta",
        "team_session_scope_ceilings",
        "team_shared_antigravity_auth",
        "team_skills",
        "team_thread_env_labels",
        "team_thread_follows",
        "team_thread_meta",
        "team_thread_notes",
        "team_thread_snoozes",
        "team_turn_meta",
        "team_views",
        "team_workspaces",
      ]);

      // Upstream migration ledger stays untouched and foreign keys remain intact.
      const upstreamAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM effect_sql_migrations
      `;
      expect(upstreamAfter[0]?.count).toBe(upstreamBefore[0]?.count);
      const fkViolations = yield* sql`PRAGMA foreign_key_check`;
      expect(fkViolations).toEqual([]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "serializes concurrent runTeamMigrations calls without UNIQUE constraint failures",
    () =>
      Effect.gen(function* () {
        const [first, second] = yield* Effect.all([runTeamMigrations(), runTeamMigrations()], {
          concurrency: "unbounded",
        });
        const totalExecuted = first.length + second.length;
        expect(totalExecuted).toBe(TEAM_MIGRATIONS.length);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
