// oxlint-disable effecttsgo/node-builtin-import -- Uses lstat/chmod/rm for strictly contained isolated GEMINI_HOME directories.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  TeamMemberId,
  makeTeamAntigravitySeatInstanceId,
  type TeamAntigravityAuthMethod,
  type TeamAntigravityLoginFlowState,
  type TeamAntigravityLoginResponseKind,
  type TeamAntigravityLoginStatusResult,
  type TeamId,
  type TeamMemberAntigravityAuthStatus,
  type TeamPreprompt,
  type TeamSharedAntigravityAuthStatus,
  type TeamSkill,
} from "@t3tools/contracts/team";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import {
  antigravityAuthConfigIssue,
  antigravityLoginResponse,
  buildAntigravityAcpSpawnInput,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  type AntigravityAuthConfig,
  type AntigravityAuthorizationUrl,
} from "../provider/antigravityAuthSupport.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import {
  forwardAntigravityCallback,
  validateAntigravityCallbackUrl,
} from "../provider/antigravityCallback.ts";
import { makeAntigravityAcpRuntime } from "../provider/acp/AntigravityAcpSupport.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import { materializeTeamProfileAssetsAtDir } from "./TeamProfileMaterializer.ts";
import { runTeamMigrations } from "./migrations.ts";

const TEAM_MEMBER_PROFILES_DIRNAME = "team-member-profiles";
const TEAM_AUTOMATION_PROFILES_DIRNAME = "team-automation-profiles";
const ANTIGRAVITY_DIRNAME = "antigravity";
const LOCAL_BINDING_MEMBER_ID = TeamMemberId.make("local");
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const LOGIN_FLOW_TIMEOUT = "10 minutes";

export interface TeamAntigravitySeatAuthConfig {
  readonly authMethod: TeamAntigravityAuthMethod;
  readonly gcpProject: string | null;
  readonly gcpLocation: string | null;
}

export interface TeamAntigravitySeatInvalidationEvent {
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId | null | "*";
}

export class TeamAntigravitySeatError extends Schema.TaggedError<TeamAntigravitySeatError>()(
  "TeamAntigravitySeatError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isTeamAntigravitySeatError = Schema.is(TeamAntigravitySeatError);

interface MemberAntigravityAuthRow {
  readonly member_id: string;
  readonly team_id: string;
  readonly account_email: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface SharedAntigravityAuthRow {
  readonly team_id: string;
  readonly account_email: string | null;
  readonly updated_by_member_id: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface LocalAntigravityAuthRow {
  readonly team_id: string;
  readonly account_email: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface InspectedAntigravityTokenFile {
  readonly connected: boolean;
  readonly accountEmail: string | null;
}

interface ActiveLoginFlow {
  readonly flowId: string;
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId | null;
  readonly authMethod: TeamAntigravityAuthMethod;
  readonly responseKind: TeamAntigravityLoginResponseKind;
  readonly status: TeamAntigravityLoginFlowState;
  readonly authorizationUrl: string | null;
  readonly pendingAuth: AntigravityAuthorizationUrl | null;
  readonly submitCode: ((response: string) => Effect.Effect<void>) | null;
  readonly error: string | null;
  readonly scope: Scope.Closeable | null;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

function assertSafePathSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!SAFE_SEGMENT_PATTERN.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid ${label} for isolated Antigravity profile.`);
  }
  return trimmed;
}

function assertContainedPath(rootDir: string, candidatePath: string): string {
  const resolvedRoot = NodePath.resolve(rootDir);
  const resolvedCandidate = NodePath.resolve(candidatePath);
  const prefix = resolvedRoot.endsWith(NodePath.sep)
    ? resolvedRoot
    : `${resolvedRoot}${NodePath.sep}`;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new Error("Refusing path outside isolated Antigravity profiles directory.");
  }
  return resolvedCandidate;
}

function resolveTeamMemberAntigravityHomePath(input: {
  readonly stateDir: string;
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId;
}): string {
  const profilesRoot = NodePath.resolve(input.stateDir, TEAM_MEMBER_PROFILES_DIRNAME);
  const safeTeam = assertSafePathSegment("teamId", input.teamId);
  const safeMember = assertSafePathSegment("memberId", input.memberId);
  return assertContainedPath(
    profilesRoot,
    NodePath.join(profilesRoot, safeTeam, safeMember, ANTIGRAVITY_DIRNAME),
  );
}

function resolveTeamSharedAntigravityHomePath(input: {
  readonly stateDir: string;
  readonly teamId: TeamId;
}): string {
  const profilesRoot = NodePath.resolve(input.stateDir, TEAM_AUTOMATION_PROFILES_DIRNAME);
  const safeTeam = assertSafePathSegment("teamId", input.teamId);
  return assertContainedPath(
    profilesRoot,
    NodePath.join(profilesRoot, safeTeam, ANTIGRAVITY_DIRNAME),
  );
}

function extractAntigravityAccountFromTokenJson(parsed: unknown): InspectedAntigravityTokenFile {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { connected: false, accountEmail: null };
  }
  const record = parsed as Record<string, unknown>;
  const nestedToken =
    typeof record.token === "object" && record.token !== null && !Array.isArray(record.token)
      ? (record.token as Record<string, unknown>)
      : null;
  const hasAccessToken =
    (typeof nestedToken?.access_token === "string" && nestedToken.access_token.trim().length > 0) ||
    (typeof nestedToken?.refresh_token === "string" &&
      nestedToken.refresh_token.trim().length > 0) ||
    (typeof record.access_token === "string" && record.access_token.trim().length > 0) ||
    (typeof record.refresh_token === "string" && record.refresh_token.trim().length > 0);
  if (!hasAccessToken) {
    return { connected: false, accountEmail: null };
  }
  const email =
    typeof record.id_token_email === "string" && record.id_token_email.trim().length > 0
      ? record.id_token_email.trim()
      : null;
  return {
    connected: true,
    accountEmail: email,
  };
}

async function inspectAntigravityTokenFile(
  geminiHome: string,
): Promise<InspectedAntigravityTokenFile> {
  const candidates = [
    NodePath.join(geminiHome, "antigravity-acp", "antigravity-oauth-token"),
    NodePath.join(geminiHome, "antigravity-acp", "acp_token.json"),
  ];
  for (const tokenPath of candidates) {
    const stat = await NodeFSP.lstat(tokenPath).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    const raw = await NodeFSP.readFile(tokenPath, "utf8").catch(() => undefined);
    if (!raw) {
      continue;
    }
    try {
      const inspected = extractAntigravityAccountFromTokenJson(JSON.parse(raw));
      if (inspected.connected) {
        return inspected;
      }
    } catch {
      continue;
    }
  }
  return { connected: false, accountEmail: null };
}

function toAntigravityAuthConfig(config: TeamAntigravitySeatAuthConfig): AntigravityAuthConfig {
  return {
    authMethod: config.authMethod,
    apiKey: "",
    gcpProject: config.gcpProject?.trim() ?? "",
    gcpLocation: config.gcpLocation?.trim() ?? "",
  };
}

function mapMemberAuthRow(row: MemberAntigravityAuthRow): TeamMemberAntigravityAuthStatus {
  return {
    connected: true,
    accountEmail: row.account_email,
    connectedAt: IsoDateTime.make(row.connected_at),
    updatedAt: IsoDateTime.make(row.updated_at),
  };
}

function mapSharedAuthRow(row: SharedAntigravityAuthRow): TeamSharedAntigravityAuthStatus {
  return {
    connected: true,
    accountEmail: row.account_email,
    updatedByMemberId:
      row.updated_by_member_id !== null ? TeamMemberId.make(row.updated_by_member_id) : null,
    connectedAt: IsoDateTime.make(row.connected_at),
    updatedAt: IsoDateTime.make(row.updated_at),
  };
}

function mapLocalAuthRow(row: LocalAntigravityAuthRow): TeamMemberAntigravityAuthStatus {
  return {
    connected: true,
    accountEmail: row.account_email,
    connectedAt: IsoDateTime.make(row.connected_at),
    updatedAt: IsoDateTime.make(row.updated_at),
  };
}

export class TeamAntigravitySeatService extends Context.Service<
  TeamAntigravitySeatService,
  {
    readonly resolveMemberAntigravityHome: (teamId: TeamId, memberId: TeamMemberId) => string;
    readonly resolveSharedAntigravityHome: (teamId: TeamId) => string;
    readonly resolveLocalBindingAntigravityHome: (teamId: TeamId) => string;

    readonly getMemberAuthStatus: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<TeamMemberAntigravityAuthStatus | null, TeamAntigravitySeatError>;
    readonly getSharedAuthStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamSharedAntigravityAuthStatus | null, TeamAntigravitySeatError>;
    readonly getLocalBindingAuthStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamMemberAntigravityAuthStatus | null, TeamAntigravitySeatError>;
    readonly isLocalBindingAntigravityConnected: (
      teamId: TeamId,
    ) => Effect.Effect<boolean, TeamAntigravitySeatError>;

    readonly getMemberAuthGeneration: (
      teamId: TeamId,
      memberId: TeamMemberId,
    ) => Effect.Effect<number>;
    readonly getSharedAuthGeneration: (teamId: TeamId) => Effect.Effect<number>;
    readonly getLocalBindingAuthGeneration: (teamId: TeamId) => Effect.Effect<number>;

    readonly streamInvalidations: Stream.Stream<TeamAntigravitySeatInvalidationEvent>;
    readonly invalidateTeamSessions: (teamId: TeamId) => Effect.Effect<void>;
    readonly listConnectedMemberIds: (
      teamId: TeamId,
    ) => Effect.Effect<ReadonlyArray<TeamMemberId>, TeamAntigravitySeatError>;

    readonly startMemberLogin: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
      readonly authConfig: TeamAntigravitySeatAuthConfig;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (
        auth: TeamMemberAntigravityAuthStatus | null,
      ) => Effect.Effect<void>;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly submitMemberLogin: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
      readonly flowId: string;
      readonly response: string;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly getMemberLoginStatus: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly cancelMemberLogin: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;
    readonly disconnectMember: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;

    readonly startSharedLogin: (input: {
      readonly teamId: TeamId;
      readonly updatedByMemberId: TeamMemberId;
      readonly authConfig: TeamAntigravitySeatAuthConfig;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (
        auth: TeamSharedAntigravityAuthStatus | null,
      ) => Effect.Effect<void>;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly submitSharedLogin: (input: {
      readonly teamId: TeamId;
      readonly flowId: string;
      readonly response: string;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly getSharedLoginStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly cancelSharedLogin: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;
    readonly disconnectShared: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;

    readonly disconnectAllMembersForTeam: (input: {
      readonly teamId: TeamId;
      readonly memberIds?: ReadonlyArray<TeamMemberId>;
    }) => Effect.Effect<void, TeamAntigravitySeatError>;
    readonly disconnectAllForTeam: (input: {
      readonly teamId: TeamId;
      readonly memberIds?: ReadonlyArray<TeamMemberId>;
    }) => Effect.Effect<void, TeamAntigravitySeatError>;

    readonly startLocalBindingLogin: (input: {
      readonly teamId: TeamId;
      readonly authConfig: TeamAntigravitySeatAuthConfig;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly submitLocalBindingLogin: (input: {
      readonly teamId: TeamId;
      readonly flowId: string;
      readonly response: string;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly getLocalBindingLoginStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamAntigravitySeatError>;
    readonly cancelLocalBindingLogin: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;
    readonly disconnectLocalBinding: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamAntigravitySeatError>;

    readonly rematerializeMemberProfile: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
    }) => Effect.Effect<string, TeamAntigravitySeatError>;
    readonly rematerializeSharedProfile: (input: {
      readonly teamId: TeamId;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
    }) => Effect.Effect<string, TeamAntigravitySeatError>;
    readonly rematerializeLocalBindingForTeam: (
      teamId: TeamId,
    ) => Effect.Effect<string | null, TeamAntigravitySeatError>;
  }
>()("t3/team/TeamAntigravitySeatService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
  const installationOption = yield* Effect.serviceOption(
    AntigravityInstallation.AntigravityInstallation,
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const hostHomeDir = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;

  yield* runTeamMigrations();

  const flowsRef = yield* Ref.make<ReadonlyMap<string, ActiveLoginFlow>>(new Map());
  const generationsRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const teamAuthGenerationRef = yield* Ref.make<ReadonlyMap<TeamId, number>>(new Map());
  const teamPurgeEpochRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const loginLocks = new Map<string, Semaphore.Semaphore>();
  const invalidationsPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<TeamAntigravitySeatInvalidationEvent>(),
    PubSub.shutdown,
  );

  const bumpTeamPurgeEpoch = (teamId: TeamId) =>
    Ref.updateAndGet(teamPurgeEpochRef, (current) => {
      const next = new Map(current);
      next.set(teamId, (next.get(teamId) ?? 0) + 1);
      return next;
    }).pipe(Effect.map((m) => m.get(teamId) ?? 0));

  const readTeamPurgeEpoch = (teamId: TeamId) =>
    Ref.get(teamPurgeEpochRef).pipe(Effect.map((m) => m.get(teamId) ?? 0));

  const scanDiskMemberIdsForTeam = (teamId: TeamId) =>
    Effect.tryPromise({
      try: async (): Promise<ReadonlyArray<TeamMemberId>> => {
        const teamDir = assertContainedPath(
          NodePath.resolve(config.stateDir, TEAM_MEMBER_PROFILES_DIRNAME),
          NodePath.resolve(
            config.stateDir,
            TEAM_MEMBER_PROFILES_DIRNAME,
            assertSafePathSegment("teamId", teamId),
          ),
        );
        const entries = await NodeFSP.readdir(teamDir, { withFileTypes: true }).catch(
          (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") return [];
            throw err;
          },
        );
        const ids: Array<TeamMemberId> = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || !SAFE_SEGMENT_PATTERN.test(entry.name)) continue;
          if (entry.name === "." || entry.name === "..") continue;
          ids.push(TeamMemberId.make(entry.name));
        }
        return ids;
      },
      catch: (cause) =>
        new TeamAntigravitySeatError({
          operation: "scanDiskMemberIdsForTeam",
          detail: "Could not enumerate isolated member Antigravity profiles.",
          cause,
        }),
    });

  const memberScopeKey = (teamId: TeamId, memberId: TeamMemberId) => `member:${teamId}:${memberId}`;
  const sharedScopeKey = (teamId: TeamId) => `shared:${teamId}`;
  const localScopeKey = (teamId: TeamId) => `local:${teamId}`;

  const getScopeLock = (key: string): Semaphore.Semaphore => {
    let lock = loginLocks.get(key);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      loginLocks.set(key, lock);
    }
    return lock;
  };

  const bumpGeneration = (key: string) =>
    Ref.updateAndGet(generationsRef, (current) => {
      const next = new Map(current);
      next.set(key, (next.get(key) ?? 0) + 1);
      return next;
    }).pipe(Effect.map((m) => m.get(key) ?? 0));

  const bumpTeamGeneration = (teamId: TeamId) =>
    Ref.updateAndGet(teamAuthGenerationRef, (current) => {
      const next = new Map(current);
      next.set(teamId, (next.get(teamId) ?? 0) + 1);
      return next;
    }).pipe(Effect.map((m) => m.get(teamId) ?? 0));

  const getGeneration = (teamId: TeamId, key: string) =>
    Effect.all([Ref.get(generationsRef), Ref.get(teamAuthGenerationRef)]).pipe(
      Effect.map(
        ([keyMap, teamMap]) => (teamMap.get(teamId) ?? 0) * 1_000_000 + (keyMap.get(key) ?? 0),
      ),
    );

  const publishInvalidation = (event: TeamAntigravitySeatInvalidationEvent) =>
    PubSub.publish(invalidationsPubSub, event).pipe(Effect.asVoid);

  const runSql = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new TeamAntigravitySeatError({
            operation,
            detail: `Antigravity seat storage failed during ${operation}.`,
            cause,
          }),
      ),
    );

  const ensureIsolatedDir = (dir: string) =>
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
        if (hostPlatform !== "win32") {
          await NodeFSP.chmod(dir, 0o700).catch(() => undefined);
        }
      },
      catch: (cause) =>
        new TeamAntigravitySeatError({
          operation: "ensureIsolatedDir",
          detail: "Could not prepare isolated Antigravity profile directory.",
          cause,
        }),
    });

  const removeIsolatedDir = (dir: string) =>
    Effect.tryPromise({
      try: () => NodeFSP.rm(dir, { recursive: true, force: true }),
      catch: (cause) =>
        new TeamAntigravitySeatError({
          operation: "removeIsolatedDir",
          detail: "Could not remove isolated Antigravity profile directory.",
          cause,
        }),
    });

  const stopActiveFlow = Effect.fn("TeamAntigravitySeatService.stopActiveFlow")(function* (
    scopeKey: string,
    markCancelled: boolean,
  ) {
    const existing = (yield* Ref.get(flowsRef)).get(scopeKey);
    if (!existing) return false;
    const wasActive =
      existing.status === "starting" ||
      existing.status === "waiting" ||
      existing.status === "verifying";
    if (markCancelled && !wasActive) {
      return false;
    }
    if (markCancelled) {
      yield* Ref.update(flowsRef, (current) => {
        const next = new Map(current);
        next.set(scopeKey, {
          ...existing,
          status: "cancelled",
          authorizationUrl: null,
          pendingAuth: null,
          submitCode: null,
          error: null,
          scope: null,
          fiber: null,
        });
        return next;
      });
    } else {
      yield* Ref.update(flowsRef, (current) => {
        const next = new Map(current);
        next.delete(scopeKey);
        return next;
      });
    }
    if (existing.fiber) {
      yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
    }
    if (existing.scope) {
      yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
    }
    return wasActive;
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const flows = [...(yield* Ref.get(flowsRef)).keys()];
      for (const key of flows) {
        yield* stopActiveFlow(key, false).pipe(Effect.ignore);
      }
    }),
  );

  const materializeAtDir = Effect.fn("TeamAntigravitySeatService.materializeAtDir")(
    function* (input: {
      readonly teamId: TeamId;
      readonly profileDir: string;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
    }) {
      yield* ensureIsolatedDir(input.profileDir);
      yield* materializeTeamProfileAssetsAtDir({
        profileDir: input.profileDir,
        teamId: input.teamId,
        virtualInstanceId: makeTeamAntigravitySeatInstanceId(input.teamId),
        driver: ProviderDriverKind.make("antigravity"),
        skills: input.skills,
        preprompts: input.preprompts,
        revision: input.assetsRevision,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new TeamAntigravitySeatError({
              operation: "materializeProfile",
              detail: "Could not materialize team skills and pre-prompts into Antigravity profile.",
              cause,
            }),
        ),
      );
      return input.profileDir;
    },
  );

  const getMemberAuthStatus = Effect.fn("TeamAntigravitySeatService.getMemberAuthStatus")(
    function* (input: { readonly teamId: TeamId; readonly memberId: TeamMemberId }) {
      const geminiHome = resolveTeamMemberAntigravityHomePath({
        stateDir: config.stateDir,
        teamId: input.teamId,
        memberId: input.memberId,
      });
      const inspected = yield* Effect.promise(() => inspectAntigravityTokenFile(geminiHome));
      const rows = yield* runSql(
        "getMemberAuthStatus",
        sql<MemberAntigravityAuthRow>`
          SELECT member_id, team_id, account_email, connected_at, updated_at
          FROM team_member_antigravity_auth
          WHERE member_id = ${input.memberId} AND team_id = ${input.teamId}
          LIMIT 1
        `,
      );
      if (!inspected.connected) {
        if (rows.length > 0) {
          yield* runSql(
            "cleanupStaleMemberAuthRow",
            sql`DELETE FROM team_member_antigravity_auth WHERE member_id = ${input.memberId} AND team_id = ${input.teamId}`,
          );
        }
        return null;
      }
      if (rows[0]) {
        return {
          ...mapMemberAuthRow(rows[0]),
          accountEmail: inspected.accountEmail ?? rows[0].account_email,
        };
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* runSql(
        "backfillMemberAuthRow",
        sql`
          INSERT INTO team_member_antigravity_auth (member_id, team_id, account_email, connected_at, updated_at)
          VALUES (${input.memberId}, ${input.teamId}, ${inspected.accountEmail}, ${nowIso}, ${nowIso})
          ON CONFLICT(member_id) DO UPDATE SET
            team_id = excluded.team_id,
            account_email = excluded.account_email,
            updated_at = excluded.updated_at
        `,
      );
      return {
        connected: true,
        accountEmail: inspected.accountEmail,
        connectedAt: IsoDateTime.make(nowIso),
        updatedAt: IsoDateTime.make(nowIso),
      };
    },
  );

  const getSharedAuthStatus = Effect.fn("TeamAntigravitySeatService.getSharedAuthStatus")(
    function* (input: { readonly teamId: TeamId }) {
      const geminiHome = resolveTeamSharedAntigravityHomePath({
        stateDir: config.stateDir,
        teamId: input.teamId,
      });
      const inspected = yield* Effect.promise(() => inspectAntigravityTokenFile(geminiHome));
      const rows = yield* runSql(
        "getSharedAuthStatus",
        sql<SharedAntigravityAuthRow>`
          SELECT team_id, account_email, updated_by_member_id, connected_at, updated_at
          FROM team_shared_antigravity_auth
          WHERE team_id = ${input.teamId}
          LIMIT 1
        `,
      );
      if (!inspected.connected) {
        if (rows.length > 0) {
          yield* runSql(
            "cleanupStaleSharedAuthRow",
            sql`DELETE FROM team_shared_antigravity_auth WHERE team_id = ${input.teamId}`,
          );
        }
        return null;
      }
      if (rows[0]) {
        return {
          ...mapSharedAuthRow(rows[0]),
          accountEmail: inspected.accountEmail ?? rows[0].account_email,
        };
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* runSql(
        "backfillSharedAuthRow",
        sql`
          INSERT INTO team_shared_antigravity_auth (team_id, account_email, updated_by_member_id, connected_at, updated_at)
          VALUES (${input.teamId}, ${inspected.accountEmail}, NULL, ${nowIso}, ${nowIso})
          ON CONFLICT(team_id) DO UPDATE SET
            account_email = excluded.account_email,
            updated_at = excluded.updated_at
        `,
      );
      return {
        connected: true,
        accountEmail: inspected.accountEmail,
        updatedByMemberId: null,
        connectedAt: IsoDateTime.make(nowIso),
        updatedAt: IsoDateTime.make(nowIso),
      };
    },
  );

  const getLocalBindingAuthStatus = Effect.fn(
    "TeamAntigravitySeatService.getLocalBindingAuthStatus",
  )(function* (input: { readonly teamId: TeamId }) {
    const geminiHome = resolveTeamMemberAntigravityHomePath({
      stateDir: config.stateDir,
      teamId: input.teamId,
      memberId: LOCAL_BINDING_MEMBER_ID,
    });
    const inspected = yield* Effect.promise(() => inspectAntigravityTokenFile(geminiHome));
    const rows = yield* runSql(
      "getLocalBindingAuthStatus",
      sql<LocalAntigravityAuthRow>`
        SELECT team_id, account_email, connected_at, updated_at
        FROM team_local_antigravity_auth
        WHERE team_id = ${input.teamId}
        LIMIT 1
      `,
    );
    if (!inspected.connected) {
      if (rows.length > 0) {
        yield* runSql(
          "cleanupStaleLocalAuthRow",
          sql`DELETE FROM team_local_antigravity_auth WHERE team_id = ${input.teamId}`,
        );
      }
      return null;
    }
    if (rows[0]) {
      return {
        ...mapLocalAuthRow(rows[0]),
        accountEmail: inspected.accountEmail ?? rows[0].account_email,
      };
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* runSql(
      "backfillLocalAuthRow",
      sql`
        INSERT INTO team_local_antigravity_auth (team_id, account_email, connected_at, updated_at)
        VALUES (${input.teamId}, ${inspected.accountEmail}, ${nowIso}, ${nowIso})
        ON CONFLICT(team_id) DO UPDATE SET
          account_email = excluded.account_email,
          updated_at = excluded.updated_at
      `,
    );
    return {
      connected: true,
      accountEmail: inspected.accountEmail,
      connectedAt: IsoDateTime.make(nowIso),
      updatedAt: IsoDateTime.make(nowIso),
    };
  });

  const formatFlowResult = (
    flow: ActiveLoginFlow | undefined,
    auth: TeamMemberAntigravityAuthStatus | null,
  ): TeamAntigravityLoginStatusResult => ({
    flowId: flow?.flowId ?? null,
    status: flow?.status ?? "idle",
    authMethod: flow?.authMethod ?? null,
    responseKind: flow?.responseKind ?? null,
    authorizationUrl: flow?.authorizationUrl ?? null,
    error: flow?.error ?? null,
    antigravityAuth: auth,
  });

  const startLoginForScope = Effect.fn("TeamAntigravitySeatService.startLoginForScope")(
    function* (input: {
      readonly scopeKey: string;
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId | null;
      readonly invalidationMemberId?: TeamMemberId | null | "*";
      readonly geminiHome: string;
      readonly authConfig: TeamAntigravitySeatAuthConfig;
      readonly skills: ReadonlyArray<TeamSkill>;
      readonly preprompts: ReadonlyArray<TeamPreprompt>;
      readonly assetsRevision: number;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onAuthenticated: (
        email: string | null,
      ) => Effect.Effect<void, TeamAntigravitySeatError>;
      readonly onStatusChanged?: () => Effect.Effect<void>;
      readonly readAuth: () => Effect.Effect<
        TeamMemberAntigravityAuthStatus | null,
        TeamAntigravitySeatError
      >;
    }) {
      const auth = toAntigravityAuthConfig(input.authConfig);
      const configIssue = antigravityAuthConfigIssue(auth);
      if (configIssue !== null) {
        return yield* new TeamAntigravitySeatError({
          operation: "startLogin",
          detail: configIssue,
        });
      }

      const startedPurgeEpoch = yield* readTeamPurgeEpoch(input.teamId);
      const lock = getScopeLock(input.scopeKey);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* stopActiveFlow(input.scopeKey, false);

          const flowId = yield* random.uuidV4().pipe(
            Effect.mapError(
              (cause) =>
                new TeamAntigravitySeatError({
                  operation: "startLogin",
                  detail: "Could not start Antigravity sign-in.",
                  cause,
                }),
            ),
          );
          const responseKind: TeamAntigravityLoginResponseKind =
            auth.authMethod === "oauth-personal" ? "code" : "callbackUrl";
          const flowScope = yield* Scope.make();
          const initialFlow: ActiveLoginFlow = {
            flowId,
            teamId: input.teamId,
            memberId: input.memberId,
            authMethod: input.authConfig.authMethod,
            responseKind,
            status: "starting",
            authorizationUrl: null,
            pendingAuth: null,
            submitCode: null,
            error: null,
            scope: flowScope,
            fiber: null,
          };
          yield* Ref.update(flowsRef, (current) =>
            new Map(current).set(input.scopeKey, initialFlow),
          );

          const updateFlow = (updater: (current: ActiveLoginFlow) => ActiveLoginFlow) =>
            Ref.update(flowsRef, (current) => {
              const existing = current.get(input.scopeKey);
              if (!existing || existing.flowId !== flowId) return current;
              return new Map(current).set(input.scopeKey, updater(existing));
            });

          const baseEnv = yield* withVendorCliInstallPath(hostEnv);
          const userHome = resolveAntigravityUserHome(hostPlatform, baseEnv, hostHomeDir);
          const authUrlReady = yield* Deferred.make<void>();

          const runFlow = Effect.gen(function* () {
            const installation = yield* Effect.fromOption(installationOption).pipe(
              Effect.mapError(
                (cause) =>
                  new TeamAntigravitySeatError({
                    operation: "acquireAntigravityBinary",
                    detail: "Antigravity runtime service is unavailable on this server.",
                    cause,
                  }),
              ),
            );
            const executable = yield* installation.acquire("", baseEnv).pipe(
              Effect.mapError(
                (cause) =>
                  new TeamAntigravitySeatError({
                    operation: "startLogin",
                    detail: cause.detail,
                    cause,
                  }),
              ),
            );
            const stagingHome = yield* fileSystem
              .makeTempDirectoryScoped({ prefix: "t3-team-antigravity-staging-" })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail:
                        "Could not create isolated staging directory for Antigravity sign-in.",
                      cause,
                    }),
                ),
              );
            // Mark stagingHome as a team profile before prepareAntigravityProfile so host
            // personal mcp_config.json / GEMINI.md / AGENTS.md / skills.json are never imported.
            yield* fileSystem
              .writeFileString(path.join(stagingHome, ".t3-team-profile.json"), "{}\n")
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Could not mark isolated staging directory as a team profile.",
                      cause,
                    }),
                ),
              );
            const profile = yield* prepareAntigravityProfile({
              profileDirectory: stagingHome,
              baseEnv,
              auth,
              userHome,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.mapError(
                (cause) =>
                  new TeamAntigravitySeatError({
                    operation: "startLogin",
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            const cwd = yield* fileSystem
              .makeTempDirectoryScoped({ prefix: "t3-team-antigravity-login-" })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Could not create temporary workspace for Antigravity sign-in.",
                      cause,
                    }),
                ),
              );
            const spawn = buildAntigravityAcpSpawnInput({
              installation: executable,
              profile,
              cwd,
              baseEnv,
              auth,
            });
            let businessRuntimeLogout: Effect.Effect<void> | null = null;

            if (auth.authMethod === "oauth-personal") {
              const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...env } = spawn.env ?? {};
              const resolvedLogin = yield* resolveSpawnCommand(
                spawn.command,
                [...spawn.args, "--login"],
                { env },
              ).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
              const child = yield* spawner
                .spawn(
                  ChildProcess.make(resolvedLogin.command, resolvedLogin.args, {
                    cwd,
                    env,
                    extendEnv: false,
                    shell: resolvedLogin.shell,
                  }),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new TeamAntigravitySeatError({
                        operation: "startLogin",
                        detail: "Could not start Antigravity sign-in.",
                        cause,
                      }),
                  ),
                );
              const codeDeferred = yield* Deferred.make<string>();
              yield* Stream.fromEffect(Deferred.await(codeDeferred)).pipe(
                Stream.map((response) => `${response}\n`),
                Stream.encodeText,
                Stream.run(child.stdin),
                Effect.ignore,
                Effect.forkScoped,
              );
              const submitCode = (response: string) =>
                Deferred.succeed(codeDeferred, response).pipe(Effect.asVoid);
              const outputFiber = yield* child.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.map((line) => line.trim()),
                Stream.runForEach((line) =>
                  line.startsWith("https://accounts.google.com/")
                    ? parseAntigravityAuthorizationUrl(line, "code").pipe(
                        Effect.flatMap((parsed) =>
                          updateFlow((current) => ({
                            ...current,
                            status: "waiting",
                            authorizationUrl: parsed.authorizationUrl,
                            pendingAuth: parsed,
                            submitCode,
                          })),
                        ),
                        Effect.andThen(
                          Deferred.succeed(authUrlReady, undefined).pipe(Effect.ignore),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.forkScoped,
              );
              yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
              yield* Fiber.join(outputFiber).pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Antigravity returned an invalid Google sign-in link.",
                      cause,
                    }),
                ),
              );
              const exitCode = yield* child.exitCode.pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Antigravity sign-in stopped unexpectedly.",
                      cause,
                    }),
                ),
              );
              if (Number(exitCode) !== 0) {
                return yield* new TeamAntigravitySeatError({
                  operation: "startLogin",
                  detail: "Antigravity could not finish Google sign-in. Start sign-in again.",
                });
              }
            } else {
              const runtime = yield* makeAntigravityAcpRuntime({
                cwd,
                authMethod: auth.authMethod,
                childProcessSpawner: spawner,
                spawn,
                profileMcpNames: [],
                onAuthorizationUrl: (url) =>
                  parseAntigravityAuthorizationUrl(url, "loopback").pipe(
                    Effect.flatMap((parsed) =>
                      updateFlow((current) => ({
                        ...current,
                        status: "waiting",
                        authorizationUrl: parsed.authorizationUrl,
                        pendingAuth: parsed,
                        submitCode: null,
                      })),
                    ),
                    Effect.andThen(Deferred.succeed(authUrlReady, undefined).pipe(Effect.ignore)),
                  ),
              }).pipe(
                Effect.provideService(SecureRandom.SecureRandom, random),
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Could not start Gemini Enterprise sign-in.",
                      cause,
                    }),
                ),
              );
              yield* runtime.initialize().pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Could not initialize Antigravity for Gemini Enterprise sign-in.",
                      cause,
                    }),
                ),
              );
              businessRuntimeLogout = runtime.logout.pipe(
                Effect.timeoutOption("5 seconds"),
                Effect.ignore,
              );
              const started = yield* runtime.start().pipe(
                Effect.mapError(
                  (cause) =>
                    new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail: "Gemini Enterprise sign-in failed. Start sign-in again.",
                      cause,
                    }),
                ),
              );
              yield* removeAntigravitySessionFiles({
                profileDirectory: stagingHome,
                sessionId: started.sessionId,
                cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.ignore,
              );
            }

            const inspected = yield* Effect.promise(() => inspectAntigravityTokenFile(stagingHome));
            if (!inspected.connected) {
              if (businessRuntimeLogout !== null) {
                yield* businessRuntimeLogout;
              }
              return yield* new TeamAntigravitySeatError({
                operation: "startLogin",
                detail:
                  auth.authMethod === "oauth-business"
                    ? "Gemini Enterprise sign-in could not store credentials inside the isolated profile (this host's OS keyring intercepted token storage). Use a headless Team Server without an unlocked OS keyring, or switch to OAuth personal sign-in."
                    : "Google sign-in finished, but no Antigravity credentials were stored in the isolated profile.",
              });
            }
            yield* getScopeLock(input.scopeKey).withPermits(1)(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const currentPurgeEpoch = yield* readTeamPurgeEpoch(input.teamId);
                  const stillAuthorized =
                    currentPurgeEpoch === startedPurgeEpoch &&
                    (input.validateStillAuthorized === undefined ||
                      (yield* input
                        .validateStillAuthorized()
                        .pipe(Effect.orElseSucceed(() => false))));
                  if (!stillAuthorized) {
                    return yield* new TeamAntigravitySeatError({
                      operation: "startLogin",
                      detail:
                        "Antigravity seat sign-in was cancelled because team seat settings or membership changed.",
                    });
                  }
                  yield* removeIsolatedDir(input.geminiHome);
                  yield* ensureIsolatedDir(NodePath.dirname(input.geminiHome));
                  yield* fileSystem.copy(stagingHome, input.geminiHome).pipe(
                    Effect.tapError(() => removeIsolatedDir(input.geminiHome).pipe(Effect.ignore)),
                    Effect.mapError(
                      (cause) =>
                        new TeamAntigravitySeatError({
                          operation: "promoteStagedProfile",
                          detail: "Could not save isolated Antigravity credentials.",
                          cause,
                        }),
                    ),
                  );
                  if (hostPlatform !== "win32") {
                    yield* Effect.promise(() =>
                      NodeFSP.chmod(input.geminiHome, 0o700).catch(() => undefined),
                    );
                  }
                  yield* materializeAtDir({
                    teamId: input.teamId,
                    profileDir: input.geminiHome,
                    skills: input.skills,
                    preprompts: input.preprompts,
                    assetsRevision: input.assetsRevision,
                  }).pipe(
                    Effect.tapError(() => removeIsolatedDir(input.geminiHome).pipe(Effect.ignore)),
                  );
                  yield* input
                    .onAuthenticated(inspected.accountEmail)
                    .pipe(
                      Effect.tapError(() =>
                        removeIsolatedDir(input.geminiHome).pipe(Effect.ignore),
                      ),
                    );
                  yield* bumpGeneration(input.scopeKey);
                  yield* publishInvalidation({
                    teamId: input.teamId,
                    memberId:
                      input.invalidationMemberId !== undefined
                        ? input.invalidationMemberId
                        : input.memberId,
                  });
                  if (input.onStatusChanged !== undefined) {
                    yield* input.onStatusChanged().pipe(Effect.ignore);
                  }
                  yield* updateFlow((current) => ({
                    ...current,
                    status: "completed",
                    authorizationUrl: null,
                    pendingAuth: null,
                    submitCode: null,
                    error: null,
                    scope: null,
                    fiber: null,
                  }));
                }),
              ),
            );
          }).pipe(
            Effect.provideService(Scope.Scope, flowScope),
            Effect.timeoutOrElse({
              duration: LOGIN_FLOW_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new TeamAntigravitySeatError({
                    operation: "startLogin",
                    detail: "Google sign-in expired. Start sign-in again.",
                  }),
                ),
            }),
            Effect.exit,
            Effect.flatMap((exit) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(authUrlReady, undefined).pipe(Effect.ignore);
                if (Exit.isFailure(exit)) {
                  const failureOpt = Cause.findErrorOption(exit.cause);
                  const message =
                    Option.isSome(failureOpt) && isTeamAntigravitySeatError(failureOpt.value)
                      ? failureOpt.value.detail
                      : "Antigravity sign-in failed. Start sign-in again.";
                  yield* updateFlow((current) =>
                    current.status === "cancelled"
                      ? current
                      : {
                          ...current,
                          status: "failed",
                          authorizationUrl: null,
                          pendingAuth: null,
                          submitCode: null,
                          error: message,
                          scope: null,
                          fiber: null,
                        },
                  );
                }
                yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
              }),
            ),
          );

          const fiber = yield* Effect.forkDetach(runFlow);
          yield* updateFlow((current) => ({ ...current, fiber }));

          // Wait briefly for the Google sign-in URL so the first response usually includes it.
          yield* Deferred.await(authUrlReady).pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.ignore,
          );

          const currentFlow = (yield* Ref.get(flowsRef)).get(input.scopeKey);
          const currentAuth = yield* input.readAuth();
          return formatFlowResult(currentFlow, currentAuth);
        }),
      );
    },
  );

  const submitLoginForScope = Effect.fn("TeamAntigravitySeatService.submitLoginForScope")(
    function* (input: {
      readonly scopeKey: string;
      readonly teamId: TeamId;
      readonly flowId: string;
      readonly response: string;
      readonly readAuth: () => Effect.Effect<
        TeamMemberAntigravityAuthStatus | null,
        TeamAntigravitySeatError
      >;
    }) {
      const flow = (yield* Ref.get(flowsRef)).get(input.scopeKey);
      if (!flow || flow.flowId !== input.flowId || flow.status !== "waiting" || !flow.pendingAuth) {
        return yield* new TeamAntigravitySeatError({
          operation: "submitLogin",
          detail:
            "This Antigravity sign-in is no longer waiting for a response. Start sign-in again.",
        });
      }
      if (flow.responseKind === "code") {
        if (!flow.submitCode) {
          return yield* new TeamAntigravitySeatError({
            operation: "submitLogin",
            detail: "Sign-in is not ready for a code yet. Start sign-in again.",
          });
        }
        const validated = antigravityLoginResponse(flow.pendingAuth, input.response);
        if (validated === undefined) {
          return yield* new TeamAntigravitySeatError({
            operation: "submitLogin",
            detail: "Paste the code from the Antigravity page, or that page's full URL.",
          });
        }
        yield* Ref.update(flowsRef, (current) => {
          const existing = current.get(input.scopeKey);
          if (!existing || existing.flowId !== flow.flowId) return current;
          return new Map(current).set(input.scopeKey, {
            ...existing,
            status: "verifying",
            authorizationUrl: null,
          });
        });
        yield* flow.submitCode(validated);
      } else {
        const instanceId = makeTeamAntigravitySeatInstanceId(input.teamId);
        const callback = yield* validateAntigravityCallbackUrl(
          instanceId,
          flow.pendingAuth,
          input.response,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new TeamAntigravitySeatError({
                operation: "submitLogin",
                detail: cause.detail,
                cause,
              }),
          ),
        );
        const previousUrl = flow.authorizationUrl;
        yield* Ref.update(flowsRef, (current) => {
          const existing = current.get(input.scopeKey);
          if (!existing || existing.flowId !== flow.flowId) return current;
          return new Map(current).set(input.scopeKey, {
            ...existing,
            status: "verifying",
            authorizationUrl: null,
          });
        });
        const forwarded = yield* forwardAntigravityCallback(instanceId, callback).pipe(
          Effect.result,
        );
        if (forwarded._tag === "Failure") {
          yield* Ref.update(flowsRef, (current) => {
            const existing = current.get(input.scopeKey);
            if (!existing || existing.flowId !== flow.flowId) return current;
            return new Map(current).set(input.scopeKey, {
              ...existing,
              status: "waiting",
              authorizationUrl: previousUrl,
            });
          });
          return yield* new TeamAntigravitySeatError({
            operation: "submitLogin",
            detail: forwarded.failure.detail,
            cause: forwarded.failure,
          });
        }
      }
      const updated = (yield* Ref.get(flowsRef)).get(input.scopeKey);
      const auth = yield* input.readAuth();
      return formatFlowResult(updated, auth);
    },
  );

  return {
    resolveMemberAntigravityHome: (teamId: TeamId, memberId: TeamMemberId) =>
      resolveTeamMemberAntigravityHomePath({ stateDir: config.stateDir, teamId, memberId }),
    resolveSharedAntigravityHome: (teamId: TeamId) =>
      resolveTeamSharedAntigravityHomePath({ stateDir: config.stateDir, teamId }),
    resolveLocalBindingAntigravityHome: (teamId: TeamId) =>
      resolveTeamMemberAntigravityHomePath({
        stateDir: config.stateDir,
        teamId,
        memberId: LOCAL_BINDING_MEMBER_ID,
      }),

    getMemberAuthStatus,
    getSharedAuthStatus,
    getLocalBindingAuthStatus,
    isLocalBindingAntigravityConnected: Effect.fn(
      "TeamAntigravitySeatService.isLocalBindingAntigravityConnected",
    )(function* (teamId) {
      const auth = yield* getLocalBindingAuthStatus({ teamId });
      return auth?.connected === true;
    }),

    getMemberAuthGeneration: (teamId: TeamId, memberId: TeamMemberId) =>
      getGeneration(teamId, memberScopeKey(teamId, memberId)),
    getSharedAuthGeneration: (teamId: TeamId) => getGeneration(teamId, sharedScopeKey(teamId)),
    getLocalBindingAuthGeneration: (teamId: TeamId) => getGeneration(teamId, localScopeKey(teamId)),

    streamInvalidations: Stream.fromPubSub(invalidationsPubSub),
    invalidateTeamSessions: Effect.fn("TeamAntigravitySeatService.invalidateTeamSessions")(
      function* (teamId: TeamId) {
        yield* bumpTeamGeneration(teamId);
        yield* publishInvalidation({ teamId, memberId: "*" });
      },
    ),
    listConnectedMemberIds: Effect.fn("TeamAntigravitySeatService.listConnectedMemberIds")(
      function* (teamId: TeamId) {
        const rows = yield* runSql(
          "listConnectedMemberIds",
          sql<{ readonly member_id: string }>`
            SELECT member_id FROM team_member_antigravity_auth WHERE team_id = ${teamId}
          `,
        );
        return rows.map((row) => TeamMemberId.make(row.member_id));
      },
    ),

    startMemberLogin: Effect.fn("TeamAntigravitySeatService.startMemberLogin")(function* (
      input: Parameters<TeamAntigravitySeatService["Service"]["startMemberLogin"]>[0],
    ) {
      const geminiHome = resolveTeamMemberAntigravityHomePath({
        stateDir: config.stateDir,
        teamId: input.teamId,
        memberId: input.memberId,
      });
      return yield* startLoginForScope({
        scopeKey: memberScopeKey(input.teamId, input.memberId),
        teamId: input.teamId,
        memberId: input.memberId,
        geminiHome,
        authConfig: input.authConfig,
        skills: input.skills,
        preprompts: input.preprompts,
        assetsRevision: input.assetsRevision,
        ...(input.validateStillAuthorized !== undefined
          ? { validateStillAuthorized: input.validateStillAuthorized }
          : {}),
        onAuthenticated: Effect.fn("TeamAntigravitySeatService.onMemberAuthenticated")(function* (
          email: string | null,
        ) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* runSql(
            "upsertMemberAuth",
            sql`
              INSERT INTO team_member_antigravity_auth (member_id, team_id, account_email, connected_at, updated_at)
              VALUES (${input.memberId}, ${input.teamId}, ${email}, ${nowIso}, ${nowIso})
              ON CONFLICT(member_id) DO UPDATE SET
                team_id = excluded.team_id,
                account_email = excluded.account_email,
                connected_at = excluded.connected_at,
                updated_at = excluded.updated_at
            `,
          );
        }),
        ...(input.onStatusChanged !== undefined
          ? {
              onStatusChanged: Effect.fn("TeamAntigravitySeatService.notifyMemberStatusChanged")(
                function* () {
                  const auth = yield* getMemberAuthStatus({
                    teamId: input.teamId,
                    memberId: input.memberId,
                  });
                  yield* input.onStatusChanged!(auth);
                },
                Effect.ignore,
              ),
            }
          : {}),
        readAuth: () => getMemberAuthStatus({ teamId: input.teamId, memberId: input.memberId }),
      });
    }),

    submitMemberLogin: Effect.fn("TeamAntigravitySeatService.submitMemberLogin")(function* (input) {
      return yield* submitLoginForScope({
        scopeKey: memberScopeKey(input.teamId, input.memberId),
        teamId: input.teamId,
        flowId: input.flowId,
        response: input.response,
        readAuth: () => getMemberAuthStatus({ teamId: input.teamId, memberId: input.memberId }),
      });
    }),

    getMemberLoginStatus: Effect.fn("TeamAntigravitySeatService.getMemberLoginStatus")(
      function* (input) {
        const flow = (yield* Ref.get(flowsRef)).get(memberScopeKey(input.teamId, input.memberId));
        const auth = yield* getMemberAuthStatus({
          teamId: input.teamId,
          memberId: input.memberId,
        });
        return formatFlowResult(flow, auth);
      },
    ),

    cancelMemberLogin: Effect.fn("TeamAntigravitySeatService.cancelMemberLogin")(function* (input) {
      const key = memberScopeKey(input.teamId, input.memberId);
      return yield* getScopeLock(key).withPermits(1)(stopActiveFlow(key, true));
    }),

    disconnectMember: Effect.fn("TeamAntigravitySeatService.disconnectMember")(function* (input) {
      const key = memberScopeKey(input.teamId, input.memberId);
      const lock = getScopeLock(key);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* stopActiveFlow(key, false);
          const geminiHome = resolveTeamMemberAntigravityHomePath({
            stateDir: config.stateDir,
            teamId: input.teamId,
            memberId: input.memberId,
          });
          yield* removeIsolatedDir(geminiHome);
          yield* runSql(
            "deleteMemberAuth",
            sql`DELETE FROM team_member_antigravity_auth WHERE member_id = ${input.memberId} AND team_id = ${input.teamId}`,
          );
          yield* bumpGeneration(key);
          yield* publishInvalidation({ teamId: input.teamId, memberId: input.memberId });
          return true;
        }),
      );
    }),

    startSharedLogin: Effect.fn("TeamAntigravitySeatService.startSharedLogin")(function* (
      input: Parameters<TeamAntigravitySeatService["Service"]["startSharedLogin"]>[0],
    ) {
      const geminiHome = resolveTeamSharedAntigravityHomePath({
        stateDir: config.stateDir,
        teamId: input.teamId,
      });
      return yield* startLoginForScope({
        scopeKey: sharedScopeKey(input.teamId),
        teamId: input.teamId,
        memberId: null,
        geminiHome,
        authConfig: input.authConfig,
        skills: input.skills,
        preprompts: input.preprompts,
        assetsRevision: input.assetsRevision,
        ...(input.validateStillAuthorized !== undefined
          ? { validateStillAuthorized: input.validateStillAuthorized }
          : {}),
        onAuthenticated: Effect.fn("TeamAntigravitySeatService.onSharedAuthenticated")(function* (
          email: string | null,
        ) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* runSql(
            "upsertSharedAuth",
            sql`
              INSERT INTO team_shared_antigravity_auth (team_id, account_email, updated_by_member_id, connected_at, updated_at)
              VALUES (${input.teamId}, ${email}, ${input.updatedByMemberId}, ${nowIso}, ${nowIso})
              ON CONFLICT(team_id) DO UPDATE SET
                account_email = excluded.account_email,
                updated_by_member_id = excluded.updated_by_member_id,
                connected_at = excluded.connected_at,
                updated_at = excluded.updated_at
            `,
          );
        }),
        ...(input.onStatusChanged !== undefined
          ? {
              onStatusChanged: Effect.fn("TeamAntigravitySeatService.notifySharedStatusChanged")(
                function* () {
                  const auth = yield* getSharedAuthStatus({ teamId: input.teamId });
                  yield* input.onStatusChanged!(auth);
                },
                Effect.ignore,
              ),
            }
          : {}),
        readAuth: () =>
          getSharedAuthStatus({ teamId: input.teamId }).pipe(
            Effect.map((shared) =>
              shared
                ? {
                    connected: shared.connected,
                    accountEmail: shared.accountEmail,
                    connectedAt: shared.connectedAt,
                    updatedAt: shared.updatedAt,
                  }
                : null,
            ),
          ),
      });
    }),

    submitSharedLogin: Effect.fn("TeamAntigravitySeatService.submitSharedLogin")(function* (input) {
      return yield* submitLoginForScope({
        scopeKey: sharedScopeKey(input.teamId),
        teamId: input.teamId,
        flowId: input.flowId,
        response: input.response,
        readAuth: () =>
          getSharedAuthStatus({ teamId: input.teamId }).pipe(
            Effect.map((shared) =>
              shared
                ? {
                    connected: shared.connected,
                    accountEmail: shared.accountEmail,
                    connectedAt: shared.connectedAt,
                    updatedAt: shared.updatedAt,
                  }
                : null,
            ),
          ),
      });
    }),

    getSharedLoginStatus: Effect.fn("TeamAntigravitySeatService.getSharedLoginStatus")(
      function* (input) {
        const flow = (yield* Ref.get(flowsRef)).get(sharedScopeKey(input.teamId));
        const shared = yield* getSharedAuthStatus({ teamId: input.teamId });
        return formatFlowResult(
          flow,
          shared
            ? {
                connected: shared.connected,
                accountEmail: shared.accountEmail,
                connectedAt: shared.connectedAt,
                updatedAt: shared.updatedAt,
              }
            : null,
        );
      },
    ),

    cancelSharedLogin: Effect.fn("TeamAntigravitySeatService.cancelSharedLogin")(function* (input) {
      const key = sharedScopeKey(input.teamId);
      return yield* getScopeLock(key).withPermits(1)(stopActiveFlow(key, true));
    }),

    disconnectShared: Effect.fn("TeamAntigravitySeatService.disconnectShared")(function* (input) {
      const key = sharedScopeKey(input.teamId);
      const lock = getScopeLock(key);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* stopActiveFlow(key, false);
          const geminiHome = resolveTeamSharedAntigravityHomePath({
            stateDir: config.stateDir,
            teamId: input.teamId,
          });
          yield* removeIsolatedDir(geminiHome);
          yield* runSql(
            "deleteSharedAuth",
            sql`DELETE FROM team_shared_antigravity_auth WHERE team_id = ${input.teamId}`,
          );
          yield* bumpGeneration(key);
          yield* publishInvalidation({ teamId: input.teamId, memberId: null });
          return true;
        }),
      );
    }),

    disconnectAllMembersForTeam: Effect.fn(
      "TeamAntigravitySeatService.disconnectAllMembersForTeam",
    )(function* (input) {
      yield* bumpTeamPurgeEpoch(input.teamId);
      const flows = yield* Ref.get(flowsRef);
      const prefix = `member:${input.teamId}:`;
      for (const key of flows.keys()) {
        if (key.startsWith(prefix)) {
          yield* getScopeLock(key).withPermits(1)(stopActiveFlow(key, false));
        }
      }
      const rows = yield* runSql(
        "listMemberAuthRowsForTeam",
        sql<{ readonly member_id: string }>`
          SELECT member_id FROM team_member_antigravity_auth WHERE team_id = ${input.teamId}
        `,
      );
      const diskMemberIds = yield* scanDiskMemberIdsForTeam(input.teamId);
      const allMemberIds = new Set<TeamMemberId>([
        ...rows.map((row) => TeamMemberId.make(row.member_id)),
        ...(input.memberIds ?? []),
        ...diskMemberIds,
      ]);
      const failedMemberIds: Array<TeamMemberId> = [];
      for (const memberId of allMemberIds) {
        const geminiHome = resolveTeamMemberAntigravityHomePath({
          stateDir: config.stateDir,
          teamId: input.teamId,
          memberId,
        });
        const removed = yield* removeIsolatedDir(geminiHome).pipe(Effect.result);
        if (removed._tag === "Failure") {
          failedMemberIds.push(memberId);
          continue;
        }
        yield* runSql(
          "deleteMemberAuth",
          sql`DELETE FROM team_member_antigravity_auth WHERE member_id = ${memberId} AND team_id = ${input.teamId}`,
        );
        yield* bumpGeneration(memberScopeKey(input.teamId, memberId));
      }
      if (failedMemberIds.length === 0) {
        yield* runSql(
          "deleteAllMemberAuthForTeam",
          sql`DELETE FROM team_member_antigravity_auth WHERE team_id = ${input.teamId}`,
        );
      }
      yield* bumpTeamGeneration(input.teamId);
      yield* publishInvalidation({ teamId: input.teamId, memberId: "*" });
      if (failedMemberIds.length > 0) {
        return yield* new TeamAntigravitySeatError({
          operation: "disconnectAllMembersForTeam",
          detail: `Could not remove isolated Antigravity credentials for ${failedMemberIds.length} member(s).`,
        });
      }
    }),

    disconnectAllForTeam: Effect.fn("TeamAntigravitySeatService.disconnectAllForTeam")(
      function* (input) {
        yield* bumpTeamPurgeEpoch(input.teamId);
        const flows = yield* Ref.get(flowsRef);
        const memberPrefix = `member:${input.teamId}:`;
        const sharedKey = sharedScopeKey(input.teamId);
        for (const key of flows.keys()) {
          if (key.startsWith(memberPrefix) || key === sharedKey) {
            yield* getScopeLock(key).withPermits(1)(stopActiveFlow(key, false));
          }
        }
        const rows = yield* runSql(
          "listMemberAuthRowsForTeam",
          sql<{ readonly member_id: string }>`
            SELECT member_id FROM team_member_antigravity_auth WHERE team_id = ${input.teamId}
          `,
        );
        const diskMemberIds = yield* scanDiskMemberIdsForTeam(input.teamId);
        const allMemberIds = new Set<TeamMemberId>([
          ...rows.map((row) => TeamMemberId.make(row.member_id)),
          ...(input.memberIds ?? []),
          ...diskMemberIds,
        ]);
        const failedMemberIds: Array<TeamMemberId> = [];
        for (const memberId of allMemberIds) {
          const geminiHome = resolveTeamMemberAntigravityHomePath({
            stateDir: config.stateDir,
            teamId: input.teamId,
            memberId,
          });
          const removed = yield* removeIsolatedDir(geminiHome).pipe(Effect.result);
          if (removed._tag === "Failure") {
            failedMemberIds.push(memberId);
            continue;
          }
          yield* runSql(
            "deleteMemberAuth",
            sql`DELETE FROM team_member_antigravity_auth WHERE member_id = ${memberId} AND team_id = ${input.teamId}`,
          );
          yield* bumpGeneration(memberScopeKey(input.teamId, memberId));
        }
        const sharedHome = resolveTeamSharedAntigravityHomePath({
          stateDir: config.stateDir,
          teamId: input.teamId,
        });
        const sharedRemoved = yield* removeIsolatedDir(sharedHome).pipe(Effect.result);
        if (sharedRemoved._tag === "Success") {
          yield* bumpGeneration(sharedKey);
          yield* runSql(
            "deleteSharedAuth",
            sql`DELETE FROM team_shared_antigravity_auth WHERE team_id = ${input.teamId}`,
          );
        }
        if (failedMemberIds.length === 0) {
          yield* runSql(
            "deleteAllMemberAuthForTeam",
            sql`DELETE FROM team_member_antigravity_auth WHERE team_id = ${input.teamId}`,
          );
        }
        yield* bumpTeamGeneration(input.teamId);
        yield* publishInvalidation({ teamId: input.teamId, memberId: "*" });
        if (failedMemberIds.length > 0 || sharedRemoved._tag === "Failure") {
          return yield* new TeamAntigravitySeatError({
            operation: "disconnectAllForTeam",
            detail:
              "Could not remove all isolated Antigravity credential directories for this team.",
          });
        }
      },
    ),

    startLocalBindingLogin: Effect.fn("TeamAntigravitySeatService.startLocalBindingLogin")(
      function* (input) {
        const initialBindingOpt = yield* assetsRepo
          .getLocalBinding(input.teamId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const expectedMemberId = Option.isSome(initialBindingOpt)
          ? initialBindingOpt.value.memberId
          : null;
        const geminiHome = resolveTeamMemberAntigravityHomePath({
          stateDir: config.stateDir,
          teamId: input.teamId,
          memberId: LOCAL_BINDING_MEMBER_ID,
        });
        return yield* startLoginForScope({
          scopeKey: localScopeKey(input.teamId),
          teamId: input.teamId,
          memberId: LOCAL_BINDING_MEMBER_ID,
          invalidationMemberId: "*",
          geminiHome,
          authConfig: input.authConfig,
          skills: input.skills,
          preprompts: input.preprompts,
          assetsRevision: input.assetsRevision,
          validateStillAuthorized: () =>
            assetsRepo.getLocalBinding(input.teamId).pipe(
              Effect.map((bindingOpt) => {
                if (Option.isNone(bindingOpt)) return false;
                const binding = bindingOpt.value;
                return (
                  binding.teamType === "professional" &&
                  binding.antigravitySeatMode === "per_member" &&
                  binding.memberId === expectedMemberId &&
                  binding.antigravityAuthMethod === input.authConfig.authMethod &&
                  binding.antigravityGcpProject === input.authConfig.gcpProject &&
                  binding.antigravityGcpLocation === input.authConfig.gcpLocation
                );
              }),
              Effect.orElseSucceed(() => false),
            ),
          onAuthenticated: Effect.fn("TeamAntigravitySeatService.onLocalAuthenticated")(function* (
            email: string | null,
          ) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            yield* runSql(
              "upsertLocalAuth",
              sql`
                INSERT INTO team_local_antigravity_auth (team_id, account_email, connected_at, updated_at)
                VALUES (${input.teamId}, ${email}, ${nowIso}, ${nowIso})
                ON CONFLICT(team_id) DO UPDATE SET
                  account_email = excluded.account_email,
                  connected_at = excluded.connected_at,
                  updated_at = excluded.updated_at
              `,
            );
          }),
          readAuth: () => getLocalBindingAuthStatus({ teamId: input.teamId }),
        });
      },
    ),

    submitLocalBindingLogin: Effect.fn("TeamAntigravitySeatService.submitLocalBindingLogin")(
      function* (input) {
        return yield* submitLoginForScope({
          scopeKey: localScopeKey(input.teamId),
          teamId: input.teamId,
          flowId: input.flowId,
          response: input.response,
          readAuth: () => getLocalBindingAuthStatus({ teamId: input.teamId }),
        });
      },
    ),

    getLocalBindingLoginStatus: Effect.fn("TeamAntigravitySeatService.getLocalBindingLoginStatus")(
      function* (input) {
        const flow = (yield* Ref.get(flowsRef)).get(localScopeKey(input.teamId));
        const auth = yield* getLocalBindingAuthStatus({ teamId: input.teamId });
        return formatFlowResult(flow, auth);
      },
    ),

    cancelLocalBindingLogin: Effect.fn("TeamAntigravitySeatService.cancelLocalBindingLogin")(
      function* (input) {
        const key = localScopeKey(input.teamId);
        return yield* getScopeLock(key).withPermits(1)(stopActiveFlow(key, true));
      },
    ),

    disconnectLocalBinding: Effect.fn("TeamAntigravitySeatService.disconnectLocalBinding")(
      function* (input) {
        const key = localScopeKey(input.teamId);
        const lock = getScopeLock(key);
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            yield* bumpTeamPurgeEpoch(input.teamId);
            yield* stopActiveFlow(key, false);
            const geminiHome = resolveTeamMemberAntigravityHomePath({
              stateDir: config.stateDir,
              teamId: input.teamId,
              memberId: LOCAL_BINDING_MEMBER_ID,
            });
            yield* removeIsolatedDir(geminiHome);
            yield* runSql(
              "deleteLocalAuth",
              sql`DELETE FROM team_local_antigravity_auth WHERE team_id = ${input.teamId}`,
            );
            yield* bumpGeneration(key);
            yield* bumpTeamGeneration(input.teamId);
            yield* publishInvalidation({ teamId: input.teamId, memberId: "*" });
            return true;
          }),
        );
      },
    ),

    rematerializeMemberProfile: Effect.fn("TeamAntigravitySeatService.rematerializeMemberProfile")(
      function* (input) {
        const geminiHome = resolveTeamMemberAntigravityHomePath({
          stateDir: config.stateDir,
          teamId: input.teamId,
          memberId: input.memberId,
        });
        return yield* materializeAtDir({
          teamId: input.teamId,
          profileDir: geminiHome,
          skills: input.skills,
          preprompts: input.preprompts,
          assetsRevision: input.assetsRevision,
        });
      },
    ),

    rematerializeSharedProfile: Effect.fn("TeamAntigravitySeatService.rematerializeSharedProfile")(
      function* (input) {
        const geminiHome = resolveTeamSharedAntigravityHomePath({
          stateDir: config.stateDir,
          teamId: input.teamId,
        });
        return yield* materializeAtDir({
          teamId: input.teamId,
          profileDir: geminiHome,
          skills: input.skills,
          preprompts: input.preprompts,
          assetsRevision: input.assetsRevision,
        });
      },
    ),

    rematerializeLocalBindingForTeam: Effect.fn(
      "TeamAntigravitySeatService.rematerializeLocalBindingForTeam",
    )(function* (teamId) {
      const bindingOpt = yield* assetsRepo
        .getLocalBinding(teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(bindingOpt)) return null;
      const binding = bindingOpt.value;
      if (binding.teamType === "personal" || binding.antigravitySeatMode !== "per_member") {
        return null;
      }
      const connected = yield* getLocalBindingAuthStatus({ teamId }).pipe(
        Effect.map((auth) => auth?.connected === true),
        Effect.orElseSucceed(() => false),
      );
      if (!connected) return null;
      const geminiHome = resolveTeamMemberAntigravityHomePath({
        stateDir: config.stateDir,
        teamId,
        memberId: LOCAL_BINDING_MEMBER_ID,
      });
      return yield* materializeAtDir({
        teamId,
        profileDir: geminiHome,
        skills: binding.skills,
        preprompts: binding.preprompts,
        assetsRevision: binding.assetsRevision,
      });
    }),
  };
});

export const TeamAntigravitySeatServiceLive = Layer.effect(TeamAntigravitySeatService, make);
