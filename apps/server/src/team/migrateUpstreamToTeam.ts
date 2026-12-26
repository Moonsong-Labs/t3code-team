// oxlint-disable effecttsgo/node-builtin-import -- Uses synchronous UUID generation for deterministic atomic DB migration writes.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { parseTeamProviderInstanceId, TeamPseudo, TeamRole } from "@t3tools/contracts/team";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProcessRunner from "../processRunner.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { runTeamMigrations } from "./migrations.ts";

export const UpstreamToTeamMemberSpec = Schema.Struct({
  pseudo: TeamPseudo,
  role: TeamRole,
  githubLogin: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  githubName: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  githubEmail: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  aliases: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type UpstreamToTeamMemberSpec = typeof UpstreamToTeamMemberSpec.Type;

export const UpstreamToTeamMigrationConfig = Schema.Struct({
  team: Schema.Struct({
    name: TrimmedNonEmptyString,
    id: Schema.optionalKey(TrimmedNonEmptyString),
    defaultViewName: Schema.optionalKey(TrimmedNonEmptyString),
    allowMemberCodexLogin: Schema.optionalKey(Schema.Boolean),
  }),
  environmentId: Schema.optionalKey(TrimmedNonEmptyString),
  environmentName: Schema.optionalKey(TrimmedNonEmptyString),
  members: Schema.Array(UpstreamToTeamMemberSpec),
  aliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  threadOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  fallbackMemberPseudo: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  projectIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  projectRepoIdentityKeys: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  ),
  assignedByPseudo: Schema.optionalKey(TrimmedNonEmptyString),
  providerInstanceMap: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  remapThreadProviders: Schema.optionalKey(Schema.Boolean),
  revokeLegacyAuth: Schema.optionalKey(Schema.Boolean),
});
export type UpstreamToTeamMigrationConfig = typeof UpstreamToTeamMigrationConfig.Type;

export class UpstreamToTeamMigrationError extends Schema.TaggedError<UpstreamToTeamMigrationError>()(
  "UpstreamToTeamMigrationError",
  {
    code: Schema.Literals(["invalid_config", "invalid_state", "unmatched_threads", "sql_error"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ThreadAttributionSource =
  | "already_attributed"
  | "override"
  | "prefix"
  | "lineage"
  | "fallback"
  | "unmatched";

export interface ThreadMigrationPlanItem {
  readonly threadId: string;
  readonly projectId: string;
  readonly originalTitle: string;
  readonly nextTitle: string;
  readonly strippedPrefix: boolean;
  readonly source: ThreadAttributionSource;
  readonly ownerKind: "member" | "team" | null;
  readonly targetPseudo: string | null;
  readonly isScheduled: boolean;
  readonly remappedProviderFrom: string | null;
  readonly remappedProviderTo: string | null;
}

export interface ScheduledTaskMigrationPlanItem {
  readonly taskId: string;
  readonly originalTitle: string;
  readonly nextTitle: string;
  readonly strippedPrefix: boolean;
  readonly alreadyMigrated: boolean;
  readonly remappedProviderFrom: string | null;
  readonly remappedProviderTo: string | null;
}

export interface UpstreamToTeamMigrationReport {
  readonly mode: "dry-run" | "apply";
  readonly teamId: string;
  readonly teamName: string;
  readonly createdWorkspace: boolean;
  readonly defaultViewId: string;
  readonly environmentId: string;
  readonly membersPreprovisioned: ReadonlyArray<{
    readonly pseudo: string;
    readonly role: TeamRole;
    readonly alreadyExisted: boolean;
  }>;
  readonly projectsAssigned: ReadonlyArray<{
    readonly projectId: string;
    readonly alreadyAssigned: boolean;
    readonly repoIdentityKey: string | null;
    readonly identitySource: "existing" | "config" | "origin" | "none";
  }>;
  readonly threads: {
    readonly totalLive: number;
    readonly alreadyAttributed: number;
    readonly byOverride: number;
    readonly byPrefix: number;
    readonly byLineage: number;
    readonly byFallback: number;
    readonly unmatched: ReadonlyArray<{
      readonly threadId: string;
      readonly projectId: string;
      readonly title: string;
    }>;
    readonly prefixesStripped: number;
    readonly providersRemapped: number;
    readonly items: ReadonlyArray<ThreadMigrationPlanItem>;
  };
  readonly scheduledTasks: {
    readonly total: number;
    readonly migrated: number;
    readonly alreadyMigrated: number;
    readonly prefixesStripped: number;
    readonly providersRemapped: number;
    readonly items: ReadonlyArray<ScheduledTaskMigrationPlanItem>;
  };
  readonly legacyAuth: {
    readonly revokeRequested: boolean;
    readonly sessionsToRevoke: number;
    readonly pairingLinksToRevoke: number;
  };
}

interface LiveThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly default_provider: string;
  readonly provider_instance_id: string | null;
  readonly created_at: string;
  readonly payload_json: string;
}

interface SubagentRow {
  readonly thread_id: string;
  readonly child_thread_id: string | null;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly enabled: number;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly pending_outcome_thread_id?: string | null;
  readonly model_selection_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const LEADING_PREFIX_REGEX = /^\s*([a-zA-Z0-9._-]{1,64})\s*:\s*(.*)$/s;
const SCHEDULED_PREFIX_REGEX = /^\s*scheduled\s*:\s*(.*)$/is;

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractParentThreadIdsFromPayload(payloadJson: string): ReadonlyArray<string> {
  const payload = parseJsonObject(payloadJson);
  if (payload === null) return [];
  const candidates: Array<string> = [];
  const pushString = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      candidates.push(value.trim());
    }
  };
  const lineage =
    typeof payload.lineage === "object" &&
    payload.lineage !== null &&
    !Array.isArray(payload.lineage)
      ? (payload.lineage as Record<string, unknown>)
      : null;
  if (lineage !== null) {
    pushString(lineage.parentThreadId);
    pushString(lineage.forkedFromThreadId);
    pushString(lineage.sourceThreadId);
    pushString(lineage.rootThreadId);
  }
  if (typeof payload.delegatedFrom === "string") {
    pushString(payload.delegatedFrom);
  } else if (
    typeof payload.delegatedFrom === "object" &&
    payload.delegatedFrom !== null &&
    !Array.isArray(payload.delegatedFrom)
  ) {
    pushString((payload.delegatedFrom as Record<string, unknown>).threadId);
  }
  pushString(payload.parentThreadId);
  pushString(payload.forkedFromThreadId);
  if (typeof payload.forkedFrom === "string") {
    pushString(payload.forkedFrom);
  } else if (
    typeof payload.forkedFrom === "object" &&
    payload.forkedFrom !== null &&
    !Array.isArray(payload.forkedFrom)
  ) {
    pushString((payload.forkedFrom as Record<string, unknown>).threadId);
  }
  return candidates;
}

function instanceId(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

const resolveOriginKey = Effect.fn("Team.resolveOriginKey")(function* (workspaceRoot: string) {
  if (!workspaceRoot?.trim()) return null;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: "git",
      args: ["remote", "get-url", "origin"],
      cwd: workspaceRoot,
      env: unsetInheritedRepositoryEnv(yield* HostProcess.Environment, yield* HostProcess.Platform),
      timeout: "5 seconds",
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (result?.code !== 0 || result.stdoutInvalidUtf8) return null;
  const remote = result.stdout.trim();
  if (!parseGitRemoteRepository(remote)) return null;
  return sourceControlDefinitions.repositoryKeyFromRemote(remote);
});

function matchLeadingTitlePrefix(
  title: string,
  aliasToPseudo: ReadonlyMap<string, string>,
):
  | { readonly kind: "scheduled"; readonly strippedTitle: string }
  | { readonly kind: "member"; readonly pseudo: string; readonly strippedTitle: string }
  | null {
  const match = LEADING_PREFIX_REGEX.exec(title);
  if (!match) return null;
  const prefixLower = match[1]!.toLowerCase();
  const remainder = match[2]!.trim();
  const strippedTitle = remainder.length > 0 ? remainder : title.trim();
  if (prefixLower === "scheduled") {
    return { kind: "scheduled", strippedTitle };
  }
  const canonicalPseudo = aliasToPseudo.get(prefixLower);
  if (canonicalPseudo !== undefined) {
    return { kind: "member", pseudo: canonicalPseudo, strippedTitle };
  }
  return null;
}

function stripScheduledPrefix(title: string): {
  readonly nextTitle: string;
  readonly stripped: boolean;
} {
  const match = SCHEDULED_PREFIX_REGEX.exec(title);
  if (!match) return { nextTitle: title, stripped: false };
  const remainder = match[1]!.trim();
  return {
    nextTitle: remainder.length > 0 ? remainder : title.trim(),
    stripped: remainder.length > 0 && remainder !== title,
  };
}

const mapSqlError = (operation: string) => (cause: SqlError.SqlError) =>
  new UpstreamToTeamMigrationError({
    code: "sql_error",
    detail: `Database operation failed during ${operation}.`,
    cause,
  });

export const migrateUpstreamToTeam = Effect.fn("Team.migrateUpstreamToTeam")(function* (input: {
  readonly config: UpstreamToTeamMigrationConfig;
  readonly mode: "dry-run" | "apply";
  readonly defaultEnvironmentId?: string;
  readonly now?: string;
  readonly allowUnmatched?: boolean;
}): Effect.fn.Return<
  UpstreamToTeamMigrationReport,
  UpstreamToTeamMigrationError,
  SqlClient.SqlClient | ProcessRunner.ProcessRunner
> {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = input.now ?? DateTime.formatIso(yield* DateTime.now);
  const { config, mode } = input;

  const existingTablesRows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table'
  `.pipe(Effect.mapError(mapSqlError("listTables")));
  const existingTables = new Set(existingTablesRows.map((row) => row.name));

  // Validate member list and build canonical pseudo / alias lookup tables.
  const memberSpecByLower = new Map<string, UpstreamToTeamMemberSpec>();
  for (const member of config.members) {
    const key = member.pseudo.toLowerCase();
    if (memberSpecByLower.has(key)) {
      return yield* new UpstreamToTeamMigrationError({
        code: "invalid_config",
        detail: `Duplicate member pseudo "${member.pseudo}" in migration config.`,
      });
    }
    memberSpecByLower.set(key, member);
  }

  // Inspect existing workspace & members if team tables already exist.
  const existingWorkspace = existingTables.has("team_workspaces")
    ? ((yield* sql<{
        readonly id: string;
        readonly name: string;
        readonly team_type: string;
        readonly default_view_id: string;
      }>`
        SELECT id, name, team_type, default_view_id FROM team_workspaces LIMIT 1
      `.pipe(Effect.mapError(mapSqlError("readWorkspace"))))[0] ?? null)
    : null;

  if (existingWorkspace !== null && existingWorkspace.team_type !== "professional") {
    return yield* new UpstreamToTeamMigrationError({
      code: "invalid_state",
      detail: `Cannot migrate into existing "${existingWorkspace.team_type}" workspace; Professional Team is required.`,
    });
  }

  const existingMembers =
    existingWorkspace !== null && existingTables.has("team_members")
      ? yield* sql<{
          readonly id: string;
          readonly pseudo: string;
          readonly role: TeamRole;
          readonly status: string;
        }>`
          SELECT id, pseudo, role, status FROM team_members
          WHERE team_id = ${existingWorkspace.id} AND status != 'removed'
        `.pipe(Effect.mapError(mapSqlError("readMembers")))
      : [];

  const existingMemberByLower = new Map(
    existingMembers.map((m) => [m.pseudo.toLowerCase(), m] as const),
  );

  // Ensure at least one active owner exists across config + existing DB.
  const ownerSpec = config.members.find((m) => m.role === "owner");
  const existingOwner = existingMembers.find((m) => m.role === "owner" && m.status === "active");
  if (ownerSpec === undefined && existingOwner === undefined) {
    return yield* new UpstreamToTeamMigrationError({
      code: "invalid_config",
      detail: 'At least one member with role "owner" is required in config.members.',
    });
  }

  // Resolve local environmentId from config -> existing team_environments -> defaultEnvironmentId.
  const existingDefaultEnvId =
    existingWorkspace !== null && existingTables.has("team_environments")
      ? ((yield* sql<{ readonly environment_id: string }>`
          SELECT environment_id FROM team_environments
          WHERE team_id = ${existingWorkspace.id} AND is_default = 1
          LIMIT 1
        `.pipe(Effect.mapError(mapSqlError("readDefaultEnvironment"))))[0]?.environment_id ?? null)
      : null;

  const environmentId =
    config.environmentId?.trim() ||
    existingDefaultEnvId ||
    input.defaultEnvironmentId?.trim() ||
    "";
  if (environmentId.length === 0) {
    return yield* new UpstreamToTeamMigrationError({
      code: "invalid_config",
      detail:
        "Could not resolve local environmentId. Provide config.environmentId, pass --environment-id, or run against a state directory containing environment-id.",
    });
  }

  // Build alias -> canonical pseudo map (case-insensitive).
  const canonicalPseudoByLower = new Map<string, string>();
  for (const existing of existingMembers) {
    canonicalPseudoByLower.set(existing.pseudo.toLowerCase(), existing.pseudo);
  }
  for (const spec of config.members) {
    const key = spec.pseudo.toLowerCase();
    if (!canonicalPseudoByLower.has(key)) {
      canonicalPseudoByLower.set(key, spec.pseudo);
    }
  }

  const aliasToPseudo = new Map<string, string>();
  for (const [lower, canonical] of canonicalPseudoByLower) {
    aliasToPseudo.set(lower, canonical);
  }
  for (const spec of config.members) {
    const canonical = canonicalPseudoByLower.get(spec.pseudo.toLowerCase())!;
    if (spec.githubLogin) {
      aliasToPseudo.set(spec.githubLogin.toLowerCase(), canonical);
    }
    for (const alias of spec.aliases ?? []) {
      aliasToPseudo.set(alias.toLowerCase(), canonical);
    }
  }
  for (const [alias, target] of Object.entries(config.aliases ?? {})) {
    const resolved = canonicalPseudoByLower.get(target.trim().toLowerCase());
    if (resolved === undefined) {
      return yield* new UpstreamToTeamMigrationError({
        code: "invalid_config",
        detail: `Alias "${alias}" points to unknown member pseudo "${target}".`,
      });
    }
    aliasToPseudo.set(alias.trim().toLowerCase(), resolved);
  }

  // Validate fallback & overrides & assignedByPseudo.
  let fallbackPseudo: string | null = null;
  if (config.fallbackMemberPseudo) {
    const resolved =
      canonicalPseudoByLower.get(config.fallbackMemberPseudo.toLowerCase()) ??
      aliasToPseudo.get(config.fallbackMemberPseudo.toLowerCase());
    if (resolved === undefined) {
      return yield* new UpstreamToTeamMigrationError({
        code: "invalid_config",
        detail: `fallbackMemberPseudo "${config.fallbackMemberPseudo}" does not match any configured member.`,
      });
    }
    fallbackPseudo = resolved;
  }

  const normalizedOverrides = new Map<
    string,
    { readonly kind: "scheduled" } | { readonly kind: "member"; readonly pseudo: string }
  >();
  for (const [threadId, target] of Object.entries(config.threadOverrides ?? {})) {
    const trimmed = target.trim();
    if (trimmed.toLowerCase() === "scheduled") {
      normalizedOverrides.set(threadId, { kind: "scheduled" });
      continue;
    }
    const resolved =
      canonicalPseudoByLower.get(trimmed.toLowerCase()) ?? aliasToPseudo.get(trimmed.toLowerCase());
    if (resolved === undefined) {
      return yield* new UpstreamToTeamMigrationError({
        code: "invalid_config",
        detail: `threadOverrides["${threadId}"] points to unknown member "${target}".`,
      });
    }
    normalizedOverrides.set(threadId, { kind: "member", pseudo: resolved });
  }

  const assignedByPseudo =
    config.assignedByPseudo !== undefined
      ? (canonicalPseudoByLower.get(config.assignedByPseudo.toLowerCase()) ?? null)
      : (ownerSpec?.pseudo ?? existingOwner?.pseudo ?? null);
  if (assignedByPseudo === null) {
    return yield* new UpstreamToTeamMigrationError({
      code: "invalid_config",
      detail: `assignedByPseudo "${config.assignedByPseudo ?? ""}" does not match any configured member.`,
    });
  }

  const teamId = existingWorkspace?.id ?? config.team.id ?? NodeCrypto.randomUUID();
  const teamName = existingWorkspace?.name ?? config.team.name;
  const defaultViewId = existingWorkspace?.default_view_id ?? NodeCrypto.randomUUID();

  // Assign deterministic or existing IDs for every member.
  const memberIdByPseudo = new Map<string, string>();
  for (const existing of existingMembers) {
    memberIdByPseudo.set(existing.pseudo, existing.id);
  }
  const membersPreprovisioned: Array<{
    readonly pseudo: string;
    readonly role: TeamRole;
    readonly alreadyExisted: boolean;
  }> = [];
  for (const spec of config.members) {
    const existing = existingMemberByLower.get(spec.pseudo.toLowerCase());
    if (existing !== undefined) {
      memberIdByPseudo.set(existing.pseudo, existing.id);
      membersPreprovisioned.push({
        pseudo: existing.pseudo,
        role: existing.role,
        alreadyExisted: true,
      });
    } else {
      const id = NodeCrypto.randomUUID();
      memberIdByPseudo.set(spec.pseudo, id);
      membersPreprovisioned.push({
        pseudo: spec.pseudo,
        role: spec.role,
        alreadyExisted: false,
      });
    }
  }
  const creatorOwnerId = existingOwner?.id ?? memberIdByPseudo.get(ownerSpec!.pseudo)!;

  const providerMap = new Map<string, string>();
  for (const [source, target] of Object.entries(config.providerInstanceMap ?? {})) {
    const expanded = target.trim().replaceAll("{{teamId}}", teamId);
    const qualified = expanded.startsWith("team:") ? expanded : `team:${teamId}:${expanded}`;
    if (parseTeamProviderInstanceId(qualified)?.teamId !== teamId) {
      return yield* new UpstreamToTeamMigrationError({
        code: "invalid_config",
        detail: `Provider target for "${source}" must identify a provider in team "${teamId}".`,
      });
    }
    providerMap.set(source, qualified);
  }
  const providerTargets = new Set(providerMap.values());
  const mappedProvider = (current: string | null) =>
    current && !current.startsWith("team:") ? (providerMap.get(current) ?? null) : null;

  const assignedProjects = existingTables.has("team_project_meta")
    ? yield* sql<{ readonly project_id: string; readonly repo_identity_key: string | null }>`
        SELECT project_id, repo_identity_key FROM team_project_meta WHERE team_id = ${teamId}
      `.pipe(Effect.mapError(mapSqlError("readProjectMeta")))
    : [];
  const existingKeys = new Map(
    assignedProjects.map((row) => [row.project_id, row.repo_identity_key]),
  );
  const projects = existingTables.has("projection_projects")
    ? yield* sql<{ readonly project_id: string; readonly workspace_root: string }>`
        SELECT project_id, workspace_root FROM projection_projects
        WHERE deleted_at IS NULL ORDER BY project_id
      `.pipe(Effect.mapError(mapSqlError("readProjects")))
    : [];
  const selectedIds = config.projectIds && new Set(config.projectIds);
  const projectsAssigned: Array<UpstreamToTeamMigrationReport["projectsAssigned"][number]> = [];
  for (const { project_id: projectId, workspace_root: root } of projects) {
    if (selectedIds && !selectedIds.has(projectId)) continue;
    const existing = existingKeys.get(projectId);
    const assignment = { projectId, alreadyAssigned: existingKeys.has(projectId) };
    const overrides = config.projectRepoIdentityKeys;
    if (existing?.trim()) {
      projectsAssigned.push({
        ...assignment,
        repoIdentityKey: existing,
        identitySource: "existing",
      });
    } else if (overrides && Object.hasOwn(overrides, projectId)) {
      const key = overrides[projectId]?.trim().toLowerCase();
      let repoIdentityKey: string | null = null;
      if (key !== undefined) {
        const remote = `https://${key}`;
        if (/[@?#\\]/.test(key) || parseGitRemoteRepository(remote)?.host !== key.split("/")[0]) {
          return yield* new UpstreamToTeamMigrationError({
            code: "invalid_config",
            detail: `Use a canonical repository key such as github.com/org/repo for project "${projectId}".`,
          });
        }
        repoIdentityKey = sourceControlDefinitions.repositoryKeyFromRemote(remote);
      }
      projectsAssigned.push({ ...assignment, repoIdentityKey, identitySource: "config" });
    } else {
      const repoIdentityKey = yield* resolveOriginKey(root);
      projectsAssigned.push({
        ...assignment,
        repoIdentityKey,
        identitySource: repoIdentityKey ? "origin" : "none",
      });
    }
  }

  const hasThreadProviderInstanceCol =
    existingTables.has("orchestration_v2_projection_threads") &&
    (yield* sql<{
      readonly name: string;
    }>`PRAGMA table_info(orchestration_v2_projection_threads)`.pipe(
      Effect.mapError(mapSqlError("inspectThreads")),
    )).some((col) => col.name === "provider_instance_id");
  const liveThreads = existingTables.has("orchestration_v2_projection_threads")
    ? yield* sql<LiveThreadRow>`
        SELECT thread_id, project_id, title, default_provider, created_at, payload_json,
          ${hasThreadProviderInstanceCol ? sql`provider_instance_id` : sql`NULL`} AS provider_instance_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
      `.pipe(Effect.mapError(mapSqlError("readLiveThreads")))
    : [];

  const existingThreadMetaRows = existingTables.has("team_thread_meta")
    ? yield* sql<{
        readonly thread_id: string;
        readonly owner_kind: "member" | "team";
        readonly creator_member_id: string | null;
        readonly is_scheduled: number;
      }>`
        SELECT thread_id, owner_kind, creator_member_id, is_scheduled
        FROM team_thread_meta
        WHERE team_id = ${teamId}
      `.pipe(Effect.mapError(mapSqlError("readThreadMeta")))
    : [];

  const pseudoByMemberId = new Map<string, string>();
  for (const [pseudo, id] of memberIdByPseudo) {
    pseudoByMemberId.set(id, pseudo);
  }

  const existingThreadMetaById = new Map(
    existingThreadMetaRows.map((row) => [row.thread_id, row] as const),
  );

  // Parent lineage graph: childThreadId -> candidate parent thread IDs.
  const parentCandidatesByThreadId = new Map<string, Array<string>>();
  const addParentCandidate = (childId: string, parentId: string) => {
    if (!childId || !parentId || childId === parentId) return;
    let list = parentCandidatesByThreadId.get(childId);
    if (!list) {
      list = [];
      parentCandidatesByThreadId.set(childId, list);
    }
    if (!list.includes(parentId)) list.push(parentId);
  };

  for (const thread of liveThreads) {
    for (const parentId of extractParentThreadIdsFromPayload(thread.payload_json)) {
      addParentCandidate(thread.thread_id, parentId);
    }
  }
  if (existingTables.has("orchestration_v2_projection_subagents")) {
    const subagents = yield* sql<SubagentRow>`
      SELECT thread_id, child_thread_id
      FROM orchestration_v2_projection_subagents
      WHERE child_thread_id IS NOT NULL
    `.pipe(Effect.mapError(mapSqlError("readSubagents")));
    for (const row of subagents) {
      if (row.child_thread_id) {
        addParentCandidate(row.child_thread_id, row.thread_id);
      }
    }
  }

  const hasPendingOutcomeThreadCol = existingTables.has("scheduled_tasks")
    ? (yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`.pipe(
        Effect.mapError(mapSqlError("inspectScheduledTasks")),
      )).some((col) => col.name === "pending_outcome_thread_id")
    : false;
  const scheduledTaskRows = existingTables.has("scheduled_tasks")
    ? hasPendingOutcomeThreadCol
      ? yield* sql<ScheduledTaskRow>`
          SELECT task_id, title, enabled, project_id, thread_id, pending_outcome_thread_id, model_selection_json, created_at, updated_at
          FROM scheduled_tasks
          ORDER BY created_at ASC, task_id ASC
        `.pipe(Effect.mapError(mapSqlError("readScheduledTasks")))
      : yield* sql<ScheduledTaskRow>`
          SELECT task_id, title, enabled, project_id, thread_id, model_selection_json, created_at, updated_at
          FROM scheduled_tasks
          ORDER BY created_at ASC, task_id ASC
        `.pipe(Effect.mapError(mapSqlError("readScheduledTasks")))
    : [];
  const boundScheduledThreadIds = new Set<string>();
  for (const task of scheduledTaskRows) {
    if (task.thread_id) boundScheduledThreadIds.add(task.thread_id);
    if (task.pending_outcome_thread_id) boundScheduledThreadIds.add(task.pending_outcome_thread_id);
  }

  // Pass 1: direct attribution (existing meta -> override -> prefix -> bound scheduled task thread).
  type ResolvedOwnership =
    | { readonly ownerKind: "team"; readonly pseudo: null; readonly isScheduled: true }
    | { readonly ownerKind: "member"; readonly pseudo: string; readonly isScheduled: false };

  const directOwnershipByThreadId = new Map<
    string,
    {
      readonly ownership: ResolvedOwnership;
      readonly source: Exclude<ThreadAttributionSource, "lineage" | "fallback" | "unmatched">;
      readonly nextTitle: string;
      readonly strippedPrefix: boolean;
    }
  >();

  for (const thread of liveThreads) {
    const existingMeta = existingThreadMetaById.get(thread.thread_id);
    if (existingMeta !== undefined) {
      directOwnershipByThreadId.set(thread.thread_id, {
        ownership:
          existingMeta.owner_kind === "team" || existingMeta.creator_member_id === null
            ? { ownerKind: "team", pseudo: null, isScheduled: true }
            : {
                ownerKind: "member",
                pseudo:
                  pseudoByMemberId.get(existingMeta.creator_member_id) ??
                  existingMeta.creator_member_id,
                isScheduled: false,
              },
        source: "already_attributed",
        nextTitle: thread.title,
        strippedPrefix: false,
      });
      continue;
    }

    const prefixMatch = matchLeadingTitlePrefix(thread.title, aliasToPseudo);
    const override = normalizedOverrides.get(thread.thread_id);
    if (override !== undefined) {
      const prefixMatchesOverride =
        prefixMatch !== null &&
        ((override.kind === "scheduled" && prefixMatch.kind === "scheduled") ||
          (override.kind === "member" &&
            prefixMatch.kind === "member" &&
            prefixMatch.pseudo.toLowerCase() === override.pseudo.toLowerCase()));
      const nextTitle = prefixMatchesOverride ? prefixMatch.strippedTitle : thread.title;
      directOwnershipByThreadId.set(thread.thread_id, {
        ownership:
          override.kind === "scheduled"
            ? { ownerKind: "team", pseudo: null, isScheduled: true }
            : { ownerKind: "member", pseudo: override.pseudo, isScheduled: false },
        source: "override",
        nextTitle,
        strippedPrefix: prefixMatchesOverride && nextTitle !== thread.title,
      });
      continue;
    }

    if (boundScheduledThreadIds.has(thread.thread_id)) {
      const strippedScheduled =
        prefixMatch !== null && prefixMatch.kind === "scheduled" ? prefixMatch.strippedTitle : null;
      const nextTitle = strippedScheduled ?? thread.title;
      directOwnershipByThreadId.set(thread.thread_id, {
        ownership: { ownerKind: "team", pseudo: null, isScheduled: true },
        source: "override",
        nextTitle,
        strippedPrefix: strippedScheduled !== null && nextTitle !== thread.title,
      });
      continue;
    }

    if (prefixMatch !== null) {
      directOwnershipByThreadId.set(thread.thread_id, {
        ownership:
          prefixMatch.kind === "scheduled"
            ? { ownerKind: "team", pseudo: null, isScheduled: true }
            : { ownerKind: "member", pseudo: prefixMatch.pseudo, isScheduled: false },
        source: "prefix",
        nextTitle: prefixMatch.strippedTitle,
        strippedPrefix: prefixMatch.strippedTitle !== thread.title,
      });
    }
  }

  // Pass 2: recursive parent lineage resolution with cycle protection.
  const lineageCache = new Map<string, ResolvedOwnership | null>();
  const resolveByLineage = (threadId: string, visiting: Set<string>): ResolvedOwnership | null => {
    const direct = directOwnershipByThreadId.get(threadId);
    if (direct !== undefined) return direct.ownership;
    if (lineageCache.has(threadId)) return lineageCache.get(threadId)!;
    if (visiting.has(threadId)) return null;
    visiting.add(threadId);
    const parents = parentCandidatesByThreadId.get(threadId) ?? [];
    for (const parentId of parents) {
      const parentExisting = existingThreadMetaById.get(parentId);
      if (parentExisting !== undefined) {
        const resolved: ResolvedOwnership =
          parentExisting.owner_kind === "team" || parentExisting.creator_member_id === null
            ? { ownerKind: "team", pseudo: null, isScheduled: true }
            : {
                ownerKind: "member",
                pseudo:
                  pseudoByMemberId.get(parentExisting.creator_member_id) ??
                  parentExisting.creator_member_id,
                isScheduled: false,
              };
        lineageCache.set(threadId, resolved);
        return resolved;
      }
      const ancestor = resolveByLineage(parentId, visiting);
      if (ancestor !== null) {
        lineageCache.set(threadId, ancestor);
        return ancestor;
      }
    }
    lineageCache.set(threadId, null);
    return null;
  };

  const threadPlanItems: Array<ThreadMigrationPlanItem> = [];
  let alreadyAttributedCount = 0;
  let byOverrideCount = 0;
  let byPrefixCount = 0;
  let byLineageCount = 0;
  let byFallbackCount = 0;
  let threadPrefixesStripped = 0;
  let threadProvidersRemapped = 0;
  const unmatchedThreads: Array<{
    readonly threadId: string;
    readonly projectId: string;
    readonly title: string;
  }> = [];

  for (const thread of liveThreads) {
    const direct = directOwnershipByThreadId.get(thread.thread_id);
    let source: ThreadAttributionSource;
    let ownership: ResolvedOwnership | null;
    let nextTitle = thread.title;
    let strippedPrefix = false;

    if (direct !== undefined) {
      source = direct.source;
      ownership = direct.ownership;
      nextTitle = direct.nextTitle;
      strippedPrefix = direct.strippedPrefix;
    } else {
      const inherited = resolveByLineage(thread.thread_id, new Set<string>());
      if (inherited !== null) {
        source = "lineage";
        ownership = inherited;
      } else if (fallbackPseudo !== null) {
        source = "fallback";
        ownership = { ownerKind: "member", pseudo: fallbackPseudo, isScheduled: false };
      } else {
        source = "unmatched";
        ownership = null;
      }
    }

    if (source === "already_attributed") alreadyAttributedCount += 1;
    else if (source === "override") byOverrideCount += 1;
    else if (source === "prefix") byPrefixCount += 1;
    else if (source === "lineage") byLineageCount += 1;
    else if (source === "fallback") byFallbackCount += 1;
    else {
      unmatchedThreads.push({
        threadId: thread.thread_id,
        projectId: thread.project_id,
        title: thread.title,
      });
    }
    if (strippedPrefix) threadPrefixesStripped += 1;

    let remappedProviderFrom: string | null = null;
    let remappedProviderTo: string | null = null;
    if (config.remapThreadProviders === true && source !== "unmatched") {
      const payload = parseJsonObject(thread.payload_json);
      const modelSel =
        payload &&
        typeof payload.modelSelection === "object" &&
        payload.modelSelection !== null &&
        !Array.isArray(payload.modelSelection)
          ? (payload.modelSelection as Record<string, unknown>)
          : null;
      const currentInstanceId =
        instanceId(modelSel?.instanceId) ??
        instanceId(thread.provider_instance_id) ??
        instanceId(payload?.providerInstanceId) ??
        instanceId(modelSel?.provider) ??
        instanceId(thread.default_provider);
      remappedProviderTo = mappedProvider(currentInstanceId);
      if (remappedProviderTo !== null) {
        remappedProviderFrom = currentInstanceId;
      } else if (currentInstanceId !== null && providerTargets.has(currentInstanceId)) {
        // Earlier imports could qualify the selection but leave a stale default_provider.
        const mirrors = [
          thread.default_provider,
          ...(hasThreadProviderInstanceCol ? [thread.provider_instance_id] : []),
          payload?.providerInstanceId,
          modelSel?.instanceId,
        ];
        const stale = mirrors.findIndex((value) => value !== currentInstanceId);
        if (stale !== -1) {
          remappedProviderFrom = instanceId(mirrors[stale]);
          remappedProviderTo = currentInstanceId;
        }
      }
      if (remappedProviderTo !== null) threadProvidersRemapped += 1;
    }

    threadPlanItems.push({
      threadId: thread.thread_id,
      projectId: thread.project_id,
      originalTitle: thread.title,
      nextTitle,
      strippedPrefix,
      source,
      ownerKind: ownership?.ownerKind ?? null,
      targetPseudo: ownership?.pseudo ?? null,
      isScheduled: ownership?.isScheduled ?? false,
      remappedProviderFrom,
      remappedProviderTo,
    });
  }

  // Scheduled tasks plan (rows already loaded above for bound-thread attribution).

  const existingScheduledMetaIds = existingTables.has("team_scheduled_task_meta")
    ? new Set(
        (yield* sql<{ readonly task_id: string }>`
          SELECT task_id FROM team_scheduled_task_meta WHERE team_id = ${teamId}
        `.pipe(Effect.mapError(mapSqlError("readScheduledTaskMeta")))).map((row) => row.task_id),
      )
    : new Set<string>();

  const scheduledTaskPlanItems: Array<ScheduledTaskMigrationPlanItem> = [];
  let scheduledTasksMigrated = 0;
  let scheduledTasksAlreadyMigrated = 0;
  let scheduledTaskPrefixesStripped = 0;
  let scheduledTaskProvidersRemapped = 0;

  for (const task of scheduledTaskRows) {
    const alreadyMigrated = existingScheduledMetaIds.has(task.task_id);
    if (alreadyMigrated) scheduledTasksAlreadyMigrated += 1;
    else scheduledTasksMigrated += 1;

    const { nextTitle, stripped } = alreadyMigrated
      ? { nextTitle: task.title, stripped: false }
      : stripScheduledPrefix(task.title);
    if (stripped) scheduledTaskPrefixesStripped += 1;

    const selection = parseJsonObject(task.model_selection_json);
    const currentInstanceId = instanceId(selection?.instanceId) ?? instanceId(selection?.provider);
    const mappedInstanceId = mappedProvider(currentInstanceId);
    if (mappedInstanceId !== null) scheduledTaskProvidersRemapped += 1;

    scheduledTaskPlanItems.push({
      taskId: task.task_id,
      originalTitle: task.title,
      nextTitle,
      strippedPrefix: stripped,
      alreadyMigrated,
      remappedProviderFrom: mappedInstanceId !== null ? currentInstanceId : null,
      remappedProviderTo: mappedInstanceId,
    });
  }

  // Legacy auth cleanup counts.
  const revokeLegacyAuth = config.revokeLegacyAuth === true;
  let sessionsToRevoke = 0;
  let pairingLinksToRevoke = 0;
  if (revokeLegacyAuth) {
    if (existingTables.has("auth_sessions")) {
      const countRows = existingTables.has("team_session_meta")
        ? yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM auth_sessions
            WHERE revoked_at IS NULL
              AND session_id NOT IN (SELECT session_id FROM team_session_meta)
          `.pipe(Effect.mapError(mapSqlError("countLegacySessions")))
        : yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM auth_sessions WHERE revoked_at IS NULL
          `.pipe(Effect.mapError(mapSqlError("countLegacySessions")));
      sessionsToRevoke = countRows[0]?.count ?? 0;
    }
    if (existingTables.has("auth_pairing_links")) {
      const countRows = existingTables.has("team_pairing_meta")
        ? yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM auth_pairing_links
            WHERE revoked_at IS NULL AND consumed_at IS NULL
              AND id NOT IN (SELECT pairing_link_id FROM team_pairing_meta)
          `.pipe(Effect.mapError(mapSqlError("countLegacyPairingLinks")))
        : yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM auth_pairing_links
            WHERE revoked_at IS NULL AND consumed_at IS NULL
          `.pipe(Effect.mapError(mapSqlError("countLegacyPairingLinks")));
      pairingLinksToRevoke = countRows[0]?.count ?? 0;
    }
  }

  const report: UpstreamToTeamMigrationReport = {
    mode,
    teamId,
    teamName,
    createdWorkspace: existingWorkspace === null,
    defaultViewId,
    environmentId,
    membersPreprovisioned,
    projectsAssigned,
    threads: {
      totalLive: liveThreads.length,
      alreadyAttributed: alreadyAttributedCount,
      byOverride: byOverrideCount,
      byPrefix: byPrefixCount,
      byLineage: byLineageCount,
      byFallback: byFallbackCount,
      unmatched: unmatchedThreads,
      prefixesStripped: threadPrefixesStripped,
      providersRemapped: threadProvidersRemapped,
      items: threadPlanItems,
    },
    scheduledTasks: {
      total: scheduledTaskRows.length,
      migrated: scheduledTasksMigrated,
      alreadyMigrated: scheduledTasksAlreadyMigrated,
      prefixesStripped: scheduledTaskPrefixesStripped,
      providersRemapped: scheduledTaskProvidersRemapped,
      items: scheduledTaskPlanItems,
    },
    legacyAuth: {
      revokeRequested: revokeLegacyAuth,
      sessionsToRevoke,
      pairingLinksToRevoke,
    },
  };

  if (mode === "dry-run") {
    return report;
  }

  if (unmatchedThreads.length > 0 && input.allowUnmatched !== true) {
    return yield* new UpstreamToTeamMigrationError({
      code: "unmatched_threads",
      detail: `${unmatchedThreads.length} live thread(s) could not be attributed to any member. Add threadOverrides, aliases, or fallbackMemberPseudo (or inspect with --dry-run).`,
    });
  }

  // Ensure all team_* sidecar tables are migrated before opening the atomic data transaction.
  yield* runTeamMigrations().pipe(Effect.mapError(mapSqlError("runTeamMigrations")));

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        // 1. Create workspace, default view, and default environment if missing.
        if (existingWorkspace === null) {
          yield* sql`
            INSERT INTO team_workspaces (
              id, singleton, name, team_type, creator_member_id, default_view_id,
              allow_member_codex_login, codex_seat_mode, created_at, updated_at
            )
            VALUES (
              ${teamId},
              1,
              ${teamName},
              'professional',
              ${creatorOwnerId},
              ${defaultViewId},
              ${config.team.allowMemberCodexLogin === true ? 1 : 0},
              ${config.team.allowMemberCodexLogin === true ? "per_member" : "disabled"},
              ${nowIso},
              ${nowIso}
            )
          `;
          yield* sql`
            INSERT OR IGNORE INTO team_views (
              id, team_id, name, description, is_default, read_all,
              read_roles_json, read_member_ids_json,
              post_roles_json, post_member_ids_json,
              created_at, updated_at
            )
            VALUES (
              ${defaultViewId},
              ${teamId},
              ${config.team.defaultViewName ?? "Default"},
              NULL,
              1,
              0,
              '["owner","admin","modo","regular"]',
              '[]',
              '["owner","admin","modo","regular"]',
              '[]',
              ${nowIso},
              ${nowIso}
            )
          `;
          yield* sql`
            INSERT OR IGNORE INTO team_environments (
              id, team_id, environment_id, name, is_default, peer_link_id,
              access_roles_json, access_member_ids_json, created_at, updated_at
            )
            VALUES (
              ${NodeCrypto.randomUUID()},
              ${teamId},
              ${environmentId},
              ${config.environmentName ?? "Team Server"},
              1,
              NULL,
              '["owner","admin","modo","regular"]',
              '[]',
              ${nowIso},
              ${nowIso}
            )
          `;
        } else if (config.team.allowMemberCodexLogin !== undefined) {
          yield* sql`
            UPDATE team_workspaces
            SET allow_member_codex_login = ${config.team.allowMemberCodexLogin ? 1 : 0},
                codex_seat_mode = ${config.team.allowMemberCodexLogin ? "per_member" : "disabled"},
                updated_at = ${nowIso}
            WHERE id = ${teamId}
              AND (
                allow_member_codex_login <> ${config.team.allowMemberCodexLogin ? 1 : 0}
                OR codex_seat_mode <> ${config.team.allowMemberCodexLogin ? "per_member" : "disabled"}
              )
          `;
        }

        // 2. Pre-provision missing active members (idempotent).
        for (const spec of config.members) {
          const existing = existingMemberByLower.get(spec.pseudo.toLowerCase());
          if (existing === undefined) {
            const memberId = memberIdByPseudo.get(spec.pseudo)!;
            yield* sql`
              INSERT INTO team_members (
                id, team_id, pseudo, role, status,
                github_login, github_name, github_email,
                created_at, updated_at
              )
              VALUES (
                ${memberId},
                ${teamId},
                ${spec.pseudo},
                ${spec.role},
                'active',
                ${spec.githubLogin ?? null},
                ${spec.githubName ?? null},
                ${spec.githubEmail ?? null},
                ${nowIso},
                ${nowIso}
              )
            `;
          } else if (spec.githubLogin || spec.githubName || spec.githubEmail) {
            yield* sql`
              UPDATE team_members
              SET github_login = COALESCE(github_login, ${spec.githubLogin ?? null}),
                  github_name = COALESCE(github_name, ${spec.githubName ?? null}),
                  github_email = COALESCE(github_email, ${spec.githubEmail ?? null}),
                  updated_at = ${nowIso}
              WHERE id = ${existing.id} AND (
                (github_login IS NULL AND ${spec.githubLogin ?? null} IS NOT NULL) OR
                (github_name IS NULL AND ${spec.githubName ?? null} IS NOT NULL) OR
                (github_email IS NULL AND ${spec.githubEmail ?? null} IS NOT NULL)
              )
            `;
          }
        }

        // 3. Assign configured projects in team_project_meta.
        const assignerId = memberIdByPseudo.get(assignedByPseudo)!;
        for (const item of projectsAssigned) {
          if (item.alreadyAssigned) {
            if (item.identitySource !== "existing" && item.repoIdentityKey !== null) {
              yield* sql`
                UPDATE team_project_meta
                SET repo_identity_key = ${item.repoIdentityKey}, updated_at = ${nowIso}
                WHERE project_id = ${item.projectId} AND team_id = ${teamId}
                  AND repo_identity_key IS ${existingKeys.get(item.projectId) ?? null}
              `;
            }
            continue;
          }
          yield* sql`
            INSERT OR IGNORE INTO team_project_meta (
              project_id, team_id, default_view_id, repo_identity_key,
              assigned_by_member_id, created_at, updated_at
            )
            VALUES (
              ${item.projectId},
              ${teamId},
              NULL,
              ${item.repoIdentityKey},
              ${assignerId},
              ${nowIso},
              ${nowIso}
            )
          `;
        }

        // 4. Attribute live threads & strip matched leading prefixes (+ optional provider remap).
        const threadCreatedAtById = new Map(
          liveThreads.map((row) => [row.thread_id, row.created_at] as const),
        );
        for (const item of threadPlanItems) {
          if (item.source === "unmatched") {
            continue;
          }
          if (item.source !== "already_attributed") {
            const creatorMemberId =
              item.ownerKind === "member" && item.targetPseudo !== null
                ? (memberIdByPseudo.get(item.targetPseudo) ?? null)
                : null;
            yield* sql`
              INSERT OR IGNORE INTO team_thread_meta (
                thread_id, team_id, owner_kind, creator_member_id, view_id,
                locked, locked_by_member_id, execution_environment_id,
                is_local_synced, is_scheduled, created_at
              )
              VALUES (
                ${item.threadId},
                ${teamId},
                ${item.ownerKind!},
                ${creatorMemberId},
                ${defaultViewId},
                0,
                NULL,
                ${environmentId},
                0,
                ${item.isScheduled ? 1 : 0},
                ${threadCreatedAtById.get(item.threadId) ?? nowIso}
              )
            `;
            if (item.strippedPrefix) {
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET title = ${item.nextTitle},
                    payload_json = json_set(payload_json, '$.title', ${item.nextTitle})
                WHERE thread_id = ${item.threadId}
              `;
            }
          }
          if (item.remappedProviderTo !== null) {
            yield* sql`
              UPDATE orchestration_v2_projection_threads
              SET default_provider = ${item.remappedProviderTo},
                  ${hasThreadProviderInstanceCol ? sql`provider_instance_id = ${item.remappedProviderTo},` : sql``}
                  payload_json = json_set(
                    payload_json,
                    '$.providerInstanceId', ${item.remappedProviderTo},
                    '$.modelSelection.instanceId', ${item.remappedProviderTo}
                  )
              WHERE thread_id = ${item.threadId}
            `;
          }
        }

        // 5. Migrate scheduled tasks into team_scheduled_task_meta, strip leading `scheduled: `, and remap provider.
        const taskRowById = new Map(scheduledTaskRows.map((row) => [row.task_id, row] as const));
        for (const item of scheduledTaskPlanItems) {
          const row = taskRowById.get(item.taskId)!;
          if (!item.alreadyMigrated) {
            yield* sql`
              INSERT OR IGNORE INTO team_scheduled_task_meta (
                task_id, team_id, environment_id, view_id,
                owner_kind, owner_member_id, locked, mcp_access_level,
                enabled, project_id, created_by_member_id, updated_by_member_id,
                created_at, updated_at
              )
              VALUES (
                ${item.taskId},
                ${teamId},
                ${environmentId},
                ${defaultViewId},
                'team',
                NULL,
                0,
                'minimal',
                ${row.enabled},
                ${row.project_id},
                ${creatorOwnerId},
                ${creatorOwnerId},
                ${row.created_at},
                ${nowIso}
              )
            `;
          }
          if (item.strippedPrefix) {
            yield* sql`
              UPDATE scheduled_tasks
              SET title = ${item.nextTitle}, updated_at = ${nowIso}
              WHERE task_id = ${item.taskId}
            `;
          }
          if (item.remappedProviderTo !== null) {
            yield* sql`
              UPDATE scheduled_tasks
              SET model_selection_json = json_set(model_selection_json, '$.instanceId', ${item.remappedProviderTo}),
                  updated_at = ${nowIso}
              WHERE task_id = ${item.taskId}
            `;
          }
        }

        // 6. Optionally revoke unbound legacy auth sessions & pairing links.
        if (revokeLegacyAuth) {
          if (existingTables.has("auth_sessions")) {
            yield* sql`
              UPDATE auth_sessions
              SET revoked_at = ${nowIso}
              WHERE revoked_at IS NULL
                AND session_id NOT IN (SELECT session_id FROM team_session_meta)
            `;
          }
          if (existingTables.has("auth_pairing_links")) {
            yield* sql`
              UPDATE auth_pairing_links
              SET revoked_at = ${nowIso}
              WHERE revoked_at IS NULL AND consumed_at IS NULL
                AND id NOT IN (SELECT pairing_link_id FROM team_pairing_meta)
            `;
          }
        }
      }),
    )
    .pipe(Effect.mapError(mapSqlError("applyTransaction")));

  return report;
});
