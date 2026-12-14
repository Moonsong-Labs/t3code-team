// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone CLI migration script run directly with Node.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../src/processRunner.ts";
import { readLiveServerRuntimeState } from "../src/serverRuntimeState.ts";
import * as ServerOwnership from "../src/serverOwnership.ts";
import {
  migrateUpstreamToTeam,
  UpstreamToTeamMigrationConfig,
  type UpstreamToTeamMigrationReport,
} from "../src/team/migrateUpstreamToTeam.ts";

const decodeMigrationConfig = Schema.decodeUnknownSync(UpstreamToTeamMigrationConfig);

interface CliArgs {
  readonly dbPath: string;
  readonly configPath: string;
  readonly mode: "dry-run" | "apply";
  readonly environmentId?: string;
  readonly revokeLegacyAuth?: boolean;
  readonly allowUnmatched?: boolean;
  readonly json: boolean;
}

function printUsage(): void {
  console.log(`Usage:
  vp run team:migrate-upstream -- --db <statev2.sqlite> --config <migration.json> [options]
  node apps/server/scripts/migrate-upstream-to-team.ts --db <statev2.sqlite> --config <migration.json> [options]

Options:
  --db <path>               Path to upstream statev2.sqlite (required)
  --config <path>           Path to migration JSON config (required)
  --dry-run                 Read-only report without writing (default)
  --apply                   Apply migration transactionally (stop T3 server first!)
  --environment-id <id>     Override local environmentId (auto-reads sibling environment-id file)
  --revoke-legacy-auth      Revoke unbound legacy auth_sessions and auth_pairing_links
  --allow-unmatched         Allow --apply to proceed even if some live threads are unmatched
  --json                    Output full report as JSON
  --help                    Show this help

Config:
  Omit projectIds to assign all live projects. projectRepoIdentityKeys overrides
  Git origin lookup by project ID (null skips lookup). Existing keys are kept.
  providerInstanceMap accepts source names or team:{{teamId}}:<source>.
  Set remapThreadProviders to true for threads. Tasks always use the map.
`);
}

function parseCliArgs(argv: ReadonlyArray<string>): CliArgs | null {
  let dbPath = "";
  let configPath = "";
  let mode: "dry-run" | "apply" = "dry-run";
  let environmentId: string | undefined;
  let revokeLegacyAuth: boolean | undefined;
  let allowUnmatched = false;
  let json = false;

  if (argv.includes("--apply") && argv.includes("--dry-run")) {
    throw new Error("Choose either --dry-run or --apply.");
  }
  for (let i = argv[0] === "--" ? 1 : 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      printUsage();
      return null;
    }
    if (arg === "--dry-run") {
      mode = "dry-run";
      continue;
    }
    if (arg === "--apply") {
      mode = "apply";
      continue;
    }
    if (arg === "--revoke-legacy-auth") {
      revokeLegacyAuth = true;
      continue;
    }
    if (arg === "--allow-unmatched") {
      allowUnmatched = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--db") {
      dbPath = argv[++i] ?? "";
      continue;
    }
    if (arg === "--config") {
      configPath = argv[++i] ?? "";
      continue;
    }
    if (arg === "--environment-id") {
      environmentId = argv[++i] ?? "";
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!dbPath || !configPath) {
    printUsage();
    throw new Error("Both --db and --config are required.");
  }
  return {
    dbPath: NodePath.resolve(dbPath),
    configPath: NodePath.resolve(configPath),
    mode,
    ...(environmentId ? { environmentId } : {}),
    ...(revokeLegacyAuth !== undefined ? { revokeLegacyAuth } : {}),
    ...(allowUnmatched ? { allowUnmatched } : {}),
    json,
  };
}

function readSiblingEnvironmentId(dbPath: string): string | undefined {
  const envIdPath = NodePath.join(NodePath.dirname(dbPath), "environment-id");
  try {
    const raw = NodeFS.readFileSync(envIdPath, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function formatReport(report: UpstreamToTeamMigrationReport): string {
  const lines: Array<string> = [
    `Upstream -> Professional Team Migration (${report.mode.toUpperCase()})`,
    `  Team: ${report.teamName} (${report.teamId})${report.createdWorkspace ? " [NEW]" : " [EXISTING]"}`,
    `  Default View: ${report.defaultViewId}`,
    `  Environment ID: ${report.environmentId}`,
    "",
    `Members (${report.membersPreprovisioned.length}):`,
    ...report.membersPreprovisioned.map(
      (m) => `  - ${m.pseudo} (${m.role}) ${m.alreadyExisted ? "[existing]" : "[pre-provision]"}`,
    ),
    "",
    `Projects (${report.projectsAssigned.length}):`,
    ...report.projectsAssigned.map((p) => {
      const action = !p.alreadyAssigned
        ? "assign"
        : p.repoIdentityKey && p.identitySource !== "existing"
          ? "backfill key"
          : "already assigned";
      return `  - ${p.projectId} [${action}] ${p.repoIdentityKey ?? "(no repository key)"} [${p.identitySource}]`;
    }),
    "",
    `Live Threads (${report.threads.totalLive}):`,
    `  - Already attributed: ${report.threads.alreadyAttributed}`,
    `  - Resolved by override: ${report.threads.byOverride}`,
    `  - Resolved by title prefix: ${report.threads.byPrefix}`,
    `  - Resolved by parent lineage: ${report.threads.byLineage}`,
    `  - Resolved by fallback: ${report.threads.byFallback}`,
    `  - Unmatched: ${report.threads.unmatched.length}`,
    `  - Leading prefixes stripped: ${report.threads.prefixesStripped}`,
    `  - Thread providers remapped: ${report.threads.providersRemapped}`,
  ];
  if (report.threads.unmatched.length > 0) {
    lines.push("  Unmatched threads:");
    for (const item of report.threads.unmatched) {
      lines.push(`    * ${item.threadId} [${item.projectId}]: ${JSON.stringify(item.title)}`);
    }
  }
  lines.push(
    "",
    `Scheduled Tasks (${report.scheduledTasks.total}):`,
    `  - To migrate: ${report.scheduledTasks.migrated}`,
    `  - Already migrated: ${report.scheduledTasks.alreadyMigrated}`,
    `  - Leading "scheduled:" prefixes stripped: ${report.scheduledTasks.prefixesStripped}`,
    `  - Providers remapped: ${report.scheduledTasks.providersRemapped}`,
    "",
    `Legacy Auth Cleanup (${report.legacyAuth.revokeRequested ? "ENABLED" : "SKIPPED"}):`,
    `  - Unbound sessions to revoke: ${report.legacyAuth.sessionsToRevoke}`,
    `  - Unbound pairing links to revoke: ${report.legacyAuth.pairingLinksToRevoke}`,
  );
  if (report.mode === "dry-run") {
    lines.push("", "Dry run only — no changes were written. Re-run with --apply to commit.");
  } else {
    lines.push(
      "",
      "Migration committed successfully.",
      "Next: start the T3 Code Team server, configure Team Providers, and issue Sign-in links from Settings -> Teams -> Members.",
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args === null) return;

  if (!NodeFS.existsSync(args.dbPath)) {
    throw new Error(`Database file not found: ${args.dbPath}`);
  }
  if (!NodeFS.existsSync(args.configPath)) {
    throw new Error(`Config file not found: ${args.configPath}`);
  }
  const rawConfig: unknown = JSON.parse(NodeFS.readFileSync(args.configPath, "utf8"));
  const decodedConfig = decodeMigrationConfig(rawConfig);
  const config =
    args.revokeLegacyAuth !== undefined
      ? { ...decodedConfig, revokeLegacyAuth: args.revokeLegacyAuth }
      : decodedConfig;
  const defaultEnvironmentId = args.environmentId ?? readSiblingEnvironmentId(args.dbPath);

  const sqliteLayer = NodeSqliteClient.layer({
    filename: args.dbPath,
    readonly: args.mode === "dry-run",
  });
  const runtimeLayer = Layer.merge(sqliteLayer, ProcessRunner.layer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

  const program = Effect.gen(function* () {
    if (args.mode === "apply") {
      // Refuse to mutate a database owned by a currently running T3 Code server.
      const runtimeStatePath = NodePath.join(NodePath.dirname(args.dbPath), "server-runtime.json");
      yield* ServerOwnership.holdServerOwnershipLock(runtimeStatePath);
      if (Option.isSome(yield* readLiveServerRuntimeState(runtimeStatePath))) {
        return yield* new ServerOwnership.ServerAlreadyRunningError({
          stateDir: NodePath.dirname(args.dbPath),
        });
      }
    }
    return yield* migrateUpstreamToTeam({
      config,
      mode: args.mode,
      ...(defaultEnvironmentId ? { defaultEnvironmentId } : {}),
      ...(args.allowUnmatched ? { allowUnmatched: true } : {}),
    });
  }).pipe(Effect.scoped, Effect.provide(runtimeLayer));

  const report = await Effect.runPromise(program);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
