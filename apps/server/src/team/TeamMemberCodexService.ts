// oxlint-disable effecttsgo/node-builtin-import -- Uses lstat/chmod/rm for strictly contained per-member CODEX_HOME isolation.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  ProviderDriverKind,
  TeamMemberId,
  makeTeamMemberCodexInstanceId,
  type TeamAutomationCodexAuthStatus,
  type TeamId,
  type TeamMemberCodexAuthStatus,
  type TeamMemberCodexLoginFlowState,
  type TeamMemberCodexLoginMode,
  type TeamMemberCodexLoginStatusResult,
  type TeamPreprompt,
  type TeamSkill,
} from "@t3tools/contracts";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";

import * as ServerConfig from "../config.ts";
import { codexOrganizationPlan, withCodexAppServerClient } from "../provider/CodexProvider.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import { materializeTeamProfileAssetsAtDir } from "./TeamProfileMaterializer.ts";
import { runTeamMigrations } from "./migrations.ts";

const TEAM_MEMBER_PROFILES_DIRNAME = "team-member-profiles";
const TEAM_AUTOMATION_PROFILES_DIRNAME = "team-automation-profiles";
const CODEX_DIRNAME = "codex";
const LOCAL_BINDING_MEMBER_ID = TeamMemberId.make("local");
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const SIGN_IN_URL_PATTERN = /^https?:\/\//i;
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
  "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings, or contact your workspace admin.";
const LOGIN_FLOW_TIMEOUT = "10 minutes";
const ORGANIZATION_PLAN_REQUIRED_DETAIL =
  "Only organization ChatGPT plans (Enterprise, Business, Team, or Edu) are supported. Personal consumer plans are not permitted.";

export interface TeamMemberCodexInvalidationEvent {
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId | null | "*";
}

const isCodexSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const isCodexRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

type LoginCompleted = CodexSchema.V2AccountLoginCompletedNotification;

export class TeamMemberCodexError extends Schema.TaggedError<TeamMemberCodexError>()(
  "TeamMemberCodexError",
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

interface MemberCodexAuthRow {
  readonly member_id: string;
  readonly team_id: string;
  readonly account_label: string | null;
  readonly plan_type: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface AutomationCodexAuthRow {
  readonly team_id: string;
  readonly account_label: string | null;
  readonly plan_type: string | null;
  readonly updated_by_member_id: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface LocalCodexAuthRow {
  readonly team_id: string;
  readonly account_label: string | null;
  readonly plan_type: string | null;
  readonly connected_at: string;
  readonly updated_at: string;
}

interface InspectedCodexAuthFile {
  readonly connected: boolean;
  readonly accountLabel: string | null;
  readonly planType: string | null;
}

interface ActiveLoginFlow {
  readonly flowId: string;
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId | null;
  readonly mode: TeamMemberCodexLoginMode;
  readonly status: TeamMemberCodexLoginFlowState;
  readonly verificationUrl: string | null;
  readonly userCode: string | null;
  readonly error: string | null;
  readonly scope: Scope.Closeable | null;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

function assertSafePathSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!SAFE_SEGMENT_PATTERN.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`Invalid ${label} for isolated member Codex profile.`);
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
    throw new Error("Refusing path outside isolated team-member-profiles directory.");
  }
  return resolvedCandidate;
}

function resolveTeamMemberCodexHomePath(input: {
  readonly stateDir: string;
  readonly teamId: TeamId;
  readonly memberId: TeamMemberId;
}): string {
  const profilesRoot = NodePath.resolve(input.stateDir, TEAM_MEMBER_PROFILES_DIRNAME);
  const safeTeam = assertSafePathSegment("teamId", input.teamId);
  const safeMember = assertSafePathSegment("memberId", input.memberId);
  return assertContainedPath(
    profilesRoot,
    NodePath.join(profilesRoot, safeTeam, safeMember, CODEX_DIRNAME),
  );
}

function resolveTeamAutomationCodexHomePath(input: {
  readonly stateDir: string;
  readonly teamId: TeamId;
}): string {
  const profilesRoot = NodePath.resolve(input.stateDir, TEAM_AUTOMATION_PROFILES_DIRNAME);
  const safeTeam = assertSafePathSegment("teamId", input.teamId);
  return assertContainedPath(profilesRoot, NodePath.join(profilesRoot, safeTeam, CODEX_DIRNAME));
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractChatGptAccountFromAuthJson(parsed: unknown): InspectedCodexAuthFile {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { connected: false, accountLabel: null, planType: null };
  }
  const record = parsed as Record<string, unknown>;
  const authMode =
    typeof record.auth_mode === "string" ? record.auth_mode.trim().toLowerCase() : "";
  // Strictly require ChatGPT OAuth auth — never accept API-key auth_mode here.
  if (authMode.length > 0 && authMode !== "chatgpt" && authMode !== "chatgpt_auth_tokens") {
    return { connected: false, accountLabel: null, planType: null };
  }
  const tokens =
    typeof record.tokens === "object" && record.tokens !== null && !Array.isArray(record.tokens)
      ? (record.tokens as Record<string, unknown>)
      : null;
  if (tokens === null) {
    return { connected: false, accountLabel: null, planType: null };
  }
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  const idToken = typeof tokens.id_token === "string" ? tokens.id_token.trim() : "";
  if (accessToken.length === 0 && idToken.length === 0) {
    return { connected: false, accountLabel: null, planType: null };
  }
  const claims = idToken.length > 0 ? decodeJwtPayload(idToken) : null;
  const authClaims =
    claims &&
    typeof claims["https://api.openai.com/auth"] === "object" &&
    claims["https://api.openai.com/auth"] !== null &&
    !Array.isArray(claims["https://api.openai.com/auth"])
      ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
      : null;
  const email =
    typeof claims?.email === "string" && claims.email.trim().length > 0
      ? claims.email.trim()
      : null;
  const planType =
    typeof authClaims?.chatgpt_plan_type === "string" &&
    authClaims.chatgpt_plan_type.trim().length > 0
      ? authClaims.chatgpt_plan_type.trim()
      : null;
  if (codexOrganizationPlan(planType) === undefined) {
    return { connected: false, accountLabel: null, planType: null };
  }
  return {
    connected: true,
    accountLabel: email,
    planType,
  };
}

async function inspectMemberCodexAuthFile(codexHome: string): Promise<InspectedCodexAuthFile> {
  const authPath = NodePath.join(codexHome, "auth.json");
  const stat = await NodeFSP.lstat(authPath).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { connected: false, accountLabel: null, planType: null };
  }
  const raw = await NodeFSP.readFile(authPath, "utf8").catch(() => undefined);
  if (!raw) {
    return { connected: false, accountLabel: null, planType: null };
  }
  try {
    return extractChatGptAccountFromAuthJson(JSON.parse(raw));
  } catch {
    return { connected: false, accountLabel: null, planType: null };
  }
}

function buildIsolatedCodexLoginEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  codexHome: string,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    CODEX_HOME: codexHome,
    OPENAI_API_KEY: "",
    OPENAI_BASE_URL: "",
  };
}

export class TeamMemberCodexService extends Context.Service<
  TeamMemberCodexService,
  {
    readonly resolveMemberCodexHome: (teamId: TeamId, memberId: TeamMemberId) => string;
    readonly resolveAutomationCodexHome: (teamId: TeamId) => string;
    readonly resolveLocalBindingCodexHome: (teamId: TeamId) => string;
    readonly getMemberCodexStatus: (
      teamId: TeamId,
      memberId: TeamMemberId,
    ) => Effect.Effect<TeamMemberCodexAuthStatus | null>;
    readonly getAutomationCodexStatus: (
      teamId: TeamId,
    ) => Effect.Effect<TeamAutomationCodexAuthStatus | null>;
    readonly getLocalBindingCodexStatus: (
      teamId: TeamId,
    ) => Effect.Effect<TeamMemberCodexAuthStatus | null>;
    readonly isMemberCodexConnected: (
      teamId: TeamId,
      memberId: TeamMemberId,
    ) => Effect.Effect<boolean>;
    readonly isAutomationCodexConnected: (teamId: TeamId) => Effect.Effect<boolean>;
    readonly isLocalBindingCodexConnected: (teamId: TeamId) => Effect.Effect<boolean>;
    readonly startMemberLogin: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
      readonly mode: TeamMemberCodexLoginMode;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (status: TeamMemberCodexAuthStatus | null) => Effect.Effect<void>;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult, TeamMemberCodexError>;
    readonly startAutomationLogin: (input: {
      readonly teamId: TeamId;
      readonly actorMemberId: TeamMemberId;
      readonly mode: TeamMemberCodexLoginMode;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (
        status: TeamAutomationCodexAuthStatus | null,
      ) => Effect.Effect<void>;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult, TeamMemberCodexError>;
    readonly startLocalBindingLogin: (input: {
      readonly teamId: TeamId;
      readonly mode: TeamMemberCodexLoginMode;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (status: TeamMemberCodexAuthStatus | null) => Effect.Effect<void>;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult, TeamMemberCodexError>;
    readonly getMemberLoginStatus: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult>;
    readonly getAutomationLoginStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult>;
    readonly getLocalBindingLoginStatus: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult>;
    readonly cancelMemberLogin: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<boolean>;
    readonly cancelAutomationLogin: (input: { readonly teamId: TeamId }) => Effect.Effect<boolean>;
    readonly cancelLocalBindingLogin: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean>;
    readonly disconnectMember: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<boolean, TeamMemberCodexError>;
    readonly disconnectAutomation: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamMemberCodexError>;
    readonly disconnectLocalBinding: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<boolean, TeamMemberCodexError>;
    readonly purgeTeamMembers: (teamId: TeamId) => Effect.Effect<void, TeamMemberCodexError>;
    readonly prepareMemberCodexHomeForTurn: (input: {
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId;
    }) => Effect.Effect<{ readonly codexHome: string }, TeamMemberCodexError>;
    readonly prepareAutomationCodexHomeForTurn: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<{ readonly codexHome: string }, TeamMemberCodexError>;
    readonly prepareLocalBindingCodexHomeForTurn: (input: {
      readonly teamId: TeamId;
    }) => Effect.Effect<{ readonly codexHome: string }, TeamMemberCodexError>;
    readonly getAuthGeneration: (input: {
      readonly teamId: TeamId;
      readonly memberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
      readonly isLocalBinding?: boolean;
    }) => Effect.Effect<number>;
    readonly subscribeAuthInvalidations: () => Stream.Stream<TeamMemberCodexInvalidationEvent>;
    readonly invalidateTeamSessions: (teamId: TeamId) => Effect.Effect<void>;
    readonly rematerializeConnectedMembersForTeam: (teamId: TeamId) => Effect.Effect<void>;
    readonly rematerializeLocalBindingForTeam: (teamId: TeamId) => Effect.Effect<void>;
  }
>()("t3/team/TeamMemberCodexService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;

  yield* runTeamMigrations().pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

  const activeFlowsRef = yield* Ref.make<ReadonlyMap<string, ActiveLoginFlow>>(new Map());
  const flowEpochRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const teamPurgeEpochRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const authGenerationRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const teamAuthGenerationRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const invalidationsPubSub = yield* PubSub.unbounded<TeamMemberCodexInvalidationEvent>();
  const flowLocks = new Map<string, Semaphore.Semaphore>();
  const getFlowLock = (key: string): Semaphore.Semaphore => {
    let lock = flowLocks.get(key);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      flowLocks.set(key, lock);
    }
    return lock;
  };
  const serviceScope = yield* Effect.scope;

  const memberFlowKey = (teamId: TeamId, memberId: TeamMemberId) => `${teamId}:member:${memberId}`;
  const automationFlowKey = (teamId: TeamId) => `${teamId}:automation`;
  const localBindingFlowKey = (teamId: TeamId) => `${teamId}:local`;

  const bumpFlowEpoch = (key: string) =>
    Ref.modify(flowEpochRef, (current) => {
      const nextValue = (current.get(key) ?? 0) + 1;
      const next = new Map(current);
      next.set(key, nextValue);
      return [nextValue, next] as const;
    });

  const bumpTeamPurgeEpoch = (teamId: TeamId) =>
    Ref.modify(teamPurgeEpochRef, (current) => {
      const nextValue = (current.get(teamId) ?? 0) + 1;
      const next = new Map(current);
      next.set(teamId, nextValue);
      return [nextValue, next] as const;
    });

  const readEpochs = (key: string, teamId: TeamId) =>
    Effect.all([Ref.get(flowEpochRef), Ref.get(teamPurgeEpochRef)]).pipe(
      Effect.map(([flowMap, teamMap]) => ({
        flowEpoch: flowMap.get(key) ?? 0,
        teamEpoch: teamMap.get(teamId) ?? 0,
      })),
    );

  const bumpAuthGeneration = Effect.fn("TeamMemberCodexService.bumpAuthGeneration")(function* (
    event: TeamMemberCodexInvalidationEvent,
  ) {
    if (event.memberId === "*") {
      yield* Ref.update(teamAuthGenerationRef, (current) => {
        const next = new Map(current);
        next.set(event.teamId, (current.get(event.teamId) ?? 0) + 1);
        return next;
      });
    } else {
      const key =
        event.memberId === null
          ? automationFlowKey(event.teamId)
          : memberFlowKey(event.teamId, event.memberId);
      yield* Ref.update(authGenerationRef, (current) => {
        const next = new Map(current);
        next.set(key, (current.get(key) ?? 0) + 1);
        return next;
      });
    }
    yield* PubSub.publish(invalidationsPubSub, event).pipe(Effect.ignore);
  });

  const getAuthGeneration = Effect.fn("TeamMemberCodexService.getAuthGeneration")(
    function* (input: {
      readonly teamId: TeamId;
      readonly memberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
      readonly isLocalBinding?: boolean;
    }) {
      const [keyMap, teamMap] = yield* Effect.all([
        Ref.get(authGenerationRef),
        Ref.get(teamAuthGenerationRef),
      ]);
      const teamGen = teamMap.get(input.teamId) ?? 0;
      const key =
        input.isLocalBinding === true
          ? localBindingFlowKey(input.teamId)
          : input.isTeamAutomation === true
            ? automationFlowKey(input.teamId)
            : input.memberId != null
              ? memberFlowKey(input.teamId, input.memberId)
              : null;
      const keyGen = key === null ? 0 : (keyMap.get(key) ?? 0);
      return teamGen * 1_000_000 + keyGen;
    },
  );

  const subscribeAuthInvalidations = () => Stream.fromPubSub(invalidationsPubSub);
  const invalidateTeamSessions = Effect.fn("TeamMemberCodexService.invalidateTeamSessions")(
    function* (teamId: TeamId) {
      yield* bumpAuthGeneration({ teamId, memberId: "*" });
    },
  );

  const resolveMemberCodexHome = (teamId: TeamId, memberId: TeamMemberId) =>
    resolveTeamMemberCodexHomePath({ stateDir: config.stateDir, teamId, memberId });

  const resolveAutomationCodexHome = (teamId: TeamId) =>
    resolveTeamAutomationCodexHomePath({ stateDir: config.stateDir, teamId });

  const resolveLocalBindingCodexHome = (teamId: TeamId) =>
    resolveTeamMemberCodexHomePath({
      stateDir: config.stateDir,
      teamId,
      memberId: LOCAL_BINDING_MEMBER_ID,
    });

  const resolveMemberCodexHomeEffect = (
    operation: string,
    teamId: TeamId,
    memberId: TeamMemberId,
  ) =>
    Effect.try({
      try: () => resolveMemberCodexHome(teamId, memberId),
      catch: (cause) =>
        new TeamMemberCodexError({
          operation,
          detail: "Invalid team or member identifier for isolated Codex profile.",
          cause,
        }),
    });

  const resolveAutomationCodexHomeEffect = (operation: string, teamId: TeamId) =>
    Effect.try({
      try: () => resolveAutomationCodexHome(teamId),
      catch: (cause) =>
        new TeamMemberCodexError({
          operation,
          detail: "Invalid team identifier for isolated automation Codex profile.",
          cause,
        }),
    });

  const closeFlowResources = Effect.fn("TeamMemberCodexService.closeFlowResources")(function* (
    flow: ActiveLoginFlow,
  ) {
    if (flow.fiber !== null) {
      yield* Fiber.interrupt(flow.fiber).pipe(Effect.ignore);
    }
    if (flow.scope !== null) {
      yield* Scope.close(flow.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  yield* Effect.addFinalizer(() =>
    Ref.getAndSet(activeFlowsRef, new Map()).pipe(
      Effect.flatMap((flows) =>
        Effect.forEach([...flows.values()], closeFlowResources, { discard: true }),
      ),
    ),
  );

  const materializeAssetsIntoCodexHome = Effect.fn(
    "TeamMemberCodexService.materializeAssetsIntoCodexHome",
  )(function* (
    teamId: TeamId,
    codexHome: string,
    source: "workspace" | "local-binding" = "workspace",
  ) {
    let skills: ReadonlyArray<TeamSkill> = [];
    let preprompts: ReadonlyArray<TeamPreprompt> = [];
    let revision = 0;
    if (source === "local-binding") {
      const bindingOpt = yield* assetsRepo
        .getLocalBinding(teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(bindingOpt) && bindingOpt.value.teamType !== "personal") {
        skills = bindingOpt.value.skills;
        preprompts = bindingOpt.value.preprompts;
        revision = bindingOpt.value.assetsRevision;
      }
    } else {
      const [wsSkills, wsPreprompts, wsRevision] = yield* Effect.all([
        assetsRepo.listSkills(teamId).pipe(Effect.orElseSucceed(() => [])),
        assetsRepo.listPreprompts(teamId).pipe(Effect.orElseSucceed(() => [])),
        assetsRepo.getAssetsRevision(teamId).pipe(Effect.orElseSucceed(() => 0)),
      ]);
      skills = wsSkills;
      preprompts = wsPreprompts;
      revision = wsRevision;
    }
    yield* materializeTeamProfileAssetsAtDir({
      profileDir: codexHome,
      teamId,
      virtualInstanceId: makeTeamMemberCodexInstanceId(teamId),
      driver: ProviderDriverKind.make("codex"),
      skills,
      preprompts,
      revision,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.asVoid,
    );
  });

  const readAuthRow = (teamId: TeamId, memberId: TeamMemberId) =>
    sql<MemberCodexAuthRow>`
      SELECT member_id, team_id, account_label, plan_type, connected_at, updated_at
      FROM team_member_codex_auth
      WHERE team_id = ${teamId} AND member_id = ${memberId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.orElseSucceed(() => Option.none<MemberCodexAuthRow>()),
    );

  const upsertAuthRow = (input: {
    readonly teamId: TeamId;
    readonly memberId: TeamMemberId;
    readonly accountLabel: string | null;
    readonly planType: string | null;
    readonly nowIso: string;
  }) =>
    sql`
      INSERT INTO team_member_codex_auth (
        member_id, team_id, account_label, plan_type, connected_at, updated_at
      )
      VALUES (
        ${input.memberId},
        ${input.teamId},
        ${input.accountLabel},
        ${input.planType},
        ${input.nowIso},
        ${input.nowIso}
      )
      ON CONFLICT(member_id) DO UPDATE SET
        team_id = excluded.team_id,
        account_label = excluded.account_label,
        plan_type = excluded.plan_type,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.ignore);

  const deleteAuthRow = (teamId: TeamId, memberId: TeamMemberId) =>
    sql`
      DELETE FROM team_member_codex_auth
      WHERE team_id = ${teamId} AND member_id = ${memberId}
    `.pipe(Effect.asVoid, Effect.ignore);

  const readAutomationAuthRow = (teamId: TeamId) =>
    sql<AutomationCodexAuthRow>`
      SELECT team_id, account_label, plan_type, updated_by_member_id, connected_at, updated_at
      FROM team_automation_codex_auth
      WHERE team_id = ${teamId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.orElseSucceed(() => Option.none<AutomationCodexAuthRow>()),
    );

  const upsertAutomationAuthRow = (input: {
    readonly teamId: TeamId;
    readonly accountLabel: string | null;
    readonly planType: string | null;
    readonly updatedByMemberId: TeamMemberId | null;
    readonly nowIso: string;
  }) =>
    sql`
      INSERT INTO team_automation_codex_auth (
        team_id, account_label, plan_type, updated_by_member_id, connected_at, updated_at
      )
      VALUES (
        ${input.teamId},
        ${input.accountLabel},
        ${input.planType},
        ${input.updatedByMemberId},
        ${input.nowIso},
        ${input.nowIso}
      )
      ON CONFLICT(team_id) DO UPDATE SET
        account_label = excluded.account_label,
        plan_type = excluded.plan_type,
        updated_by_member_id = excluded.updated_by_member_id,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.ignore);

  const deleteAutomationAuthRow = (teamId: TeamId) =>
    sql`
      DELETE FROM team_automation_codex_auth
      WHERE team_id = ${teamId}
    `.pipe(Effect.asVoid, Effect.ignore);

  const readLocalAuthRow = (teamId: TeamId) =>
    sql<LocalCodexAuthRow>`
      SELECT team_id, account_label, plan_type, connected_at, updated_at
      FROM team_local_codex_auth
      WHERE team_id = ${teamId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.orElseSucceed(() => Option.none<LocalCodexAuthRow>()),
    );

  const upsertLocalAuthRow = (input: {
    readonly teamId: TeamId;
    readonly accountLabel: string | null;
    readonly planType: string | null;
    readonly nowIso: string;
  }) =>
    sql`
      INSERT INTO team_local_codex_auth (
        team_id, account_label, plan_type, connected_at, updated_at
      )
      VALUES (
        ${input.teamId},
        ${input.accountLabel},
        ${input.planType},
        ${input.nowIso},
        ${input.nowIso}
      )
      ON CONFLICT(team_id) DO UPDATE SET
        account_label = excluded.account_label,
        plan_type = excluded.plan_type,
        updated_at = excluded.updated_at
    `.pipe(Effect.asVoid, Effect.ignore);

  const deleteLocalAuthRow = (teamId: TeamId) =>
    sql`
      DELETE FROM team_local_codex_auth
      WHERE team_id = ${teamId}
    `.pipe(Effect.asVoid, Effect.ignore);

  const getMemberCodexStatus = Effect.fn("TeamMemberCodexService.getMemberCodexStatus")(function* (
    teamId: TeamId,
    memberId: TeamMemberId,
  ): Effect.fn.Return<TeamMemberCodexAuthStatus | null> {
    const codexHomeOption = yield* Effect.option(
      resolveMemberCodexHomeEffect("getMemberCodexStatus", teamId, memberId),
    );
    if (Option.isNone(codexHomeOption)) {
      return null;
    }
    const codexHome = codexHomeOption.value;
    const inspected = yield* Effect.tryPromise({
      try: () => inspectMemberCodexAuthFile(codexHome),
      catch: () => ({ connected: false, accountLabel: null, planType: null }),
    }).pipe(
      Effect.orElseSucceed((): InspectedCodexAuthFile => ({
        connected: false,
        accountLabel: null,
        planType: null,
      })),
    );
    const rowOpt = yield* readAuthRow(teamId, memberId);
    if (!inspected.connected) {
      if (Option.isSome(rowOpt)) {
        yield* deleteAuthRow(teamId, memberId);
      }
      return null;
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const accountLabel = inspected.accountLabel ?? Option.getOrNull(rowOpt)?.account_label ?? null;
    const planType = inspected.planType ?? Option.getOrNull(rowOpt)?.plan_type ?? null;
    const connectedAt = Option.getOrNull(rowOpt)?.connected_at ?? nowIso;
    const updatedAt = Option.getOrNull(rowOpt)?.updated_at ?? nowIso;
    if (Option.isNone(rowOpt)) {
      yield* upsertAuthRow({
        teamId,
        memberId,
        accountLabel,
        planType,
        nowIso,
      });
    }
    return {
      connected: true,
      accountLabel,
      ...(planType === null ? {} : { planType }),
      connectedAt: IsoDateTime.make(connectedAt),
      updatedAt: IsoDateTime.make(updatedAt),
    };
  });

  const isMemberCodexConnected = Effect.fn("TeamMemberCodexService.isMemberCodexConnected")(
    function* (teamId: TeamId, memberId: TeamMemberId) {
      return (yield* getMemberCodexStatus(teamId, memberId)) !== null;
    },
  );

  const getAutomationCodexStatus = Effect.fn("TeamMemberCodexService.getAutomationCodexStatus")(
    function* (teamId: TeamId): Effect.fn.Return<TeamAutomationCodexAuthStatus | null> {
      const codexHomeOption = yield* Effect.option(
        resolveAutomationCodexHomeEffect("getAutomationCodexStatus", teamId),
      );
      if (Option.isNone(codexHomeOption)) {
        return null;
      }
      const codexHome = codexHomeOption.value;
      const inspected = yield* Effect.tryPromise({
        try: () => inspectMemberCodexAuthFile(codexHome),
        catch: () => ({ connected: false, accountLabel: null, planType: null }),
      }).pipe(
        Effect.orElseSucceed((): InspectedCodexAuthFile => ({
          connected: false,
          accountLabel: null,
          planType: null,
        })),
      );
      const rowOpt = yield* readAutomationAuthRow(teamId);
      if (!inspected.connected) {
        if (Option.isSome(rowOpt)) {
          yield* deleteAutomationAuthRow(teamId);
        }
        return null;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const row = Option.getOrNull(rowOpt);
      const accountLabel = inspected.accountLabel ?? row?.account_label ?? null;
      const planType = inspected.planType ?? row?.plan_type ?? null;
      const updatedByMemberId =
        row?.updated_by_member_id !== null && row?.updated_by_member_id !== undefined
          ? (row.updated_by_member_id as TeamMemberId)
          : null;
      const connectedAt = row?.connected_at ?? nowIso;
      const updatedAt = row?.updated_at ?? nowIso;
      if (Option.isNone(rowOpt)) {
        yield* upsertAutomationAuthRow({
          teamId,
          accountLabel,
          planType,
          updatedByMemberId: null,
          nowIso,
        });
      }
      return {
        connected: true,
        accountLabel,
        ...(planType === null ? {} : { planType }),
        ...(updatedByMemberId === null ? {} : { updatedByMemberId }),
        connectedAt: IsoDateTime.make(connectedAt),
        updatedAt: IsoDateTime.make(updatedAt),
      };
    },
  );

  const isAutomationCodexConnected = Effect.fn("TeamMemberCodexService.isAutomationCodexConnected")(
    function* (teamId: TeamId) {
      return (yield* getAutomationCodexStatus(teamId)) !== null;
    },
  );

  const getLocalBindingCodexStatus = Effect.fn("TeamMemberCodexService.getLocalBindingCodexStatus")(
    function* (teamId: TeamId): Effect.fn.Return<TeamMemberCodexAuthStatus | null> {
      const codexHomeOption = yield* Effect.option(
        resolveMemberCodexHomeEffect("getLocalBindingCodexStatus", teamId, LOCAL_BINDING_MEMBER_ID),
      );
      if (Option.isNone(codexHomeOption)) {
        return null;
      }
      const codexHome = codexHomeOption.value;
      const inspected = yield* Effect.tryPromise({
        try: () => inspectMemberCodexAuthFile(codexHome),
        catch: () => ({ connected: false, accountLabel: null, planType: null }),
      }).pipe(
        Effect.orElseSucceed((): InspectedCodexAuthFile => ({
          connected: false,
          accountLabel: null,
          planType: null,
        })),
      );
      const rowOpt = yield* readLocalAuthRow(teamId);
      if (!inspected.connected) {
        if (Option.isSome(rowOpt)) {
          yield* deleteLocalAuthRow(teamId);
        }
        return null;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const row = Option.getOrNull(rowOpt);
      const accountLabel = inspected.accountLabel ?? row?.account_label ?? null;
      const planType = inspected.planType ?? row?.plan_type ?? null;
      const connectedAt = row?.connected_at ?? nowIso;
      const updatedAt = row?.updated_at ?? nowIso;
      if (Option.isNone(rowOpt)) {
        yield* upsertLocalAuthRow({
          teamId,
          accountLabel,
          planType,
          nowIso,
        });
      }
      return {
        connected: true,
        accountLabel,
        ...(planType === null ? {} : { planType }),
        connectedAt: IsoDateTime.make(connectedAt),
        updatedAt: IsoDateTime.make(updatedAt),
      };
    },
  );

  const isLocalBindingCodexConnected = Effect.fn(
    "TeamMemberCodexService.isLocalBindingCodexConnected",
  )(function* (teamId: TeamId) {
    return (yield* getLocalBindingCodexStatus(teamId)) !== null;
  });

  const cancelFlowByKey = Effect.fn("TeamMemberCodexService.cancelFlowByKey")(function* (
    key: string,
  ) {
    yield* bumpFlowEpoch(key);
    const existing = yield* Ref.modify(activeFlowsRef, (current) => {
      const found = current.get(key) ?? null;
      if (found === null) return [null, current] as const;
      const next = new Map(current);
      next.delete(key);
      return [found, next] as const;
    });
    if (existing === null) return false;
    yield* closeFlowResources(existing);
    return existing.status === "pending";
  });

  const cancelMemberLogin = Effect.fn("TeamMemberCodexService.cancelMemberLogin")(
    function* (input: { readonly teamId: TeamId; readonly memberId: TeamMemberId }) {
      return yield* cancelFlowByKey(memberFlowKey(input.teamId, input.memberId));
    },
  );

  const cancelAutomationLogin = Effect.fn("TeamMemberCodexService.cancelAutomationLogin")(
    function* (input: { readonly teamId: TeamId }) {
      return yield* cancelFlowByKey(automationFlowKey(input.teamId));
    },
  );

  const cancelLocalBindingLogin = Effect.fn("TeamMemberCodexService.cancelLocalBindingLogin")(
    function* (input: { readonly teamId: TeamId }) {
      return yield* cancelFlowByKey(localBindingFlowKey(input.teamId));
    },
  );

  const startIsolatedLoginFlow = Effect.fn("TeamMemberCodexService.startIsolatedLoginFlow")(
    function* (input: {
      readonly operation: string;
      readonly teamId: TeamId;
      readonly memberId: TeamMemberId | null;
      readonly flowKey: string;
      readonly codexHome: string;
      readonly mode: TeamMemberCodexLoginMode;
      readonly assetSource?: "workspace" | "local-binding";
      readonly invalidationMemberId?: TeamMemberId | null | "*";
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly readCurrentStatus: () => Effect.Effect<TeamMemberCodexAuthStatus | null>;
      readonly onRejectedClear?: () => Effect.Effect<void>;
      readonly onAuthenticated: (info: {
        readonly accountLabel: string | null;
        readonly planType: string | null;
        readonly nowIso: string;
      }) => Effect.Effect<void>;
    }): Effect.fn.Return<TeamMemberCodexLoginStatusResult, TeamMemberCodexError> {
      const lock = getFlowLock(input.flowKey);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* cancelFlowByKey(input.flowKey);
          const startEpochs = yield* readEpochs(input.flowKey, input.teamId);
          const isStale = () =>
            readEpochs(input.flowKey, input.teamId).pipe(
              Effect.map(
                (now) =>
                  now.flowEpoch !== startEpochs.flowEpoch ||
                  now.teamEpoch !== startEpochs.teamEpoch,
              ),
            );

          const flowId = yield* random.uuidV4();
          const flowScope = yield* Scope.fork(serviceScope);
          const stagingCodexHome = NodePath.join(
            NodePath.dirname(input.codexHome),
            `.${CODEX_DIRNAME}.staging-${flowId}`,
          );
          yield* Scope.addFinalizer(
            flowScope,
            Effect.promise(() =>
              NodeFSP.rm(stagingCodexHome, { recursive: true, force: true }).catch(() => undefined),
            ),
          );
          const reservation: ActiveLoginFlow = {
            flowId,
            teamId: input.teamId,
            memberId: input.memberId,
            mode: input.mode,
            status: "pending",
            verificationUrl: null,
            userCode: null,
            error: null,
            scope: flowScope,
            fiber: null,
          };
          yield* Ref.update(activeFlowsRef, (current) =>
            new Map(current).set(input.flowKey, reservation),
          );

          const cleanupFailedStart = Effect.gen(function* () {
            yield* Ref.update(activeFlowsRef, (current) => {
              if (current.get(input.flowKey)?.flowId !== flowId) return current;
              const next = new Map(current);
              next.delete(input.flowKey);
              return next;
            });
            yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
          });

          const mkdirResult = yield* Effect.result(
            Effect.tryPromise({
              try: async () => {
                await NodeFSP.mkdir(stagingCodexHome, { recursive: true, mode: 0o700 });
                if (platform !== "win32") {
                  await NodeFSP.chmod(stagingCodexHome, 0o700).catch(() => undefined);
                }
              },
              catch: (cause) =>
                new TeamMemberCodexError({
                  operation: input.operation,
                  detail: "Could not create isolated Codex staging directory.",
                  cause,
                }),
            }),
          );
          if (mkdirResult._tag === "Failure") {
            yield* cleanupFailedStart;
            return yield* mkdirResult.failure;
          }
          if (yield* isStale()) {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex sign-in was cancelled before starting.",
            });
          }

          const envWithVendorCli = yield* withVendorCliInstallPath(hostEnv).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => hostEnv),
          );
          const isolatedEnv = buildIsolatedCodexLoginEnvironment(
            envWithVendorCli,
            stagingCodexHome,
          );
          const clientHandleResult = yield* Effect.result(
            withCodexAppServerClient({
              binaryPath: "codex",
              homePath: stagingCodexHome,
              cwd: config.stateDir,
              environment: isolatedEnv,
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Scope.Scope, flowScope),
            ),
          );
          if (clientHandleResult._tag === "Failure") {
            yield* cleanupFailedStart;
            const cause = clientHandleResult.failure;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail:
                input.assetSource === "local-binding"
                  ? isCodexSpawnError(cause)
                    ? "Codex CLI is not installed on this device."
                    : "Could not start Codex sign-in on this device."
                  : isCodexSpawnError(cause)
                    ? "Codex CLI is not installed on the Team Server."
                    : "Could not start Codex sign-in on the Team Server.",
              cause,
            });
          }
          if (yield* isStale()) {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex sign-in was cancelled before starting.",
            });
          }

          const client = clientHandleResult.success.client;
          const completions = yield* Queue.unbounded<LoginCompleted>();
          yield* client
            .handleServerNotification("account/login/completed", (notification) =>
              Queue.offer(completions, notification).pipe(Effect.asVoid),
            )
            .pipe(Effect.provideService(Scope.Scope, flowScope));

          const startedResult = yield* Effect.result(
            client.request(
              "account/login/start",
              input.mode === "browser" ? { type: "chatgpt" } : { type: "chatgptDeviceCode" },
            ),
          );
          if (startedResult._tag === "Failure") {
            yield* cleanupFailedStart;
            const cause = startedResult.failure;
            const msg = isCodexRequestError(cause) ? cause.errorMessage : null;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail:
                msg && DEVICE_CODE_DISABLED.test(msg)
                  ? DEVICE_CODE_DISABLED_DETAIL
                  : "Codex could not start ChatGPT sign-in. Try again.",
              cause,
            });
          }

          const started = startedResult.success;
          if (started.type !== "chatgpt" && started.type !== "chatgptDeviceCode") {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex returned an unexpected sign-in response.",
            });
          }

          const verificationUrl =
            started.type === "chatgpt" ? started.authUrl : started.verificationUrl;
          if (!SIGN_IN_URL_PATTERN.test(verificationUrl)) {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex returned an invalid sign-in URL.",
            });
          }
          const userCode = started.type === "chatgptDeviceCode" ? started.userCode.trim() : null;
          if (started.type === "chatgptDeviceCode" && (!userCode || userCode.length > 256)) {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex returned an invalid device code.",
            });
          }
          if (yield* isStale()) {
            yield* cleanupFailedStart;
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex sign-in was cancelled before starting.",
            });
          }

          const key = input.flowKey;
          const updateFlow = (patch: Partial<ActiveLoginFlow>) =>
            Ref.update(activeFlowsRef, (current) => {
              const existing = current.get(key);
              if (!existing || existing.flowId !== flowId) return current;
              const next = new Map(current);
              next.set(key, { ...existing, ...patch });
              return next;
            });

          const awaitCompletion = Effect.gen(function* () {
            while (true) {
              const notification = yield* Queue.take(completions);
              if (notification.loginId === started.loginId) return notification;
            }
          });

          const watcherFiber = yield* Effect.forkIn(
            Effect.gen(function* () {
              const completedResult = yield* Effect.result(
                Effect.raceFirst(
                  awaitCompletion,
                  client.awaitTermination.pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new TeamMemberCodexError({
                          operation: "awaitLogin",
                          detail: "Codex stopped before sign-in completed. Try again.",
                        }),
                      ),
                    ),
                  ),
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: LOGIN_FLOW_TIMEOUT,
                    orElse: () =>
                      Effect.fail(
                        new TeamMemberCodexError({
                          operation: "awaitLogin",
                          detail: "Codex sign-in timed out. Start sign-in again.",
                        }),
                      ),
                  }),
                ),
              );

              if (completedResult._tag === "Failure") {
                yield* updateFlow({
                  status: "failed",
                  error: completedResult.failure.message,
                  scope: null,
                  fiber: null,
                });
                return;
              }
              const completed = completedResult.success;
              if (!completed.success) {
                yield* updateFlow({
                  status: "failed",
                  error:
                    completed.error && DEVICE_CODE_DISABLED.test(completed.error)
                      ? DEVICE_CODE_DISABLED_DETAIL
                      : completed.error || "Codex sign-in did not complete.",
                  scope: null,
                  fiber: null,
                });
                return;
              }

              const readResult = yield* Effect.result(
                client.request("account/read", { refreshToken: false }),
              );
              if (readResult._tag === "Failure" || !readResult.success.account) {
                yield* updateFlow({
                  status: "failed",
                  error: "Codex did not report a signed-in ChatGPT account. Try again.",
                  scope: null,
                  fiber: null,
                });
                return;
              }
              const clearRejectedLogin = (errorMessage: string) =>
                lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (yield* isStale()) {
                      return;
                    }
                    yield* Effect.tryPromise({
                      try: () =>
                        NodeFSP.rm(NodePath.join(input.codexHome, "auth.json"), { force: true }),
                      catch: () => undefined,
                    }).pipe(Effect.ignore);
                    if (input.onRejectedClear) {
                      yield* input.onRejectedClear().pipe(Effect.ignore);
                    }
                    yield* bumpAuthGeneration({
                      teamId: input.teamId,
                      memberId:
                        input.invalidationMemberId !== undefined
                          ? input.invalidationMemberId
                          : input.memberId,
                    });
                    yield* updateFlow({
                      status: "failed",
                      error: errorMessage,
                      scope: null,
                      fiber: null,
                    });
                  }),
                );

              const account = readResult.success.account;
              if (account.type !== "chatgpt") {
                yield* clearRejectedLogin(
                  "Only ChatGPT accounts are supported for isolated Codex login.",
                );
                return;
              }

              const inspected = yield* Effect.tryPromise({
                try: () => inspectMemberCodexAuthFile(stagingCodexHome),
                catch: () => ({ connected: false, accountLabel: null, planType: null }),
              }).pipe(
                Effect.orElseSucceed((): InspectedCodexAuthFile => ({
                  connected: false,
                  accountLabel: null,
                  planType: null,
                })),
              );
              const accountLabel = account.email?.trim() || inspected.accountLabel;
              const planType = account.planType?.trim() || inspected.planType;
              if (codexOrganizationPlan(planType) === undefined) {
                yield* clearRejectedLogin(ORGANIZATION_PLAN_REQUIRED_DETAIL);
                return;
              }

              // Serialize completion with any concurrent cancel / disconnect / suspend / purge.
              // Promote staged auth.json into the live codexHome only after authorization succeeds.
              yield* lock.withPermits(1)(
                Effect.gen(function* () {
                  const staleNow = yield* isStale();
                  const stillAuthorized =
                    !staleNow &&
                    (input.validateStillAuthorized === undefined ||
                      (yield* input
                        .validateStillAuthorized()
                        .pipe(Effect.orElseSucceed(() => false))));
                  if (!stillAuthorized) {
                    yield* updateFlow({
                      status: "cancelled",
                      error: null,
                      scope: null,
                      fiber: null,
                    });
                    return;
                  }

                  const stagedAuthPath = NodePath.join(stagingCodexHome, "auth.json");
                  const targetAuthPath = NodePath.join(input.codexHome, "auth.json");
                  const promoted = yield* Effect.result(
                    Effect.tryPromise({
                      try: async () => {
                        await NodeFSP.mkdir(input.codexHome, { recursive: true, mode: 0o700 });
                        if (platform !== "win32") {
                          await NodeFSP.chmod(input.codexHome, 0o700).catch(() => undefined);
                        }
                        await NodeFSP.copyFile(stagedAuthPath, targetAuthPath);
                        if (platform !== "win32") {
                          await NodeFSP.chmod(targetAuthPath, 0o600).catch(() => undefined);
                        }
                      },
                      catch: (cause) =>
                        new TeamMemberCodexError({
                          operation: input.operation,
                          detail: "Could not save isolated Codex credentials.",
                          cause,
                        }),
                    }),
                  );
                  if (promoted._tag === "Failure") {
                    yield* updateFlow({
                      status: "failed",
                      error: "Could not save isolated Codex credentials.",
                      scope: null,
                      fiber: null,
                    });
                    return;
                  }

                  const nowIso = DateTime.formatIso(yield* DateTime.now);
                  yield* materializeAssetsIntoCodexHome(
                    input.teamId,
                    input.codexHome,
                    input.assetSource ?? "workspace",
                  );
                  yield* input.onAuthenticated({ accountLabel, planType, nowIso });
                  yield* bumpAuthGeneration({
                    teamId: input.teamId,
                    memberId:
                      input.invalidationMemberId !== undefined
                        ? input.invalidationMemberId
                        : input.memberId,
                  });
                  yield* updateFlow({
                    status: "completed",
                    error: null,
                    scope: null,
                    fiber: null,
                  });
                }),
              );
            }).pipe(
              Effect.ensuring(Scope.close(flowScope, Exit.void).pipe(Effect.ignore)),
              Effect.ignoreCause,
            ),
            serviceScope,
          );

          const flowRecord: ActiveLoginFlow = {
            flowId,
            teamId: input.teamId,
            memberId: input.memberId,
            mode: input.mode,
            status: "pending",
            verificationUrl,
            userCode,
            error: null,
            scope: flowScope,
            fiber: watcherFiber,
          };
          const published = yield* Ref.modify(activeFlowsRef, (current) => {
            if (current.get(key)?.flowId !== flowId) {
              return [false, current] as const;
            }
            const next = new Map(current);
            next.set(key, flowRecord);
            return [true, next] as const;
          });
          if (!published || (yield* isStale())) {
            yield* Ref.update(activeFlowsRef, (current) => {
              if (current.get(key)?.flowId !== flowId) return current;
              const next = new Map(current);
              next.delete(key);
              return next;
            });
            yield* Fiber.interrupt(watcherFiber).pipe(Effect.ignore);
            yield* Scope.close(flowScope, Exit.void).pipe(Effect.ignore);
            return yield* new TeamMemberCodexError({
              operation: input.operation,
              detail: "Codex sign-in was cancelled before starting.",
            });
          }

          const currentStatus = yield* input.readCurrentStatus();
          return {
            flowId,
            status: "pending" as const,
            mode: input.mode,
            verificationUrl,
            userCode,
            error: null,
            codexAuth: currentStatus,
          };
        }),
      );
    },
  );

  const startMemberLogin = Effect.fn("TeamMemberCodexService.startMemberLogin")(function* (input: {
    readonly teamId: TeamId;
    readonly memberId: TeamMemberId;
    readonly mode: TeamMemberCodexLoginMode;
    readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
    readonly onStatusChanged?: (status: TeamMemberCodexAuthStatus | null) => Effect.Effect<void>;
  }): Effect.fn.Return<TeamMemberCodexLoginStatusResult, TeamMemberCodexError> {
    const codexHome = yield* resolveMemberCodexHomeEffect(
      "startMemberLogin",
      input.teamId,
      input.memberId,
    );
    return yield* startIsolatedLoginFlow({
      operation: "startMemberLogin",
      teamId: input.teamId,
      memberId: input.memberId,
      flowKey: memberFlowKey(input.teamId, input.memberId),
      codexHome,
      mode: input.mode,
      ...(input.validateStillAuthorized === undefined
        ? {}
        : { validateStillAuthorized: input.validateStillAuthorized }),
      readCurrentStatus: () => getMemberCodexStatus(input.teamId, input.memberId),
      onRejectedClear: () =>
        deleteAuthRow(input.teamId, input.memberId).pipe(
          Effect.andThen(
            input.onStatusChanged ? input.onStatusChanged(null).pipe(Effect.ignore) : Effect.void,
          ),
        ),
      onAuthenticated: Effect.fnUntraced(function* ({ accountLabel, planType, nowIso }) {
        yield* upsertAuthRow({
          teamId: input.teamId,
          memberId: input.memberId,
          accountLabel,
          planType,
          nowIso,
        });
        const freshStatus = yield* getMemberCodexStatus(input.teamId, input.memberId);
        if (input.onStatusChanged) {
          yield* input.onStatusChanged(freshStatus).pipe(Effect.ignore);
        }
      }),
    });
  });

  const startAutomationLogin = Effect.fn("TeamMemberCodexService.startAutomationLogin")(
    function* (input: {
      readonly teamId: TeamId;
      readonly actorMemberId: TeamMemberId;
      readonly mode: TeamMemberCodexLoginMode;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (
        status: TeamAutomationCodexAuthStatus | null,
      ) => Effect.Effect<void>;
    }): Effect.fn.Return<TeamMemberCodexLoginStatusResult, TeamMemberCodexError> {
      const codexHome = yield* resolveAutomationCodexHomeEffect(
        "startAutomationLogin",
        input.teamId,
      );
      return yield* startIsolatedLoginFlow({
        operation: "startAutomationLogin",
        teamId: input.teamId,
        memberId: null,
        flowKey: automationFlowKey(input.teamId),
        codexHome,
        mode: input.mode,
        ...(input.validateStillAuthorized === undefined
          ? {}
          : { validateStillAuthorized: input.validateStillAuthorized }),
        readCurrentStatus: () => getAutomationCodexStatus(input.teamId),
        onRejectedClear: () =>
          deleteAutomationAuthRow(input.teamId).pipe(
            Effect.andThen(
              input.onStatusChanged ? input.onStatusChanged(null).pipe(Effect.ignore) : Effect.void,
            ),
          ),
        onAuthenticated: Effect.fnUntraced(function* ({ accountLabel, planType, nowIso }) {
          yield* upsertAutomationAuthRow({
            teamId: input.teamId,
            accountLabel,
            planType,
            updatedByMemberId: input.actorMemberId,
            nowIso,
          });
          const freshStatus = yield* getAutomationCodexStatus(input.teamId);
          if (input.onStatusChanged) {
            yield* input.onStatusChanged(freshStatus).pipe(Effect.ignore);
          }
        }),
      });
    },
  );

  const startLocalBindingLogin = Effect.fn("TeamMemberCodexService.startLocalBindingLogin")(
    function* (input: {
      readonly teamId: TeamId;
      readonly mode: TeamMemberCodexLoginMode;
      readonly validateStillAuthorized?: () => Effect.Effect<boolean>;
      readonly onStatusChanged?: (status: TeamMemberCodexAuthStatus | null) => Effect.Effect<void>;
    }): Effect.fn.Return<TeamMemberCodexLoginStatusResult, TeamMemberCodexError> {
      const codexHome = yield* resolveMemberCodexHomeEffect(
        "startLocalBindingLogin",
        input.teamId,
        LOCAL_BINDING_MEMBER_ID,
      );
      return yield* startIsolatedLoginFlow({
        operation: "startLocalBindingLogin",
        teamId: input.teamId,
        memberId: LOCAL_BINDING_MEMBER_ID,
        flowKey: localBindingFlowKey(input.teamId),
        codexHome,
        mode: input.mode,
        assetSource: "local-binding",
        invalidationMemberId: "*",
        ...(input.validateStillAuthorized === undefined
          ? {}
          : { validateStillAuthorized: input.validateStillAuthorized }),
        readCurrentStatus: () => getLocalBindingCodexStatus(input.teamId),
        onRejectedClear: () =>
          deleteLocalAuthRow(input.teamId).pipe(
            Effect.andThen(
              input.onStatusChanged ? input.onStatusChanged(null).pipe(Effect.ignore) : Effect.void,
            ),
          ),
        onAuthenticated: Effect.fnUntraced(function* ({ accountLabel, planType, nowIso }) {
          yield* upsertLocalAuthRow({
            teamId: input.teamId,
            accountLabel,
            planType,
            nowIso,
          });
          const freshStatus = yield* getLocalBindingCodexStatus(input.teamId);
          if (input.onStatusChanged) {
            yield* input.onStatusChanged(freshStatus).pipe(Effect.ignore);
          }
        }),
      });
    },
  );

  const getMemberLoginStatus = Effect.fn("TeamMemberCodexService.getMemberLoginStatus")(
    function* (input: { readonly teamId: TeamId; readonly memberId: TeamMemberId }) {
      const key = memberFlowKey(input.teamId, input.memberId);
      const flow = (yield* Ref.get(activeFlowsRef)).get(key) ?? null;
      const codexAuth = yield* getMemberCodexStatus(input.teamId, input.memberId);
      if (flow === null) {
        return {
          flowId: null,
          status: "idle" as const,
          mode: null,
          verificationUrl: null,
          userCode: null,
          error: null,
          codexAuth,
        };
      }
      return {
        flowId: flow.flowId,
        status: flow.status,
        mode: flow.mode,
        verificationUrl: flow.verificationUrl,
        userCode: flow.userCode,
        error: flow.error,
        codexAuth,
      };
    },
  );

  const getAutomationLoginStatus = Effect.fn("TeamMemberCodexService.getAutomationLoginStatus")(
    function* (input: { readonly teamId: TeamId }) {
      const key = automationFlowKey(input.teamId);
      const flow = (yield* Ref.get(activeFlowsRef)).get(key) ?? null;
      const codexAuth = yield* getAutomationCodexStatus(input.teamId);
      if (flow === null) {
        return {
          flowId: null,
          status: "idle" as const,
          mode: null,
          verificationUrl: null,
          userCode: null,
          error: null,
          codexAuth,
        };
      }
      return {
        flowId: flow.flowId,
        status: flow.status,
        mode: flow.mode,
        verificationUrl: flow.verificationUrl,
        userCode: flow.userCode,
        error: flow.error,
        codexAuth,
      };
    },
  );

  const getLocalBindingLoginStatus = Effect.fn("TeamMemberCodexService.getLocalBindingLoginStatus")(
    function* (input: { readonly teamId: TeamId }) {
      const key = localBindingFlowKey(input.teamId);
      const flow = (yield* Ref.get(activeFlowsRef)).get(key) ?? null;
      const codexAuth = yield* getLocalBindingCodexStatus(input.teamId);
      if (flow === null) {
        return {
          flowId: null,
          status: "idle" as const,
          mode: null,
          verificationUrl: null,
          userCode: null,
          error: null,
          codexAuth,
        };
      }
      return {
        flowId: flow.flowId,
        status: flow.status,
        mode: flow.mode,
        verificationUrl: flow.verificationUrl,
        userCode: flow.userCode,
        error: flow.error,
        codexAuth,
      };
    },
  );

  const disconnectMember = Effect.fn("TeamMemberCodexService.disconnectMember")(function* (input: {
    readonly teamId: TeamId;
    readonly memberId: TeamMemberId;
  }) {
    const key = memberFlowKey(input.teamId, input.memberId);
    yield* bumpFlowEpoch(key);
    return yield* getFlowLock(key).withPermits(1)(
      Effect.gen(function* () {
        yield* cancelMemberLogin(input);
        const memberDir = yield* Effect.try({
          try: () => {
            const profilesRoot = NodePath.resolve(config.stateDir, TEAM_MEMBER_PROFILES_DIRNAME);
            const safeTeam = assertSafePathSegment("teamId", input.teamId);
            const safeMember = assertSafePathSegment("memberId", input.memberId);
            return assertContainedPath(
              profilesRoot,
              NodePath.join(profilesRoot, safeTeam, safeMember, CODEX_DIRNAME),
            );
          },
          catch: (cause) =>
            new TeamMemberCodexError({
              operation: "disconnectMember",
              detail: "Invalid team or member identifier for isolated Codex profile.",
              cause,
            }),
        });
        const hadFiles = yield* Effect.tryPromise({
          try: async () => {
            const exists = await NodeFSP.lstat(memberDir).then(
              () => true,
              (err: NodeJS.ErrnoException) => {
                if (err.code === "ENOENT") return false;
                throw err;
              },
            );
            if (exists) {
              await NodeFSP.rm(memberDir, { recursive: true, force: true });
            }
            return exists;
          },
          catch: (cause) =>
            new TeamMemberCodexError({
              operation: "disconnectMember",
              detail: "Could not remove isolated member Codex credentials.",
              cause,
            }),
        });
        const hadRow = Option.isSome(yield* readAuthRow(input.teamId, input.memberId));
        yield* deleteAuthRow(input.teamId, input.memberId);
        yield* bumpAuthGeneration({ teamId: input.teamId, memberId: input.memberId });
        return hadRow || hadFiles;
      }),
    );
  });

  const disconnectAutomation = Effect.fn("TeamMemberCodexService.disconnectAutomation")(
    function* (input: { readonly teamId: TeamId }) {
      const key = automationFlowKey(input.teamId);
      yield* bumpFlowEpoch(key);
      return yield* getFlowLock(key).withPermits(1)(
        Effect.gen(function* () {
          yield* cancelAutomationLogin(input);
          const teamDir = yield* Effect.try({
            try: () => {
              const profilesRoot = NodePath.resolve(
                config.stateDir,
                TEAM_AUTOMATION_PROFILES_DIRNAME,
              );
              const safeTeam = assertSafePathSegment("teamId", input.teamId);
              return assertContainedPath(
                profilesRoot,
                NodePath.join(profilesRoot, safeTeam, CODEX_DIRNAME),
              );
            },
            catch: (cause) =>
              new TeamMemberCodexError({
                operation: "disconnectAutomation",
                detail: "Invalid team identifier for isolated automation Codex profile.",
                cause,
              }),
          });
          const hadFiles = yield* Effect.tryPromise({
            try: async () => {
              const exists = await NodeFSP.lstat(teamDir).then(
                () => true,
                (err: NodeJS.ErrnoException) => {
                  if (err.code === "ENOENT") return false;
                  throw err;
                },
              );
              if (exists) {
                await NodeFSP.rm(teamDir, { recursive: true, force: true });
              }
              return exists;
            },
            catch: (cause) =>
              new TeamMemberCodexError({
                operation: "disconnectAutomation",
                detail: "Could not remove isolated automation Codex credentials.",
                cause,
              }),
          });
          const hadRow = Option.isSome(yield* readAutomationAuthRow(input.teamId));
          yield* deleteAutomationAuthRow(input.teamId);
          yield* bumpAuthGeneration({ teamId: input.teamId, memberId: null });
          return hadRow || hadFiles;
        }),
      );
    },
  );

  const disconnectLocalBinding = Effect.fn("TeamMemberCodexService.disconnectLocalBinding")(
    function* (input: { readonly teamId: TeamId }) {
      const key = localBindingFlowKey(input.teamId);
      yield* bumpFlowEpoch(key);
      return yield* getFlowLock(key).withPermits(1)(
        Effect.gen(function* () {
          yield* cancelLocalBindingLogin(input);
          const localDir = yield* Effect.try({
            try: () => {
              const profilesRoot = NodePath.resolve(config.stateDir, TEAM_MEMBER_PROFILES_DIRNAME);
              const safeTeam = assertSafePathSegment("teamId", input.teamId);
              const safeMember = assertSafePathSegment("memberId", LOCAL_BINDING_MEMBER_ID);
              return assertContainedPath(
                profilesRoot,
                NodePath.join(profilesRoot, safeTeam, safeMember, CODEX_DIRNAME),
              );
            },
            catch: (cause) =>
              new TeamMemberCodexError({
                operation: "disconnectLocalBinding",
                detail: "Invalid team identifier for isolated local Codex profile.",
                cause,
              }),
          });
          const hadFiles = yield* Effect.tryPromise({
            try: async () => {
              const exists = await NodeFSP.lstat(localDir).then(
                () => true,
                (err: NodeJS.ErrnoException) => {
                  if (err.code === "ENOENT") return false;
                  throw err;
                },
              );
              if (exists) {
                await NodeFSP.rm(localDir, { recursive: true, force: true });
              }
              return exists;
            },
            catch: (cause) =>
              new TeamMemberCodexError({
                operation: "disconnectLocalBinding",
                detail: "Could not remove isolated local Codex credentials.",
                cause,
              }),
          });
          const hadRow = Option.isSome(yield* readLocalAuthRow(input.teamId));
          yield* deleteLocalAuthRow(input.teamId);
          yield* bumpAuthGeneration({ teamId: input.teamId, memberId: "*" });
          return hadRow || hadFiles;
        }),
      );
    },
  );

  const purgeTeamMembers = Effect.fn("TeamMemberCodexService.purgeTeamMembers")(function* (
    teamId: TeamId,
  ) {
    yield* bumpTeamPurgeEpoch(teamId);
    const flowsToClose = yield* Ref.modify(activeFlowsRef, (current) => {
      const matching: Array<ActiveLoginFlow> = [];
      const next = new Map(current);
      for (const [k, flow] of current) {
        if (flow.teamId === teamId) {
          matching.push(flow);
          next.delete(k);
        }
      }
      return [matching, next] as const;
    });
    for (const flow of flowsToClose) {
      yield* closeFlowResources(flow);
    }
    const failedPaths: Array<string> = [];
    const failedMemberDirs = new Set<string>();
    let memberDirReadFailed = false;
    let localDirFailed = false;
    let automationDirFailed = false;

    const memberTeamDir = yield* Effect.try({
      try: () => {
        const profilesRoot = NodePath.resolve(config.stateDir, TEAM_MEMBER_PROFILES_DIRNAME);
        const safeTeam = assertSafePathSegment("teamId", teamId);
        return assertContainedPath(profilesRoot, NodePath.join(profilesRoot, safeTeam));
      },
      catch: (cause) =>
        new TeamMemberCodexError({
          operation: "purgeTeamMembers",
          detail: "Invalid team identifier for isolated Codex profile.",
          cause,
        }),
    });
    yield* Effect.tryPromise({
      try: async () => {
        const entries = await NodeFSP.readdir(memberTeamDir, { withFileTypes: true }).catch(
          (err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") {
              memberDirReadFailed = true;
              failedPaths.push(memberTeamDir);
            }
            return [];
          },
        );
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const codexDir = NodePath.join(memberTeamDir, entry.name, CODEX_DIRNAME);
          try {
            await NodeFSP.rm(codexDir, { recursive: true, force: true });
          } catch {
            failedPaths.push(codexDir);
            if (entry.name === LOCAL_BINDING_MEMBER_ID) {
              localDirFailed = true;
            } else {
              failedMemberDirs.add(entry.name);
            }
          }
        }
      },
      catch: (cause) =>
        new TeamMemberCodexError({
          operation: "purgeTeamMembers",
          detail: "Could not enumerate isolated member Codex profiles.",
          cause,
        }),
    });

    const automationCodexDir = yield* Effect.try({
      try: () => {
        const profilesRoot = NodePath.resolve(config.stateDir, TEAM_AUTOMATION_PROFILES_DIRNAME);
        const safeTeam = assertSafePathSegment("teamId", teamId);
        return assertContainedPath(
          profilesRoot,
          NodePath.join(profilesRoot, safeTeam, CODEX_DIRNAME),
        );
      },
      catch: (cause) =>
        new TeamMemberCodexError({
          operation: "purgeTeamMembers",
          detail: "Invalid team identifier for isolated Codex profile.",
          cause,
        }),
    });
    yield* Effect.tryPromise({
      try: async () => {
        const exists = await NodeFSP.lstat(automationCodexDir).then(
          () => true,
          (err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT") return false;
            throw err;
          },
        );
        if (exists) {
          await NodeFSP.rm(automationCodexDir, { recursive: true, force: true });
        }
      },
      catch: () => {
        automationDirFailed = true;
        failedPaths.push(automationCodexDir);
        return undefined;
      },
    }).pipe(Effect.ignore);

    if (!memberDirReadFailed) {
      if (failedMemberDirs.size === 0) {
        yield* sql`DELETE FROM team_member_codex_auth WHERE team_id = ${teamId}`.pipe(
          Effect.asVoid,
          Effect.ignore,
        );
      } else {
        const rows = yield* sql<{ readonly member_id: string }>`
          SELECT member_id FROM team_member_codex_auth WHERE team_id = ${teamId}
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly member_id: string }>));
        for (const row of rows) {
          if (!failedMemberDirs.has(row.member_id)) {
            yield* deleteAuthRow(teamId, row.member_id as TeamMemberId);
          }
        }
      }
      if (!localDirFailed) {
        yield* sql`DELETE FROM team_local_codex_auth WHERE team_id = ${teamId}`.pipe(
          Effect.asVoid,
          Effect.ignore,
        );
      }
    }
    if (!automationDirFailed) {
      yield* sql`DELETE FROM team_automation_codex_auth WHERE team_id = ${teamId}`.pipe(
        Effect.asVoid,
        Effect.ignore,
      );
    }
    yield* bumpAuthGeneration({ teamId, memberId: "*" });
    if (failedPaths.length > 0) {
      return yield* new TeamMemberCodexError({
        operation: "purgeTeamMembers",
        detail: `Could not remove isolated Codex credentials at ${failedPaths.join(", ")}.`,
      });
    }
  });

  const prepareMemberCodexHomeForTurn = Effect.fn(
    "TeamMemberCodexService.prepareMemberCodexHomeForTurn",
  )(function* (input: {
    readonly teamId: TeamId;
    readonly memberId: TeamMemberId;
  }): Effect.fn.Return<{ readonly codexHome: string }, TeamMemberCodexError> {
    const codexHome = yield* resolveMemberCodexHomeEffect(
      "prepareTurn",
      input.teamId,
      input.memberId,
    );
    const status = yield* getMemberCodexStatus(input.teamId, input.memberId);
    if (status === null || !status.connected) {
      return yield* new TeamMemberCodexError({
        operation: "prepareTurn",
        detail:
          "Connect your own organization ChatGPT account in Team Settings → Providers before using Codex.",
      });
    }
    yield* materializeAssetsIntoCodexHome(input.teamId, codexHome);
    return { codexHome };
  });

  const prepareAutomationCodexHomeForTurn = Effect.fn(
    "TeamMemberCodexService.prepareAutomationCodexHomeForTurn",
  )(function* (input: {
    readonly teamId: TeamId;
  }): Effect.fn.Return<{ readonly codexHome: string }, TeamMemberCodexError> {
    const codexHome = yield* resolveAutomationCodexHomeEffect(
      "prepareAutomationTurn",
      input.teamId,
    );
    const status = yield* getAutomationCodexStatus(input.teamId);
    if (status === null || !status.connected) {
      return yield* new TeamMemberCodexError({
        operation: "prepareAutomationTurn",
        detail:
          "Connect a Team Codex account with an organization plan in Team Settings → Providers before running team scheduled tasks on Codex.",
      });
    }
    yield* materializeAssetsIntoCodexHome(input.teamId, codexHome);
    return { codexHome };
  });

  const prepareLocalBindingCodexHomeForTurn = Effect.fn(
    "TeamMemberCodexService.prepareLocalBindingCodexHomeForTurn",
  )(function* (input: {
    readonly teamId: TeamId;
  }): Effect.fn.Return<{ readonly codexHome: string }, TeamMemberCodexError> {
    const codexHome = yield* resolveMemberCodexHomeEffect(
      "prepareLocalBindingTurn",
      input.teamId,
      LOCAL_BINDING_MEMBER_ID,
    );
    const status = yield* getLocalBindingCodexStatus(input.teamId);
    if (status === null || !status.connected) {
      return yield* new TeamMemberCodexError({
        operation: "prepareLocalBindingTurn",
        detail:
          "Connect your own organization ChatGPT account for this device in Team Settings → Providers before using Codex locally.",
      });
    }
    yield* materializeAssetsIntoCodexHome(input.teamId, codexHome, "local-binding");
    return { codexHome };
  });

  const rematerializeConnectedMembersForTeam = Effect.fn(
    "TeamMemberCodexService.rematerializeConnectedMembersForTeam",
  )(function* (teamId: TeamId) {
    const rows = yield* sql<{ readonly member_id: string }>`
      SELECT member_id FROM team_member_codex_auth WHERE team_id = ${teamId}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly member_id: string }>));
    for (const row of rows) {
      const memberId = row.member_id as TeamMemberId;
      const codexHomeOption = yield* Effect.option(
        resolveMemberCodexHomeEffect("rematerializeConnectedMembersForTeam", teamId, memberId),
      );
      if (Option.isNone(codexHomeOption)) {
        continue;
      }
      const codexHome = codexHomeOption.value;
      const inspected = yield* Effect.tryPromise({
        try: () => inspectMemberCodexAuthFile(codexHome),
        catch: () => ({ connected: false, accountLabel: null, planType: null }),
      }).pipe(
        Effect.orElseSucceed((): InspectedCodexAuthFile => ({
          connected: false,
          accountLabel: null,
          planType: null,
        })),
      );
      if (inspected.connected) {
        yield* materializeAssetsIntoCodexHome(teamId, codexHome);
      }
    }
    const automationHomeOption = yield* Effect.option(
      resolveAutomationCodexHomeEffect("rematerializeConnectedMembersForTeam", teamId),
    );
    if (Option.isSome(automationHomeOption)) {
      const inspected = yield* Effect.tryPromise({
        try: () => inspectMemberCodexAuthFile(automationHomeOption.value),
        catch: () => ({ connected: false, accountLabel: null, planType: null }),
      }).pipe(
        Effect.orElseSucceed((): InspectedCodexAuthFile => ({
          connected: false,
          accountLabel: null,
          planType: null,
        })),
      );
      if (inspected.connected) {
        yield* materializeAssetsIntoCodexHome(teamId, automationHomeOption.value);
      }
    }
  });

  const rematerializeLocalBindingForTeam = Effect.fn(
    "TeamMemberCodexService.rematerializeLocalBindingForTeam",
  )(function* (teamId: TeamId) {
    const codexHomeOption = yield* Effect.option(
      resolveMemberCodexHomeEffect(
        "rematerializeLocalBindingForTeam",
        teamId,
        LOCAL_BINDING_MEMBER_ID,
      ),
    );
    if (Option.isNone(codexHomeOption)) return;
    const inspected = yield* Effect.tryPromise({
      try: () => inspectMemberCodexAuthFile(codexHomeOption.value),
      catch: () => ({ connected: false, accountLabel: null, planType: null }),
    }).pipe(
      Effect.orElseSucceed((): InspectedCodexAuthFile => ({
        connected: false,
        accountLabel: null,
        planType: null,
      })),
    );
    if (inspected.connected) {
      yield* materializeAssetsIntoCodexHome(teamId, codexHomeOption.value, "local-binding");
    }
  });

  return TeamMemberCodexService.of({
    resolveMemberCodexHome,
    resolveAutomationCodexHome,
    resolveLocalBindingCodexHome,
    getMemberCodexStatus,
    getAutomationCodexStatus,
    getLocalBindingCodexStatus,
    isMemberCodexConnected,
    isAutomationCodexConnected,
    isLocalBindingCodexConnected,
    startMemberLogin,
    startAutomationLogin,
    startLocalBindingLogin,
    getMemberLoginStatus,
    getAutomationLoginStatus,
    getLocalBindingLoginStatus,
    cancelMemberLogin,
    cancelAutomationLogin,
    cancelLocalBindingLogin,
    disconnectMember,
    disconnectAutomation,
    disconnectLocalBinding,
    purgeTeamMembers,
    prepareMemberCodexHomeForTurn,
    prepareAutomationCodexHomeForTurn,
    prepareLocalBindingCodexHomeForTurn,
    getAuthGeneration,
    subscribeAuthInvalidations,
    invalidateTeamSessions,
    rematerializeConnectedMembersForTeam,
    rematerializeLocalBindingForTeam,
  });
});

export const layer = Layer.effect(TeamMemberCodexService, make);
