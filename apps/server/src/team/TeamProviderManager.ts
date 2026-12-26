import { inspectTeamProviderSecret, writeTeamProviderSecret } from "./TeamProviderSecrets.ts";
import { NonNegativeInt, type ProjectId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import {
  isTeamProviderInstanceId,
  TEAM_SERVER_SESSION_TOKEN_PENDING,
  TeamAssetsDeltaResponse,
  TeamId,
  TeamOperationError,
  isTeamAntigravitySeatInstanceId,
  isTeamMemberCodexInstanceId,
  isTeamProviderInstanceIdForTeam,
  makeTeamAntigravitySeatInstanceId,
  makeTeamMemberCodexInstanceId,
  makeTeamProviderInstanceId,
  parseTeamProviderInstanceId,
  resolveTeamCodexSeatMode,
  type TeamAntigravityLoginStatusResult,
  type TeamMemberCodexLoginMode,
  type TeamMemberCodexLoginStatusResult,
  type TeamMemberId,
  type TeamPreprompt,
  type TeamProvider,
  type TeamSkill,
  type TeamSyncLocalBindingInput,
  type TeamSyncLocalBindingResult,
} from "@t3tools/contracts/team";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses synchronous CSPRNG for ephemeral in-memory Team Server loopback proxy tokens.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import {
  materializeTeamProfileAssets,
  purgeTeamProfileDirectory,
  removeRetiredTeamProfileCredentials,
  renderTeamPrepromptsMarkdown,
  selectTeamPrepromptsForDriver,
} from "./TeamProfileMaterializer.ts";
import { getTeamHarnessProfile } from "./harnessProfiles.ts";

import * as TeamRepository from "./TeamRepository.ts";
import * as TeamAntigravitySeatService from "./TeamAntigravitySeatService.ts";
import * as TeamMemberCodexService from "./TeamMemberCodexService.ts";
import { readRunnerBinding } from "./RunnerBinding.ts";
import { loadRunnerProviders } from "./RunnerProviderCatalog.ts";

export function teamProxySessionEnvironment(token: string) {
  return {
    T3_TEAM_PROXY_TOKEN: token,
    OPENAI_API_KEY: token,
    ANTHROPIC_API_KEY: token,
    GEMINI_API_KEY: token,
    GOOGLE_API_KEY: token,
  };
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const decodeAssetsDeltaResponse = Schema.decodeUnknownEffect(TeamAssetsDeltaResponse);

export class TeamProviderAccessRevokedError extends Schema.TaggedError<TeamProviderAccessRevokedError>()(
  "TeamProviderAccessRevokedError",
  {
    teamId: TeamId,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class TeamProviderIsolationError extends Schema.TaggedError<TeamProviderIsolationError>()(
  "TeamProviderIsolationError",
  {
    teamId: TeamId,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class TeamProviderRemoteOnlyError extends Schema.TaggedError<TeamProviderRemoteOnlyError>()(
  "TeamProviderRemoteOnlyError",
  {
    teamId: TeamId,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

type TeamProviderLookupError =
  | TeamRepository.TeamRepositoryError
  | TeamAssetsRepository.TeamAssetsRepositoryError;

export type TeamProviderTurnGuardError =
  | TeamProviderLookupError
  | TeamProviderAccessRevokedError
  | TeamProviderIsolationError
  | TeamProviderRemoteOnlyError;

export interface TeamTurnPreparationResult {
  readonly teamId: TeamId | null;
  readonly recycleWarmSession: boolean;
  /** `"turn"`-scoped pre-prompts (re-injected on every turn). */
  readonly turnPrepromptText: string;
  /** `"thread"`-scoped pre-prompts for generic/ACP agents on Turn 1 only. */
  readonly genericThreadPrepromptText: string;
}

export interface TeamActiveTurnAuthRecoveryResult {
  readonly handled: boolean;
  readonly revoked: boolean;
  readonly message?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function nextLocalBindingTokenSecretKey(teamId: TeamId): string {
  const safeTeam = teamId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `team-local-binding-token-${safeTeam}-${NodeCrypto.randomUUID()}`;
}

function buildStrippedAmbientEnv(
  driver: ProviderDriverKind,
): Array<{ readonly name: string; readonly value: string; readonly sensitive: boolean }> {
  const base: Array<{
    readonly name: string;
    readonly value: string;
    readonly sensitive: boolean;
  }> = [
    { name: "OPENAI_API_KEY", value: "", sensitive: false },
    { name: "OPENAI_BASE_URL", value: "", sensitive: false },
    { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
    { name: "ANTHROPIC_AUTH_TOKEN", value: "", sensitive: false },
    { name: "ANTHROPIC_BASE_URL", value: "", sensitive: false },
    { name: "GEMINI_API_KEY", value: "", sensitive: false },
    { name: "GOOGLE_API_KEY", value: "", sensitive: false },
    { name: "GOOGLE_GEMINI_BASE_URL", value: "", sensitive: false },
  ];
  for (const name of getTeamHarnessProfile(driver).extraStrippedAmbientEnv ?? []) {
    base.push({ name, value: "", sensitive: false });
  }
  return base;
}

export class TeamProviderManager extends Context.Service<
  TeamProviderManager,
  {
    /** Returns all virtual `team:<teamId>:<providerInstanceId>` configs for ProviderInstanceRegistry. */
    readonly getVirtualProviderConfigs: Effect.Effect<ProviderInstanceConfigMap>;
    /** Emits whenever virtual team provider instances change and should be reconciled. */
    readonly streamVirtualProviderChanges: Stream.Stream<void>;
    /** Emits instance IDs whose materialized skill/pre-prompt catalog refreshed and should re-probe. */
    readonly streamSkillCatalogRefreshes: Stream.Stream<ReadonlyArray<ProviderInstanceId>>;
    /** Re-materializes Team Server virtual providers/assets and notifies registry subscribers. */
    readonly notifyTeamServerAssetsOrProvidersChanged: () => Effect.Effect<void>;
    /** Registers or updates a Team Server binding on a member's local t3server. */
    readonly syncLocalTeamBinding: (
      input: TeamSyncLocalBindingInput,
    ) => Effect.Effect<TeamSyncLocalBindingResult>;
    /** Removes a Team Server binding from a member's local t3server and purges isolated profiles & tokens. */
    readonly removeLocalTeamBinding: (teamId: TeamId) => Effect.Effect<boolean>;
    readonly getLocalCodexStatus: (
      teamId: TeamId,
    ) => Effect.Effect<TeamMemberCodexLoginStatusResult, TeamOperationError>;
    readonly startLocalCodexLogin: (input: {
      readonly teamId: TeamId;
      readonly mode?: TeamMemberCodexLoginMode;
    }) => Effect.Effect<TeamMemberCodexLoginStatusResult, TeamOperationError>;
    readonly cancelLocalCodexLogin: (
      teamId: TeamId,
    ) => Effect.Effect<{ readonly cancelled: boolean }, TeamOperationError>;
    readonly disconnectLocalCodex: (
      teamId: TeamId,
    ) => Effect.Effect<{ readonly disconnected: boolean }, TeamOperationError>;
    readonly getLocalAntigravityStatus: (
      teamId: TeamId,
    ) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamOperationError>;
    readonly startLocalAntigravityLogin: (
      teamId: TeamId,
    ) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamOperationError>;
    readonly submitLocalAntigravityLogin: (input: {
      readonly teamId: TeamId;
      readonly flowId: string;
      readonly response: string;
    }) => Effect.Effect<TeamAntigravityLoginStatusResult, TeamOperationError>;
    readonly cancelLocalAntigravityLogin: (
      teamId: TeamId,
    ) => Effect.Effect<{ readonly cancelled: boolean }, TeamOperationError>;
    readonly disconnectLocalAntigravity: (
      teamId: TeamId,
    ) => Effect.Effect<{ readonly disconnected: boolean }, TeamOperationError>;
    /** Purges materialized workspace profiles for a deleted server-hosted team. */
    readonly purgeTeamWorkspaceProfiles: (input: {
      readonly teamId: TeamId;
      readonly providers: ReadonlyArray<{
        readonly providerInstanceId: ProviderInstanceId;
        readonly driver: ProviderDriverKind;
      }>;
    }) => Effect.Effect<void>;
    /** Fetches `GET /api/team/assets?since=<rev>` delta for a local binding and re-materializes profiles. */
    readonly syncLocalAssetsDelta: (
      teamId: TeamId,
      options?: { readonly targetRevision?: number; readonly forceFull?: boolean },
    ) => Effect.Effect<number, TeamProviderAccessRevokedError>;
    /** Returns the team ID assigned to a project (on Team Server OR via local binding), if any. */
    readonly resolveTeamIdForProject: (input: {
      readonly projectId: ProjectId;
      readonly repoIdentityKey?: string | null;
      readonly repoIdentityKeys?: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<TeamId>, TeamProviderLookupError>;
    readonly resolveProfessionalTeamIdForProject: (input: {
      readonly projectId: ProjectId;
      readonly repoIdentityKey?: string | null;
      readonly repoIdentityKeys?: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<TeamId>, TeamProviderLookupError>;
    readonly resolveProfessionalTeamIdForHost: () => Effect.Effect<
      Option.Option<TeamId>,
      TeamRepository.TeamRepositoryError
    >;
    /** Enforces the strict `team:<T>:*` isolation invariant for any team-assigned project. */
    readonly assertProviderAllowedForProject: (input: {
      readonly projectId: ProjectId;
      readonly repoIdentityKey?: string | null;
      readonly repoIdentityKeys?: ReadonlyArray<string>;
      readonly instanceId: ProviderInstanceId;
      readonly actingMemberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
      readonly isRunnerTurn?: boolean;
    }) => Effect.Effect<
      void,
      TeamProviderLookupError | TeamProviderIsolationError | TeamProviderRemoteOnlyError
    >;
    /** Resolves an isolated per-member `CODEX_HOME` env override for `team:<teamId>:member-codex`. */
    readonly resolveMemberCodexSessionEnvironment: (input: {
      readonly virtualInstanceId: ProviderInstanceId;
      readonly actingMemberId: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
    }) => Effect.Effect<Readonly<Record<string, string>> | null, TeamProviderIsolationError>;
    readonly getMemberCodexAuthGeneration: (input: {
      readonly virtualInstanceId: ProviderInstanceId;
      readonly actingMemberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
    }) => Effect.Effect<number | null>;
    /** Resolves an isolated `GEMINI_HOME` env override for `team:<teamId>:seat-antigravity`. */
    readonly resolveAntigravitySeatSessionEnvironment: (input: {
      readonly virtualInstanceId: ProviderInstanceId;
      readonly actingMemberId: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
    }) => Effect.Effect<
      Readonly<Record<string, string>> | null,
      TeamProviderIsolationError | TeamProviderRemoteOnlyError
    >;
    readonly getAntigravitySeatAuthGeneration: (input: {
      readonly virtualInstanceId: ProviderInstanceId;
      readonly actingMemberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
    }) => Effect.Effect<number | null>;
    /** Resolves connected `GEMINI_HOME` candidates and a change fingerprint for background model catalog discovery on a Team Antigravity seat. */
    readonly resolveAntigravitySeatDiscoveryContext: (
      virtualInstanceId: ProviderInstanceId,
    ) => Effect.Effect<{
      readonly fingerprint: string;
      readonly seatMode: "shared" | "per_member";
      readonly candidates: ReadonlyArray<Readonly<Record<string, string>>>;
    } | null>;
    /** Pre-turn hook: enforces provider isolation, syncs assets, and resolves pre-prompts. */
    readonly prepareForTurn: (input: {
      readonly projectId: ProjectId;
      readonly repoIdentityKey?: string | null;
      readonly repoIdentityKeys?: ReadonlyArray<string>;
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly nativeThreadHasTurns: boolean;
      readonly providerSessionId?: ProviderSessionId;
      readonly actingMemberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
      readonly verifiedRunnerTeam?: TeamId;
    }) => Effect.Effect<TeamTurnPreparationResult, TeamProviderTurnGuardError>;
    /** Returns the persisted `updatedAt` timestamp for a virtual team provider instance, if found. */
    readonly getVirtualProviderUpdatedAt: (
      virtualInstanceId: ProviderInstanceId,
    ) => Effect.Effect<string | null>;
    /** Mints a per-session ephemeral loopback proxy token scoped to `(teamId, providerInstanceId, memberId)` on Team Server hosts. */
    readonly issueInternalProxySessionToken: (input: {
      readonly virtualInstanceId: ProviderInstanceId;
      readonly providerSessionId: ProviderSessionId;
      readonly memberId: TeamMemberId | null;
      readonly runnerAuthorization?: Effect.Effect<boolean>;
    }) => Effect.Effect<Readonly<Record<string, string>> | null>;
    /** Revokes a session's ephemeral loopback proxy token on release. */
    readonly revokeInternalProxySessionToken: (
      providerSessionId: ProviderSessionId,
    ) => Effect.Effect<void>;
    readonly revokeRunnerProxyToken: (
      token: string,
      providerSessionId: ProviderSessionId,
    ) => Effect.Effect<boolean>;
    /** Verifies a per-session ephemeral Team Server loopback proxy token for a specific provider instance. */
    readonly verifyInternalProxyToken: (
      token: string,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<{
      readonly teamId: TeamId;
      readonly sourceInstanceId: ProviderInstanceId;
      readonly memberId: TeamMemberId | null;
      readonly isAutomation: boolean;
      readonly isRunnerTurn?: boolean;
    } | null>;
  }
>()("t3/team/TeamProviderManager") {}

const make = Effect.gen(function* () {
  const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
  const teamRepo = yield* TeamRepository.TeamRepository;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const retired = yield* assetsRepo.listRetiredProviderSecretKeys().pipe(Effect.orDie);
  yield* Effect.forEach(
    retired,
    (key) =>
      Effect.gen(function* () {
        const removed = yield* Effect.result(secrets.remove(key));
        if (removed._tag === "Failure") {
          yield* Effect.logWarning(
            "Retired team provider credentials could not be removed; cleanup will retry on restart.",
          );
          return;
        }
        yield* assetsRepo.forgetRetiredProviderSecretKey(key).pipe(Effect.orDie);
      }),
    { concurrency: 8, discard: true },
  );
  const workspace = yield* teamRepo.getWorkspace().pipe(Effect.orDie);
  if (Option.isSome(workspace)) {
    const providers = yield* assetsRepo.listProviders(workspace.value.id).pipe(Effect.orDie);
    yield* Effect.forEach(
      providers,
      (provider) =>
        Effect.gen(function* () {
          if (provider.secretKey === null) return;
          const secretKey = provider.secretKey;
          const quarantine = Effect.fn("TeamProviderManager.quarantineCredential")(function* () {
            yield* assetsRepo
              .upsertProvider({
                ...provider,
                enabled: false,
                now: DateTime.formatIso(yield* DateTime.now),
              })
              .pipe(Effect.orDie);
            yield* Effect.logWarning(
              "Team API credential cleanup failed; provider disabled and cleanup will retry on restart.",
            );
          });
          const read = yield* Effect.result(inspectTeamProviderSecret(secrets, secretKey));
          if (read._tag === "Failure") {
            yield* quarantine();
            return;
          }
          const { secret, needsCanonicalRewrite } = read.success;
          const trimmedApiKey = secret?.apiKey?.trim();
          if (!trimmedApiKey) {
            const removed = yield* Effect.result(secrets.remove(secretKey));
            yield* assetsRepo
              .upsertProvider({
                ...provider,
                enabled: false,
                secretKey: removed._tag === "Success" ? null : secretKey,
                now: DateTime.formatIso(yield* DateTime.now),
              })
              .pipe(Effect.orDie);
            if (removed._tag === "Failure")
              yield* Effect.logWarning(
                "Invalid team API credential cleanup failed; retrying on restart.",
              );
            return;
          }
          if (!needsCanonicalRewrite) return;
          const written = yield* Effect.result(
            writeTeamProviderSecret(secrets, secretKey, {
              apiKey: trimmedApiKey,
            }),
          );
          if (written._tag === "Failure") yield* quarantine();
        }),
      { concurrency: 8, discard: true },
    );
  }
  const config = yield* ServerConfig.ServerConfig;
  const memberCodexServiceOption = yield* Effect.serviceOption(
    TeamMemberCodexService.TeamMemberCodexService,
  );
  const antigravitySeatServiceOption = yield* Effect.serviceOption(
    TeamAntigravitySeatService.TeamAntigravitySeatService,
  );
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const retiredProfiles = yield* assetsRepo.listRetiredProviderProfiles().pipe(Effect.orDie);
  yield* Effect.forEach(
    retiredProfiles,
    (profile) =>
      Effect.gen(function* () {
        const removed = yield* Effect.result(
          removeRetiredTeamProfileCredentials({
            stateDir: config.stateDir,
            teamId: profile.teamId,
            driver: profile.driver,
            virtualInstanceId: makeTeamProviderInstanceId(
              profile.teamId,
              profile.providerInstanceId,
            ),
          }),
        );
        if (removed._tag === "Failure") {
          yield* Effect.logWarning(
            "Retired team profile credential cleanup failed; retrying on next startup.",
          );
          return;
        }
        yield* assetsRepo.forgetRetiredProviderProfile(profile).pipe(Effect.orDie);
      }),
    { concurrency: 8, discard: true },
  );

  const virtualChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<void>(),
    PubSub.shutdown,
  );
  if (Option.isSome(antigravitySeatServiceOption)) {
    yield* antigravitySeatServiceOption.value.streamInvalidations.pipe(
      Stream.runForEach(() => PubSub.publish(virtualChangesPubSub, undefined).pipe(Effect.asVoid)),
      Effect.ignoreCause,
      Effect.forkScoped,
    );
  }
  if (Option.isSome(memberCodexServiceOption)) {
    yield* memberCodexServiceOption.value.subscribeAuthInvalidations().pipe(
      Stream.runForEach(() => PubSub.publish(virtualChangesPubSub, undefined).pipe(Effect.asVoid)),
      Effect.ignoreCause,
      Effect.forkScoped,
    );
  }
  const skillRefreshPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<ProviderInstanceId>>(),
    PubSub.shutdown,
  );

  interface InternalProxySessionTokenRecord {
    readonly teamId: TeamId;
    readonly sourceInstanceId: ProviderInstanceId;
    readonly memberId: TeamMemberId | null;
    readonly isAutomation: boolean;
    readonly providerSessionId: ProviderSessionId;
    readonly runnerAuthorization?: Effect.Effect<boolean>;
  }
  const internalProxySessionTokensRef = yield* Ref.make<
    ReadonlyMap<string, InternalProxySessionTokenRecord>
  >(new Map());

  const readLocalBindingToken = (_teamId: TeamId, secretKey: string | null) =>
    secretKey === null
      ? Effect.succeed(null)
      : secrets.get(secretKey).pipe(
          Effect.map((opt) => (Option.isSome(opt) ? textDecoder.decode(opt.value) : null)),
          Effect.orElseSucceed(() => null),
        );

  const localBindingLocks = new Map<TeamId, Semaphore.Semaphore>();
  const getLocalBindingLock = (teamId: TeamId): Semaphore.Semaphore => {
    let lock = localBindingLocks.get(teamId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      localBindingLocks.set(teamId, lock);
    }
    return lock;
  };

  const purgeRevokedLocalTeam = Effect.fn("TeamProviderManager.purgeRevokedLocalTeam")(function* (
    teamId: TeamId,
  ) {
    const bindingOpt = yield* assetsRepo
      .getLocalBinding(teamId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(bindingOpt)) return;
    const binding = bindingOpt.value;
    for (const provider of binding.providers) {
      yield* purgeTeamProfileDirectory({
        stateDir: config.stateDir,
        teamId,
        virtualInstanceId: makeTeamProviderInstanceId(teamId, provider.providerInstanceId),
        driver: provider.driver,
      }).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
    }
    if (Option.isSome(memberCodexServiceOption)) {
      yield* memberCodexServiceOption.value.disconnectLocalBinding({ teamId }).pipe(Effect.ignore);
    }
    if (Option.isSome(antigravitySeatServiceOption)) {
      yield* antigravitySeatServiceOption.value
        .disconnectLocalBinding({ teamId })
        .pipe(Effect.ignore);
    }
  });

  const buildVirtualConfigForProvider = Effect.fn(
    "TeamProviderManager.buildVirtualConfigForProvider",
  )(function* (input: {
    readonly teamId: TeamId;
    readonly teamName: string;
    readonly provider: TeamProvider;
    readonly mode:
      | { readonly kind: "team-server"; readonly secretKey: string | null }
      | { readonly kind: "attached-runner"; readonly teamServerUrl: string }
      | {
          readonly kind: "local-binding";
          readonly teamServerUrl: string;
          readonly memberToken: string | null;
        };
    readonly skills: ReadonlyArray<TeamSkill>;
    readonly preprompts: ReadonlyArray<TeamPreprompt>;
    readonly assetsRevision: number;
  }): Effect.fn.Return<{
    readonly virtualInstanceId: ProviderInstanceId;
    readonly config: ProviderInstanceConfig;
  } | null> {
    const { teamId, provider } = input;
    if (!provider.enabled) return null;
    // On a local environment, remote-only providers cannot execute locally.
    if (input.mode.kind === "local-binding" && provider.deliveryStrategy === "remote-only") {
      return null;
    }

    const virtualInstanceId = makeTeamProviderInstanceId(teamId, provider.providerInstanceId);
    const profilePaths = yield* materializeTeamProfileAssets({
      stateDir: config.stateDir,
      teamId,
      virtualInstanceId,
      driver: provider.driver,
      skills: input.skills,
      preprompts: input.preprompts,
      revision: input.assetsRevision,
    }).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const envVars: Array<{
      readonly name: string;
      readonly value: string;
      readonly sensitive: boolean;
    }> = [...buildStrippedAmbientEnv(provider.driver)];

    const harnessSpec = getTeamHarnessProfile(provider.driver);
    const baseConfig: Record<string, unknown> = { ...provider.config, enabled: true };

    if (harnessSpec.setsHomePathConfig) {
      baseConfig.homePath = profilePaths.profileDir;
    }
    envVars.push({
      name: harnessSpec.profileEnvVar,
      value: profilePaths.profileDir,
      sensitive: false,
    });
    if (harnessSpec.extraProfileEnv !== undefined) {
      for (const [name, value] of Object.entries(harnessSpec.extraProfileEnv)) {
        envVars.push({ name, value, sensitive: false });
      }
    }

    if (harnessSpec.setsTeamSkillsDirEnv) {
      envVars.push({
        name: "T3_TEAM_SKILLS_DIR",
        value: profilePaths.skillsDir,
        sensitive: false,
      });
    }

    if (provider.deliveryStrategy === "proxy") {
      let proxyBase: string | null = null;
      let proxyToken = "";
      if (input.mode.kind === "local-binding") {
        proxyBase = `${input.mode.teamServerUrl.replace(/\/+$/, "")}/api/team/provider-proxy/${encodeURIComponent(provider.providerInstanceId)}`;
        proxyToken = input.mode.memberToken ?? "";
      } else if (input.mode.kind === "attached-runner") {
        proxyBase = `${input.mode.teamServerUrl}/api/team/provider-proxy/${encodeURIComponent(provider.providerInstanceId)}`;
        proxyToken = TEAM_SERVER_SESSION_TOKEN_PENDING;
      } else if (provider.upstreamBaseUrl) {
        // Route Team Server turns through the local Team Server proxy endpoint.
        // The non-secret placeholder here is replaced per-session at ProviderSessionManager.open()
        // via ProviderSessionEnvironmentOverride with an ephemeral token bound to (team, provider, member, session).
        const localOrigin = resolveLocalOrigin(config.host, config.port).replace(/\/+$/, "");
        proxyBase = `${localOrigin}/api/team/provider-proxy/${encodeURIComponent(provider.providerInstanceId)}`;
        proxyToken = TEAM_SERVER_SESSION_TOKEN_PENDING;
      }
      if (proxyBase !== null) {
        envVars.push(
          { name: "T3_TEAM_PROXY_URL", value: proxyBase, sensitive: false },
          { name: "T3_TEAM_PROXY_TOKEN", value: proxyToken, sensitive: true },
          { name: "OPENAI_BASE_URL", value: proxyBase, sensitive: false },
          { name: "OPENAI_API_KEY", value: proxyToken, sensitive: true },
          { name: "ANTHROPIC_BASE_URL", value: proxyBase, sensitive: false },
          { name: "ANTHROPIC_API_KEY", value: proxyToken, sensitive: true },
          { name: "GOOGLE_GEMINI_BASE_URL", value: proxyBase, sensitive: false },
          { name: "GEMINI_API_KEY", value: proxyToken, sensitive: true },
          { name: "GOOGLE_API_KEY", value: proxyToken, sensitive: true },
        );
        if (harnessSpec.proxyConfigMode === "gemini-api-key") {
          baseConfig.authMethod = "gemini-api-key";
          baseConfig.apiKey = proxyToken;
        }
      }
    }

    const displayName =
      provider.displayName ?? `${input.teamName} · ${provider.providerInstanceId}`;
    // Deduplicate env vars (later provider-specific values override stripped ambient defaults).
    const dedupedEnv = new Map<
      string,
      { readonly name: string; readonly value: string; readonly sensitive: boolean }
    >();
    for (const entry of envVars) {
      dedupedEnv.set(entry.name, entry);
    }
    const instanceConfig: ProviderInstanceConfig = {
      driver: provider.driver,
      displayName,
      enabled: true,
      environment: [...dedupedEnv.values()],
      config: baseConfig,
    };
    return { virtualInstanceId, config: instanceConfig };
  });

  const getVirtualProviderConfigs = Effect.fn("TeamProviderManager.getVirtualProviderConfigs")(
    function* (): Effect.fn.Return<ProviderInstanceConfigMap> {
      const result: Record<string, ProviderInstanceConfig> = {};

      // 1. Virtual providers for a Team Server workspace hosted locally on this process.
      const workspaceOpt = yield* teamRepo
        .getWorkspace()
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(workspaceOpt)) {
        const team = workspaceOpt.value;
        if (team.teamType === "personal") return result as ProviderInstanceConfigMap;
        const [providers, skills, preprompts, assetsRevision] = yield* Effect.all([
          assetsRepo.listProviders(team.id).pipe(Effect.orElseSucceed(() => [])),
          assetsRepo.listSkills(team.id).pipe(Effect.orElseSucceed(() => [])),
          assetsRepo.listPreprompts(team.id).pipe(Effect.orElseSucceed(() => [])),
          assetsRepo.getAssetsRevision(team.id).pipe(Effect.orElseSucceed(() => 0)),
        ]);
        const builtProviders = yield* Effect.forEach(
          providers,
          (stored) =>
            buildVirtualConfigForProvider({
              teamId: team.id,
              teamName: team.name,
              provider: TeamAssetsRepository.stripProviderSecretKey(stored),
              mode: { kind: "team-server", secretKey: stored.secretKey },
              skills,
              preprompts,
              assetsRevision,
            }),
          { concurrency: 8 },
        );
        for (const built of builtProviders) {
          if (built !== null) {
            result[built.virtualInstanceId] = built.config;
          }
        }
        const codexSeatMode = resolveTeamCodexSeatMode(team);
        if (codexSeatMode !== "disabled" && config.teamHubOnly !== true) {
          const sharedCodexConnected =
            codexSeatMode === "shared" && Option.isSome(memberCodexServiceOption)
              ? yield* memberCodexServiceOption.value
                  .isAutomationCodexConnected(team.id)
                  .pipe(Effect.orElseSucceed(() => false))
              : false;
          if (codexSeatMode === "per_member" || sharedCodexConnected) {
            const memberCodexId = makeTeamMemberCodexInstanceId(team.id);
            const codexDriver = ProviderDriverKind.make("codex");
            const profilePaths = yield* materializeTeamProfileAssets({
              stateDir: config.stateDir,
              teamId: team.id,
              virtualInstanceId: memberCodexId,
              driver: codexDriver,
              skills,
              preprompts,
              revision: assetsRevision,
            }).pipe(
              Effect.provideService(Digest.Digest, digest),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            const dedupedEnv = new Map<
              string,
              { readonly name: string; readonly value: string; readonly sensitive: boolean }
            >();
            for (const entry of buildStrippedAmbientEnv(codexDriver)) {
              dedupedEnv.set(entry.name, entry);
            }
            dedupedEnv.set("CODEX_HOME", {
              name: "CODEX_HOME",
              value: profilePaths.profileDir,
              sensitive: false,
            });
            result[memberCodexId] = {
              driver: codexDriver,
              displayName:
                codexSeatMode === "shared"
                  ? `${team.name} · Codex (Shared Seat)`
                  : `${team.name} · Codex (Personal ChatGPT)`,
              enabled: true,
              environment: [...dedupedEnv.values()],
              config: {
                enabled: true,
                homePath: profilePaths.profileDir,
              },
            };
          }
        }
        const antigravitySeatMode = team.antigravitySeatMode ?? "disabled";
        if (antigravitySeatMode !== "disabled" && config.teamHubOnly !== true) {
          const seatAntigravityId = makeTeamAntigravitySeatInstanceId(team.id);
          const antigravityDriver = ProviderDriverKind.make("antigravity");
          const antigravityHarness = getTeamHarnessProfile(antigravityDriver);
          const seatGeminiHome =
            antigravitySeatMode === "shared" && Option.isSome(antigravitySeatServiceOption)
              ? yield* antigravitySeatServiceOption.value
                  .rematerializeSharedProfile({
                    teamId: team.id,
                    skills,
                    preprompts,
                    assetsRevision,
                  })
                  .pipe(
                    Effect.orElseSucceed(() =>
                      antigravitySeatServiceOption.value.resolveSharedAntigravityHome(team.id),
                    ),
                  )
              : (yield* materializeTeamProfileAssets({
                  stateDir: config.stateDir,
                  teamId: team.id,
                  virtualInstanceId: seatAntigravityId,
                  driver: antigravityDriver,
                  skills,
                  preprompts,
                  revision: assetsRevision,
                }).pipe(
                  Effect.provideService(Digest.Digest, digest),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )).profileDir;
          const dedupedEnv = new Map<
            string,
            { readonly name: string; readonly value: string; readonly sensitive: boolean }
          >();
          for (const entry of buildStrippedAmbientEnv(antigravityDriver)) {
            dedupedEnv.set(entry.name, entry);
          }
          dedupedEnv.set("GEMINI_HOME", {
            name: "GEMINI_HOME",
            value: seatGeminiHome,
            sensitive: false,
          });
          const seatAuthMethod = team.antigravityAuthMethod ?? "oauth-personal";
          if (antigravityHarness.extraProfileEnv !== undefined) {
            for (const [name, value] of Object.entries(antigravityHarness.extraProfileEnv)) {
              if (name === "SSH_CONNECTION" && seatAuthMethod === "oauth-business") {
                continue;
              }
              dedupedEnv.set(name, { name, value, sensitive: false });
            }
          }
          result[seatAntigravityId] = {
            driver: antigravityDriver,
            displayName:
              antigravitySeatMode === "shared"
                ? `${team.name} · Antigravity (Shared Seat)`
                : `${team.name} · Antigravity (Member Seat)`,
            enabled: true,
            environment: [...dedupedEnv.values()],
            config: {
              enabled: true,
              authMethod: team.antigravityAuthMethod ?? "oauth-personal",
              ...(team.antigravityGcpProject ? { gcpProject: team.antigravityGcpProject } : {}),
              ...(team.antigravityGcpLocation ? { gcpLocation: team.antigravityGcpLocation } : {}),
            },
          };
        }
        // Team Server hosts never also load local bindings synced from remote Team Servers.
        return result as ProviderInstanceConfigMap;
      }

      // 2. Virtual providers synced from remote Team Servers onto this local t3server.
      const bindings = yield* assetsRepo.listLocalBindings().pipe(Effect.orElseSucceed(() => []));
      const localProviderBuildSemaphore = yield* Semaphore.make(8);
      const bindingEntries = yield* Effect.forEach(
        bindings,
        (binding) =>
          Effect.gen(function* () {
            if (binding.teamType === "personal") {
              return [] as Array<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
            }
            const entries: Array<readonly [ProviderInstanceId, ProviderInstanceConfig]> = [];
            const memberToken = yield* readLocalBindingToken(
              binding.teamId,
              binding.tokenSecretKey,
            );
            const builtProviders = yield* Effect.forEach(
              binding.providers,
              (provider) =>
                localProviderBuildSemaphore.withPermits(1)(
                  buildVirtualConfigForProvider({
                    teamId: binding.teamId,
                    teamName: binding.teamName,
                    provider,
                    mode: {
                      kind: "local-binding",
                      teamServerUrl: binding.teamServerUrl,
                      memberToken,
                    },
                    skills: binding.skills,
                    preprompts: binding.preprompts,
                    assetsRevision: binding.assetsRevision,
                  }),
                ),
              { concurrency: "unbounded" },
            );
            for (const built of builtProviders) {
              if (built !== null) {
                entries.push([built.virtualInstanceId, built.config]);
              }
            }
            if (binding.allowMemberCodexLogin === true && Option.isSome(memberCodexServiceOption)) {
              const connected = yield* memberCodexServiceOption.value
                .isLocalBindingCodexConnected(binding.teamId)
                .pipe(Effect.orElseSucceed(() => false));
              if (connected) {
                yield* memberCodexServiceOption.value
                  .rematerializeLocalBindingForTeam(binding.teamId)
                  .pipe(Effect.ignore);
                const memberCodexId = makeTeamMemberCodexInstanceId(binding.teamId);
                const codexDriver = ProviderDriverKind.make("codex");
                const localCodexHome = memberCodexServiceOption.value.resolveLocalBindingCodexHome(
                  binding.teamId,
                );
                const dedupedEnv = new Map<
                  string,
                  { readonly name: string; readonly value: string; readonly sensitive: boolean }
                >();
                for (const entry of buildStrippedAmbientEnv(codexDriver)) {
                  dedupedEnv.set(entry.name, entry);
                }
                dedupedEnv.set("CODEX_HOME", {
                  name: "CODEX_HOME",
                  value: localCodexHome,
                  sensitive: false,
                });
                entries.push([
                  memberCodexId,
                  {
                    driver: codexDriver,
                    displayName: `${binding.teamName} · Codex (ChatGPT Enterprise)`,
                    enabled: true,
                    environment: [...dedupedEnv.values()],
                    config: {
                      enabled: true,
                      homePath: localCodexHome,
                    },
                  },
                ]);
              }
            }
            if (
              binding.antigravitySeatMode === "per_member" &&
              Option.isSome(antigravitySeatServiceOption)
            ) {
              const connected = yield* antigravitySeatServiceOption.value
                .isLocalBindingAntigravityConnected(binding.teamId)
                .pipe(Effect.orElseSucceed(() => false));
              if (connected) {
                yield* antigravitySeatServiceOption.value
                  .rematerializeLocalBindingForTeam(binding.teamId)
                  .pipe(Effect.ignore);
                const seatAntigravityId = makeTeamAntigravitySeatInstanceId(binding.teamId);
                const antigravityDriver = ProviderDriverKind.make("antigravity");
                const antigravityHarness = getTeamHarnessProfile(antigravityDriver);
                const localGeminiHome =
                  antigravitySeatServiceOption.value.resolveLocalBindingAntigravityHome(
                    binding.teamId,
                  );
                const dedupedEnv = new Map<
                  string,
                  { readonly name: string; readonly value: string; readonly sensitive: boolean }
                >();
                for (const entry of buildStrippedAmbientEnv(antigravityDriver)) {
                  dedupedEnv.set(entry.name, entry);
                }
                dedupedEnv.set("GEMINI_HOME", {
                  name: "GEMINI_HOME",
                  value: localGeminiHome,
                  sensitive: false,
                });
                const localAuthMethod = binding.antigravityAuthMethod ?? "oauth-personal";
                if (antigravityHarness.extraProfileEnv !== undefined) {
                  for (const [name, value] of Object.entries(antigravityHarness.extraProfileEnv)) {
                    if (name === "SSH_CONNECTION" && localAuthMethod === "oauth-business") {
                      continue;
                    }
                    dedupedEnv.set(name, { name, value, sensitive: false });
                  }
                }
                entries.push([
                  seatAntigravityId,
                  {
                    driver: antigravityDriver,
                    displayName: `${binding.teamName} · Antigravity (Member Seat)`,
                    enabled: true,
                    environment: [...dedupedEnv.values()],
                    config: {
                      enabled: true,
                      authMethod: binding.antigravityAuthMethod ?? "oauth-personal",
                      ...(binding.antigravityGcpProject
                        ? { gcpProject: binding.antigravityGcpProject }
                        : {}),
                      ...(binding.antigravityGcpLocation
                        ? { gcpLocation: binding.antigravityGcpLocation }
                        : {}),
                    },
                  },
                ]);
              }
            }
            return entries;
          }),
        { concurrency: 8 },
      );
      for (const entries of bindingEntries) {
        for (const [virtualInstanceId, instanceConfig] of entries) {
          result[virtualInstanceId] = instanceConfig;
        }
      }

      const runnerBundles = yield* configuredRunnerProviders();
      const builtRunnerProviders = yield* Effect.forEach(
        runnerBundles,
        (bundle) =>
          buildVirtualConfigForProvider({
            ...bundle,
            teamId: bundle.provider.teamId,
            mode: { kind: "attached-runner", teamServerUrl: bundle.teamServerUrl },
          }),
        { concurrency: 8 },
      );
      for (const built of builtRunnerProviders) {
        if (built !== null) result[built.virtualInstanceId] = built.config;
      }

      return result as ProviderInstanceConfigMap;
    },
  );

  const configuredRunnerProviders = Effect.fn("TeamProviderManager.configuredRunnerProviders")(
    function* () {
      const binding = yield* readRunnerBinding(secrets).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(binding)) return [];
      const bundles = yield* loadRunnerProviders(secrets).pipe(Effect.orElseSucceed(() => []));
      return bundles
        .filter(
          (bundle) => bundle.provider.teamId === binding.value.teamId && bundle.provider.enabled,
        )
        .map((bundle) => ({ ...bundle, teamServerUrl: binding.value.teamServerUrl }));
    },
  );

  const syncLocalAssetsDelta = Effect.fn("TeamProviderManager.syncLocalAssetsDelta")(function* (
    teamId: TeamId,
    options?: {
      readonly targetRevision?: number;
      readonly forceFull?: boolean;
      readonly holdingLocalBindingLock?: boolean;
    },
  ): Effect.fn.Return<number, TeamProviderAccessRevokedError> {
    const bindingOpt = yield* assetsRepo
      .getLocalBinding(teamId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(bindingOpt)) return 0;
    const binding = bindingOpt.value;
    if (binding.teamType === "personal") return 0;
    if (
      options?.forceFull !== true &&
      options?.targetRevision !== undefined &&
      binding.assetsRevision >= options.targetRevision
    ) {
      return binding.assetsRevision;
    }

    const memberToken = yield* readLocalBindingToken(teamId, binding.tokenSecretKey);
    if (!memberToken) {
      return binding.assetsRevision;
    }

    const since = options?.forceFull === true ? 0 : binding.assetsRevision;
    const baseUrl = binding.teamServerUrl.replace(/\/+$/, "");
    const assetsUrl = `${baseUrl}/api/team/assets?since=${since}`;
    const response = yield* httpClient
      .execute(HttpClientRequest.get(assetsUrl).pipe(HttpClientRequest.bearerToken(memberToken)))
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      );
    if (response === null) {
      // Offline laptop fallback: keep cached materialized assets without blocking turn start.
      return binding.assetsRevision;
    }
    if (response.status === 403) {
      const checkAndPurge = Effect.gen(function* () {
        const latestBindingOpt = yield* assetsRepo
          .getLocalBinding(teamId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(latestBindingOpt) ||
          latestBindingOpt.value.tokenSecretKey !== binding.tokenSecretKey
        ) {
          return {
            purged: false as const,
            revision: Option.isSome(latestBindingOpt) ? latestBindingOpt.value.assetsRevision : 0,
          };
        }
        yield* purgeRevokedLocalTeam(teamId);
        return { purged: true as const, revision: 0 };
      });
      const outcome =
        options?.holdingLocalBindingLock === true
          ? yield* checkAndPurge
          : yield* getLocalBindingLock(teamId).withPermits(1)(checkAndPurge);
      if (!outcome.purged) {
        return outcome.revision;
      }
      return yield* new TeamProviderAccessRevokedError({
        teamId,
        instanceId: ProviderInstanceId.make(`team:${teamId}:revoked`),
        detail: `Your access to team "${binding.teamName}" has been revoked.`,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return binding.assetsRevision;
    }
    const deltaOpt = yield* response.json.pipe(
      Effect.flatMap(decodeAssetsDeltaResponse),
      Effect.option,
    );
    if (Option.isNone(deltaOpt)) {
      return binding.assetsRevision;
    }
    const delta = deltaOpt.value;

    let nextSkills: ReadonlyArray<TeamSkill>;
    let nextPreprompts: ReadonlyArray<TeamPreprompt>;
    if (delta.fullSync) {
      nextSkills = delta.skills;
      nextPreprompts = delta.preprompts;
    } else {
      const deletedSkills = new Set<string>(delta.deletedSkillIds);
      const skillMap = new Map<string, TeamSkill>(
        binding.skills
          .filter((skill) => !deletedSkills.has(skill.id))
          .map((skill) => [skill.id, skill] as const),
      );
      for (const skill of delta.skills) {
        skillMap.set(skill.id, skill);
      }
      nextSkills = [...skillMap.values()];

      const deletedPreprompts = new Set<string>(delta.deletedPrepromptIds);
      const prepromptMap = new Map<string, TeamPreprompt>(
        binding.preprompts
          .filter((item) => !deletedPreprompts.has(item.id))
          .map((item) => [item.id, item] as const),
      );
      for (const item of delta.preprompts) {
        prepromptMap.set(item.id, item);
      }
      nextPreprompts = [...prepromptMap.values()];
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* assetsRepo
      .updateLocalBindingAssets({
        teamId,
        skills: nextSkills,
        preprompts: nextPreprompts,
        assetsRevision: delta.revision,
        updatedAt: nowIso,
      })
      .pipe(Effect.ignore);

    const refreshedIds: Array<ProviderInstanceId> = [];
    for (const provider of binding.providers) {
      if (!provider.enabled || provider.deliveryStrategy === "remote-only") continue;
      const virtualId = makeTeamProviderInstanceId(teamId, provider.providerInstanceId);
      yield* materializeTeamProfileAssets({
        stateDir: config.stateDir,
        teamId,
        virtualInstanceId: virtualId,
        driver: provider.driver,
        skills: nextSkills,
        preprompts: nextPreprompts,
        revision: delta.revision,
      }).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      refreshedIds.push(virtualId);
    }

    if (binding.allowMemberCodexLogin === true && Option.isSome(memberCodexServiceOption)) {
      const localConnected = yield* memberCodexServiceOption.value
        .isLocalBindingCodexConnected(teamId)
        .pipe(Effect.orElseSucceed(() => false));
      if (localConnected) {
        yield* memberCodexServiceOption.value
          .rematerializeLocalBindingForTeam(teamId)
          .pipe(Effect.ignore);
        refreshedIds.push(makeTeamMemberCodexInstanceId(teamId));
      }
    }
    if (
      binding.antigravitySeatMode === "per_member" &&
      Option.isSome(antigravitySeatServiceOption)
    ) {
      const localAgyConnected = yield* antigravitySeatServiceOption.value
        .isLocalBindingAntigravityConnected(teamId)
        .pipe(Effect.orElseSucceed(() => false));
      if (localAgyConnected) {
        yield* antigravitySeatServiceOption.value
          .rematerializeLocalBindingForTeam(teamId)
          .pipe(Effect.ignore);
        refreshedIds.push(makeTeamAntigravitySeatInstanceId(teamId));
      }
    }

    if (refreshedIds.length > 0) {
      yield* PubSub.publish(skillRefreshPubSub, refreshedIds);
    }
    return delta.revision;
  });

  const resolveTeamIdForProject = Effect.fn("TeamProviderManager.resolveTeamIdForProject")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly repoIdentityKey?: string | null;
      readonly repoIdentityKeys?: ReadonlyArray<string>;
    }): Effect.fn.Return<Option.Option<TeamId>, TeamProviderLookupError> {
      const candidateKeys = new Set<string>();
      if (input.repoIdentityKey) candidateKeys.add(input.repoIdentityKey);
      for (const key of input.repoIdentityKeys ?? []) {
        if (key.length > 0) candidateKeys.add(key);
      }
      const workspaceOpt = yield* teamRepo.getWorkspace();
      if (Option.isSome(workspaceOpt)) {
        const direct = yield* teamRepo.getProjectAssignment(input.projectId);
        if (Option.isSome(direct)) {
          return Option.some(direct.value.teamId);
        }
        if (candidateKeys.size > 0) {
          const allAssignments = yield* teamRepo.listProjectAssignments(workspaceOpt.value.id);
          const byRepo = allAssignments.find(
            (assignment) =>
              assignment.repoIdentityKey !== null && candidateKeys.has(assignment.repoIdentityKey),
          );
          if (byRepo !== undefined) {
            return Option.some(byRepo.teamId);
          }
        }
        // All execution on a hub belongs to its workspace, including unassigned projects.
        return Option.some(workspaceOpt.value.id);
      }
      return yield* assetsRepo.findLocalTeamIdForProject({
        projectId: input.projectId,
        ...(input.repoIdentityKey !== undefined ? { repoIdentityKey: input.repoIdentityKey } : {}),
        ...(input.repoIdentityKeys !== undefined
          ? { repoIdentityKeys: input.repoIdentityKeys }
          : {}),
      });
    },
  );

  const resolveProfessionalTeamIdForHost = Effect.fn(
    "TeamProviderManager.resolveProfessionalTeamIdForHost",
  )(function* () {
    const workspace = yield* teamRepo.getWorkspace();
    return Option.isSome(workspace) && workspace.value.teamType === "professional"
      ? Option.some(workspace.value.id)
      : Option.none<TeamId>();
  });

  const resolveProfessionalTeamIdForProject = Effect.fn(
    "TeamProviderManager.resolveProfessionalTeamIdForProject",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly repoIdentityKey?: string | null;
    readonly repoIdentityKeys?: ReadonlyArray<string>;
  }) {
    const teamId = yield* resolveTeamIdForProject(input);
    if (Option.isNone(teamId)) return teamId;
    const workspace = yield* teamRepo.getWorkspace();
    if (Option.isSome(workspace)) {
      return workspace.value.teamType === "personal" ? Option.none<TeamId>() : teamId;
    }
    const binding = yield* assetsRepo.getLocalBinding(teamId.value);
    return Option.isSome(binding) && binding.value.teamType === "personal"
      ? Option.none<TeamId>()
      : teamId;
  });

  const assertMemberCodexAllowed = Effect.fn("TeamProviderManager.assertMemberCodexAllowed")(
    function* (input: {
      readonly teamId: TeamId;
      readonly instanceId: ProviderInstanceId;
      readonly actingMemberId?: TeamMemberId | null;
      readonly isTeamAutomation?: boolean;
      readonly isRunnerTurn?: boolean;
    }): Effect.fn.Return<void, TeamProviderLookupError | TeamProviderIsolationError> {
      const workspaceOpt = yield* teamRepo.getWorkspace();
      if (Option.isNone(workspaceOpt)) {
        if (
          input.isTeamAutomation === true ||
          input.actingMemberId != null ||
          input.isRunnerTurn === true
        ) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Local device Codex ChatGPT accounts can only be used by the device owner's interactive local threads (never by team automation or remote runner turns).",
          });
        }
        const bindingOpt = yield* assetsRepo.getLocalBinding(input.teamId);
        if (Option.isSome(bindingOpt) && bindingOpt.value.codexSeatMode === "shared") {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "This team uses a shared ChatGPT Codex seat hosted on the Team Server (remote-only). Run this thread on the Team Server instead.",
          });
        }
        if (
          Option.isNone(bindingOpt) ||
          bindingOpt.value.teamType !== "professional" ||
          bindingOpt.value.allowMemberCodexLogin !== true
        ) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail: "Per-member Codex accounts are not enabled for this Professional Team.",
          });
        }
        if (Option.isNone(memberCodexServiceOption)) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail: "Per-member Codex service is unavailable on this device.",
          });
        }
        const localConnected = yield* memberCodexServiceOption.value.isLocalBindingCodexConnected(
          input.teamId,
        );
        if (!localConnected) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Connect your own organization ChatGPT account for this device in Team Settings → Providers before using Codex locally, or choose another Team Provider.",
          });
        }
        return;
      }
      const codexSeatMode = resolveTeamCodexSeatMode(workspaceOpt.value);
      if (
        workspaceOpt.value.id !== input.teamId ||
        workspaceOpt.value.teamType !== "professional" ||
        codexSeatMode === "disabled" ||
        config.teamHubOnly === true
      ) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Team Codex accounts are not enabled on this Professional Team server.",
        });
      }
      if (input.isTeamAutomation === true) {
        if (Option.isNone(memberCodexServiceOption)) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail: "Team Codex service is unavailable on this server.",
          });
        }
        const automationConnected =
          yield* memberCodexServiceOption.value.isAutomationCodexConnected(input.teamId);
        if (!automationConnected) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Connect a Team Codex account with an organization plan in Team Settings → Providers before running team scheduled tasks on Codex, or configure an API-based Team Provider.",
          });
        }
        return;
      }
      if (input.actingMemberId == null) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Team Codex requires an active signed-in team member.",
        });
      }
      const memberOpt = yield* teamRepo.getMemberById(input.actingMemberId);
      if (
        Option.isNone(memberOpt) ||
        memberOpt.value.teamId !== input.teamId ||
        memberOpt.value.status !== "active"
      ) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Your team membership is not active.",
        });
      }
      if (Option.isNone(memberCodexServiceOption)) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Team Codex service is unavailable on this server.",
        });
      }
      if (codexSeatMode === "shared") {
        const sharedConnected = yield* memberCodexServiceOption.value.isAutomationCodexConnected(
          input.teamId,
        );
        if (!sharedConnected) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Ask a team owner or admin to connect the shared team ChatGPT Codex account in Team Settings → Providers.",
          });
        }
        return;
      }
      const connected = yield* memberCodexServiceOption.value.isMemberCodexConnected(
        input.teamId,
        input.actingMemberId,
      );
      if (!connected) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail:
            "Connect your own organization ChatGPT account in Team Settings → Providers before using Codex, or choose another Team Provider.",
        });
      }
    },
  );

  const resolveMemberCodexSessionEnvironment = Effect.fn(
    "TeamProviderManager.resolveMemberCodexSessionEnvironment",
  )(function* (input: {
    readonly virtualInstanceId: ProviderInstanceId;
    readonly actingMemberId: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
  }): Effect.fn.Return<Readonly<Record<string, string>> | null, TeamProviderIsolationError> {
    if (!isTeamMemberCodexInstanceId(input.virtualInstanceId)) return null;
    const parsed = parseTeamProviderInstanceId(input.virtualInstanceId);
    if (parsed === null) return null;
    yield* assertMemberCodexAllowed({
      teamId: parsed.teamId,
      instanceId: input.virtualInstanceId,
      actingMemberId: input.actingMemberId,
      ...(input.isTeamAutomation === undefined ? {} : { isTeamAutomation: input.isTeamAutomation }),
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "TeamProviderIsolationError"
          ? error
          : new TeamProviderIsolationError({
              teamId: parsed.teamId,
              instanceId: input.virtualInstanceId,
              detail: "Could not verify per-member Codex authorization.",
            }),
      ),
    );
    if (Option.isNone(memberCodexServiceOption)) {
      return yield* new TeamProviderIsolationError({
        teamId: parsed.teamId,
        instanceId: input.virtualInstanceId,
        detail: "Per-member Codex service is unavailable on this server.",
      });
    }
    const workspaceOpt = yield* teamRepo
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(workspaceOpt)) {
      if (input.isTeamAutomation === true || input.actingMemberId != null) {
        return yield* new TeamProviderIsolationError({
          teamId: parsed.teamId,
          instanceId: input.virtualInstanceId,
          detail:
            "Local device Codex ChatGPT accounts can only be used by the device owner's interactive local threads (never by team automation or remote runner turns).",
        });
      }
      const prepared = yield* memberCodexServiceOption.value
        .prepareLocalBindingCodexHomeForTurn({
          teamId: parsed.teamId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new TeamProviderIsolationError({
                teamId: parsed.teamId,
                instanceId: input.virtualInstanceId,
                detail: error.message,
              }),
          ),
        );
      return {
        CODEX_HOME: prepared.codexHome,
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
      };
    }
    const codexSeatMode = resolveTeamCodexSeatMode(workspaceOpt.value);
    if (input.isTeamAutomation === true || codexSeatMode === "shared") {
      const prepared = yield* memberCodexServiceOption.value
        .prepareAutomationCodexHomeForTurn({
          teamId: parsed.teamId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new TeamProviderIsolationError({
                teamId: parsed.teamId,
                instanceId: input.virtualInstanceId,
                detail: error.message,
              }),
          ),
        );
      return {
        CODEX_HOME: prepared.codexHome,
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
      };
    }
    if (input.actingMemberId === null) {
      return yield* new TeamProviderIsolationError({
        teamId: parsed.teamId,
        instanceId: input.virtualInstanceId,
        detail: "Per-member Codex requires an active member with a connected ChatGPT account.",
      });
    }
    const prepared = yield* memberCodexServiceOption.value
      .prepareMemberCodexHomeForTurn({
        teamId: parsed.teamId,
        memberId: input.actingMemberId,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new TeamProviderIsolationError({
              teamId: parsed.teamId,
              instanceId: input.virtualInstanceId,
              detail: error.message,
            }),
        ),
      );
    return {
      CODEX_HOME: prepared.codexHome,
      OPENAI_API_KEY: "",
      OPENAI_BASE_URL: "",
    };
  });

  const getMemberCodexAuthGeneration = Effect.fn(
    "TeamProviderManager.getMemberCodexAuthGeneration",
  )(function* (input: {
    readonly virtualInstanceId: ProviderInstanceId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
  }) {
    if (!isTeamMemberCodexInstanceId(input.virtualInstanceId)) return null;
    if (Option.isNone(memberCodexServiceOption)) return null;
    const parsed = parseTeamProviderInstanceId(input.virtualInstanceId);
    if (parsed === null) return null;
    const workspaceOpt = yield* teamRepo
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(workspaceOpt)) {
      return yield* memberCodexServiceOption.value.getAuthGeneration({
        teamId: parsed.teamId,
        isLocalBinding: true,
      });
    }
    if (resolveTeamCodexSeatMode(workspaceOpt.value) === "shared") {
      return yield* memberCodexServiceOption.value.getAuthGeneration({
        teamId: parsed.teamId,
        isTeamAutomation: true,
      });
    }
    return yield* memberCodexServiceOption.value.getAuthGeneration({
      teamId: parsed.teamId,
      ...(input.actingMemberId === undefined ? {} : { memberId: input.actingMemberId }),
      ...(input.isTeamAutomation === undefined ? {} : { isTeamAutomation: input.isTeamAutomation }),
    });
  });

  const assertAntigravitySeatAllowed = Effect.fn(
    "TeamProviderManager.assertAntigravitySeatAllowed",
  )(function* (input: {
    readonly teamId: TeamId;
    readonly instanceId: ProviderInstanceId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
    readonly isRunnerTurn?: boolean;
  }): Effect.fn.Return<
    void,
    TeamProviderLookupError | TeamProviderIsolationError | TeamProviderRemoteOnlyError
  > {
    if (input.isRunnerTurn === true) {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail: "Team Antigravity seats cannot be used on attached runner turns.",
      });
    }
    if (Option.isNone(antigravitySeatServiceOption)) {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail: "Team Antigravity seat service is unavailable on this server.",
      });
    }
    const workspaceOpt = yield* teamRepo.getWorkspace();
    if (Option.isSome(workspaceOpt)) {
      const workspace = workspaceOpt.value;
      const seatMode = workspace.antigravitySeatMode ?? "disabled";
      if (
        workspace.id !== input.teamId ||
        workspace.teamType !== "professional" ||
        seatMode === "disabled"
      ) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Team Antigravity seats are not enabled for this team.",
        });
      }
      if (config.teamHubOnly === true) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Team Antigravity seats are not available on a hub-only Team Server.",
        });
      }
      if (seatMode === "shared") {
        if (input.isTeamAutomation !== true) {
          if (input.actingMemberId == null) {
            return yield* new TeamProviderIsolationError({
              teamId: input.teamId,
              instanceId: input.instanceId,
              detail: "Shared Antigravity seat requires an active team member.",
            });
          }
          const memberOpt = yield* teamRepo.getMemberById(input.actingMemberId);
          if (
            Option.isNone(memberOpt) ||
            memberOpt.value.teamId !== input.teamId ||
            memberOpt.value.status !== "active"
          ) {
            return yield* new TeamProviderIsolationError({
              teamId: input.teamId,
              instanceId: input.instanceId,
              detail: "Only active team members can use the shared Antigravity seat.",
            });
          }
        }
        const shared = yield* antigravitySeatServiceOption.value
          .getSharedAuthStatus({ teamId: input.teamId })
          .pipe(Effect.orElseSucceed(() => null));
        if (shared?.connected !== true) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Ask a team owner or admin to connect the shared Google Antigravity seat in Team Settings → Providers & GitHub.",
          });
        }
        return;
      }
      if (input.isTeamAutomation === true) {
        const shared = yield* antigravitySeatServiceOption.value
          .getSharedAuthStatus({ teamId: input.teamId })
          .pipe(Effect.orElseSucceed(() => null));
        if (shared?.connected !== true) {
          return yield* new TeamProviderIsolationError({
            teamId: input.teamId,
            instanceId: input.instanceId,
            detail:
              "Connect a dedicated team Antigravity seat for scheduled threads in Team Settings → Providers & GitHub, or choose another Team Provider.",
          });
        }
        return;
      }
      if (input.actingMemberId == null) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Per-member Antigravity requires an active member with a connected Google seat.",
        });
      }
      const memberOpt = yield* teamRepo.getMemberById(input.actingMemberId);
      if (
        Option.isNone(memberOpt) ||
        memberOpt.value.teamId !== input.teamId ||
        memberOpt.value.status !== "active"
      ) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail: "Only active team members can use per-member Antigravity.",
        });
      }
      const memberAuth = yield* antigravitySeatServiceOption.value
        .getMemberAuthStatus({ teamId: input.teamId, memberId: input.actingMemberId })
        .pipe(Effect.orElseSucceed(() => null));
      if (memberAuth?.connected !== true) {
        return yield* new TeamProviderIsolationError({
          teamId: input.teamId,
          instanceId: input.instanceId,
          detail:
            "Connect your own Google Antigravity seat in Team Settings → Providers & GitHub before using Antigravity, or choose another Team Provider.",
        });
      }
      return;
    }

    const bindingOpt = yield* assetsRepo.getLocalBinding(input.teamId);
    if (Option.isNone(bindingOpt) || bindingOpt.value.teamType !== "professional") {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail: "Team Antigravity seats are not available on this device.",
      });
    }
    if (bindingOpt.value.antigravitySeatMode === "shared") {
      return yield* new TeamProviderRemoteOnlyError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail:
          "Shared team Antigravity seat is remote-only and runs on the Team Server (never exposes refresh tokens locally).",
      });
    }
    if (bindingOpt.value.antigravitySeatMode !== "per_member") {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail: "Per-member Antigravity seats are not enabled for this team.",
      });
    }
    if (input.isTeamAutomation === true || input.actingMemberId != null) {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail:
          "Local device Antigravity seats can only be used by the device owner's interactive local threads.",
      });
    }
    const connected = yield* antigravitySeatServiceOption.value
      .isLocalBindingAntigravityConnected(input.teamId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!connected) {
      return yield* new TeamProviderIsolationError({
        teamId: input.teamId,
        instanceId: input.instanceId,
        detail:
          "Connect your own Google Antigravity seat on this device in Team Settings → Providers & GitHub.",
      });
    }
  });

  const resolveAntigravitySeatSessionEnvironment = Effect.fn(
    "TeamProviderManager.resolveAntigravitySeatSessionEnvironment",
  )(function* (input: {
    readonly virtualInstanceId: ProviderInstanceId;
    readonly actingMemberId: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
  }): Effect.fn.Return<
    Readonly<Record<string, string>> | null,
    TeamProviderIsolationError | TeamProviderRemoteOnlyError
  > {
    if (!isTeamAntigravitySeatInstanceId(input.virtualInstanceId)) return null;
    const parsed = parseTeamProviderInstanceId(input.virtualInstanceId);
    if (parsed === null) return null;
    yield* assertAntigravitySeatAllowed({
      teamId: parsed.teamId,
      instanceId: input.virtualInstanceId,
      actingMemberId: input.actingMemberId,
      ...(input.isTeamAutomation === undefined ? {} : { isTeamAutomation: input.isTeamAutomation }),
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "TeamProviderIsolationError" || error._tag === "TeamProviderRemoteOnlyError"
          ? error
          : new TeamProviderIsolationError({
              teamId: parsed.teamId,
              instanceId: input.virtualInstanceId,
              detail: "Could not verify Team Antigravity seat authorization.",
            }),
      ),
    );
    if (Option.isNone(antigravitySeatServiceOption)) {
      return yield* new TeamProviderIsolationError({
        teamId: parsed.teamId,
        instanceId: input.virtualInstanceId,
        detail: "Team Antigravity seat service is unavailable on this server.",
      });
    }
    const workspaceOpt = yield* teamRepo
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(workspaceOpt)) {
      const localHome = yield* antigravitySeatServiceOption.value
        .rematerializeLocalBindingForTeam(parsed.teamId)
        .pipe(
          Effect.mapError(
            (error) =>
              new TeamProviderIsolationError({
                teamId: parsed.teamId,
                instanceId: input.virtualInstanceId,
                detail: error.message,
              }),
          ),
        );
      if (localHome === null) {
        return yield* new TeamProviderIsolationError({
          teamId: parsed.teamId,
          instanceId: input.virtualInstanceId,
          detail: "Connect your own Google Antigravity seat on this device first.",
        });
      }
      return {
        GEMINI_HOME: localHome,
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        GOOGLE_GEMINI_BASE_URL: "",
      };
    }

    const [skills, preprompts, assetsRevision] = yield* Effect.all([
      assetsRepo.listSkills(parsed.teamId).pipe(Effect.orElseSucceed(() => [])),
      assetsRepo.listPreprompts(parsed.teamId).pipe(Effect.orElseSucceed(() => [])),
      assetsRepo.getAssetsRevision(parsed.teamId).pipe(Effect.orElseSucceed(() => 0)),
    ]);
    const seatMode = workspaceOpt.value.antigravitySeatMode ?? "disabled";
    if (seatMode === "shared" || input.isTeamAutomation === true) {
      const sharedHome = yield* antigravitySeatServiceOption.value
        .rematerializeSharedProfile({
          teamId: parsed.teamId,
          skills,
          preprompts,
          assetsRevision,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new TeamProviderIsolationError({
                teamId: parsed.teamId,
                instanceId: input.virtualInstanceId,
                detail: error.message,
              }),
          ),
        );
      return {
        GEMINI_HOME: sharedHome,
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        GOOGLE_GEMINI_BASE_URL: "",
      };
    }
    if (input.actingMemberId === null) {
      return yield* new TeamProviderIsolationError({
        teamId: parsed.teamId,
        instanceId: input.virtualInstanceId,
        detail: "Per-member Antigravity requires an active member with a connected Google seat.",
      });
    }
    const memberHome = yield* antigravitySeatServiceOption.value
      .rematerializeMemberProfile({
        teamId: parsed.teamId,
        memberId: input.actingMemberId,
        skills,
        preprompts,
        assetsRevision,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new TeamProviderIsolationError({
              teamId: parsed.teamId,
              instanceId: input.virtualInstanceId,
              detail: error.message,
            }),
        ),
      );
    return {
      GEMINI_HOME: memberHome,
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      GOOGLE_GEMINI_BASE_URL: "",
    };
  });

  const getAntigravitySeatAuthGeneration = Effect.fn(
    "TeamProviderManager.getAntigravitySeatAuthGeneration",
  )(function* (input: {
    readonly virtualInstanceId: ProviderInstanceId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
  }) {
    if (!isTeamAntigravitySeatInstanceId(input.virtualInstanceId)) return null;
    if (Option.isNone(antigravitySeatServiceOption)) return null;
    const parsed = parseTeamProviderInstanceId(input.virtualInstanceId);
    if (parsed === null) return null;
    const workspaceOpt = yield* teamRepo
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(workspaceOpt)) {
      return yield* antigravitySeatServiceOption.value.getLocalBindingAuthGeneration(parsed.teamId);
    }
    const seatMode = workspaceOpt.value.antigravitySeatMode ?? "disabled";
    if (seatMode === "shared" || input.isTeamAutomation === true) {
      return yield* antigravitySeatServiceOption.value.getSharedAuthGeneration(parsed.teamId);
    }
    if (input.actingMemberId == null) return null;
    return yield* antigravitySeatServiceOption.value.getMemberAuthGeneration(
      parsed.teamId,
      input.actingMemberId,
    );
  });

  const assertProviderAllowedForProject = Effect.fn(
    "TeamProviderManager.assertProviderAllowedForProject",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly repoIdentityKey?: string | null;
    readonly repoIdentityKeys?: ReadonlyArray<string>;
    readonly instanceId: ProviderInstanceId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly isTeamAutomation?: boolean;
    readonly isRunnerTurn?: boolean;
  }): Effect.fn.Return<
    void,
    TeamProviderLookupError | TeamProviderIsolationError | TeamProviderRemoteOnlyError
  > {
    const teamIdOpt = yield* resolveTeamIdForProject({
      projectId: input.projectId,
      ...(input.repoIdentityKey !== undefined ? { repoIdentityKey: input.repoIdentityKey } : {}),
      ...(input.repoIdentityKeys !== undefined ? { repoIdentityKeys: input.repoIdentityKeys } : {}),
    });
    if (Option.isNone(teamIdOpt)) {
      const parsedVirtual = parseTeamProviderInstanceId(input.instanceId);
      if (parsedVirtual !== null) {
        return yield* new TeamProviderIsolationError({
          teamId: parsedVirtual.teamId,
          instanceId: input.instanceId,
          detail: `Team provider "${input.instanceId}" cannot be used on a personal project. Select a personal provider or assign this project to the team.`,
        });
      }
      return;
    }
    const teamId = teamIdOpt.value;
    const localBinding = yield* assetsRepo.getLocalBinding(teamId);
    const workspace = yield* teamRepo.getWorkspace();
    const personal = Option.isSome(workspace)
      ? workspace.value.teamType === "personal"
      : Option.isSome(localBinding) && localBinding.value.teamType === "personal";
    if (personal) {
      if (isTeamProviderInstanceId(input.instanceId))
        return yield* new TeamProviderIsolationError({
          teamId,
          instanceId: input.instanceId,
          detail: "Personal Teams require each member's own local provider and environment.",
        });
      return;
    }

    if (!isTeamProviderInstanceIdForTeam(input.instanceId, teamId)) {
      return yield* new TeamProviderIsolationError({
        teamId,
        instanceId: input.instanceId,
        detail: `This project belongs to team "${teamId}" and can only run with team-configured providers (team:${teamId}:*). Personal provider credentials are strictly isolated.`,
      });
    }
    const parsed = parseTeamProviderInstanceId(input.instanceId)!;
    const workspaceOpt = yield* teamRepo.getWorkspace();
    if (Option.isSome(workspaceOpt)) {
      if (isTeamMemberCodexInstanceId(input.instanceId, teamId)) {
        yield* assertMemberCodexAllowed({
          teamId,
          instanceId: input.instanceId,
          ...(input.actingMemberId === undefined ? {} : { actingMemberId: input.actingMemberId }),
          ...(input.isTeamAutomation === undefined
            ? {}
            : { isTeamAutomation: input.isTeamAutomation }),
        });
        return;
      }
      if (isTeamAntigravitySeatInstanceId(input.instanceId, teamId)) {
        yield* assertAntigravitySeatAllowed({
          teamId,
          instanceId: input.instanceId,
          ...(input.actingMemberId === undefined ? {} : { actingMemberId: input.actingMemberId }),
          ...(input.isTeamAutomation === undefined
            ? {}
            : { isTeamAutomation: input.isTeamAutomation }),
        });
        return;
      }
      // Check Team Server workspace provider table exclusively on Team Server hosts.
      const serverProviderOpt = yield* assetsRepo.getProviderByInstanceId(
        teamId,
        parsed.sourceInstanceId,
      );
      if (Option.isNone(serverProviderOpt) || !serverProviderOpt.value.enabled) {
        return yield* new TeamProviderIsolationError({
          teamId,
          instanceId: input.instanceId,
          detail: `Provider "${parsed.sourceInstanceId}" is not enabled on the Team Server.`,
        });
      }
      return;
    }
    if (isTeamMemberCodexInstanceId(input.instanceId, teamId)) {
      yield* assertMemberCodexAllowed({
        teamId,
        instanceId: input.instanceId,
        ...(input.actingMemberId === undefined ? {} : { actingMemberId: input.actingMemberId }),
        ...(input.isTeamAutomation === undefined
          ? {}
          : { isTeamAutomation: input.isTeamAutomation }),
        ...(input.isRunnerTurn === true ? { isRunnerTurn: true } : {}),
      });
      return;
    }
    if (isTeamAntigravitySeatInstanceId(input.instanceId, teamId)) {
      yield* assertAntigravitySeatAllowed({
        teamId,
        instanceId: input.instanceId,
        ...(input.actingMemberId === undefined ? {} : { actingMemberId: input.actingMemberId }),
        ...(input.isTeamAutomation === undefined
          ? {}
          : { isTeamAutomation: input.isTeamAutomation }),
        ...(input.isRunnerTurn === true ? { isRunnerTurn: true } : {}),
      });
      return;
    }
    // Local environment: check local binding where this provider may be remote-only or disabled.
    const bindingOpt = yield* assetsRepo.getLocalBinding(teamId);
    if (Option.isSome(bindingOpt)) {
      const matched = bindingOpt.value.providers.find(
        (p) => p.providerInstanceId === parsed.sourceInstanceId,
      );
      if (!matched || !matched.enabled) {
        return yield* new TeamProviderIsolationError({
          teamId,
          instanceId: input.instanceId,
          detail: `Provider "${parsed.sourceInstanceId}" is not enabled for team "${bindingOpt.value.teamName}".`,
        });
      }
      if (matched.deliveryStrategy === "remote-only") {
        return yield* new TeamProviderRemoteOnlyError({
          teamId,
          instanceId: input.instanceId,
          detail: `Provider "${matched.displayName ?? matched.providerInstanceId}" is remote-only and runs only on remote team environments.`,
        });
      }
      return;
    }
    return yield* new TeamProviderIsolationError({
      teamId,
      instanceId: input.instanceId,
      detail: `Provider "${parsed.sourceInstanceId}" is not available for team "${teamId}".`,
    });
  });

  const resolvePrepromptsForTeamDriver = Effect.fn(
    "TeamProviderManager.resolvePrepromptsForTeamDriver",
  )(function* (input: {
    readonly teamId: TeamId;
    readonly driver: ProviderDriverKind;
    readonly nativeThreadHasTurns: boolean;
    readonly runnerPreprompts?: ReadonlyArray<TeamPreprompt>;
  }) {
    const empty = { turnPrepromptText: "", genericThreadPrepromptText: "" };
    const workspaceResult = yield* Effect.result(teamRepo.getWorkspace());
    if (workspaceResult._tag === "Failure") return empty;
    const workspaceOpt = workspaceResult.success;
    if (Option.isSome(workspaceOpt) && workspaceOpt.value.teamType === "personal") return empty;
    const bindingResult = yield* Effect.result(assetsRepo.getLocalBinding(input.teamId));
    if (bindingResult._tag === "Failure") return empty;
    const bindingOpt = bindingResult.success;
    if (Option.isSome(bindingOpt) && bindingOpt.value.teamType === "personal") return empty;
    let preprompts: ReadonlyArray<TeamPreprompt> = [];
    if (input.runnerPreprompts !== undefined) {
      preprompts = input.runnerPreprompts;
    } else if (Option.isSome(workspaceOpt)) {
      preprompts = yield* assetsRepo
        .listPreprompts(input.teamId)
        .pipe(Effect.orElseSucceed(() => []));
    } else {
      preprompts = Option.isSome(bindingOpt) ? bindingOpt.value.preprompts : [];
    }

    const turnPreprompts = selectTeamPrepromptsForDriver(preprompts, input.driver, "turn");
    const turnPrepromptText = renderTeamPrepromptsMarkdown(turnPreprompts);

    const genericThreadPrepromptText =
      !input.nativeThreadHasTurns &&
      getTeamHarnessProfile(input.driver).threadInstructionFilename === null
        ? renderTeamPrepromptsMarkdown(
            selectTeamPrepromptsForDriver(preprompts, input.driver, "thread"),
          )
        : "";

    return { turnPrepromptText, genericThreadPrepromptText };
  });

  const notifyTeamServerAssetsOrProvidersChanged = Effect.fn(
    "TeamProviderManager.notifyTeamServerAssetsOrProvidersChanged",
  )(function* () {
    const workspaceOpt = yield* teamRepo
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const refreshedIds: Array<ProviderInstanceId> = [];
    if (Option.isSome(workspaceOpt)) {
      const team = workspaceOpt.value;
      if (team.teamType === "personal") return;
      const [providers, skills, preprompts, assetsRevision] = yield* Effect.all([
        assetsRepo.listProviders(team.id).pipe(Effect.orElseSucceed(() => [])),
        assetsRepo.listSkills(team.id).pipe(Effect.orElseSucceed(() => [])),
        assetsRepo.listPreprompts(team.id).pipe(Effect.orElseSucceed(() => [])),
        assetsRepo.getAssetsRevision(team.id).pipe(Effect.orElseSucceed(() => 0)),
      ]);
      for (const stored of providers) {
        if (!stored.enabled) continue;
        const virtualId = makeTeamProviderInstanceId(team.id, stored.providerInstanceId);
        yield* materializeTeamProfileAssets({
          stateDir: config.stateDir,
          teamId: team.id,
          virtualInstanceId: virtualId,
          driver: stored.driver,
          skills,
          preprompts,
          revision: assetsRevision,
        }).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        refreshedIds.push(virtualId);
      }
      if (resolveTeamCodexSeatMode(team) !== "disabled" && config.teamHubOnly !== true) {
        const memberCodexId = makeTeamMemberCodexInstanceId(team.id);
        yield* materializeTeamProfileAssets({
          stateDir: config.stateDir,
          teamId: team.id,
          virtualInstanceId: memberCodexId,
          driver: ProviderDriverKind.make("codex"),
          skills,
          preprompts,
          revision: assetsRevision,
        }).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        if (Option.isSome(memberCodexServiceOption)) {
          yield* memberCodexServiceOption.value.rematerializeConnectedMembersForTeam(team.id);
        }
        refreshedIds.push(memberCodexId);
      }
      if ((team.antigravitySeatMode ?? "disabled") !== "disabled" && config.teamHubOnly !== true) {
        const seatAntigravityId = makeTeamAntigravitySeatInstanceId(team.id);
        yield* materializeTeamProfileAssets({
          stateDir: config.stateDir,
          teamId: team.id,
          virtualInstanceId: seatAntigravityId,
          driver: ProviderDriverKind.make("antigravity"),
          skills,
          preprompts,
          revision: assetsRevision,
        }).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.ignore,
        );
        if (Option.isSome(antigravitySeatServiceOption)) {
          yield* antigravitySeatServiceOption.value
            .rematerializeSharedProfile({
              teamId: team.id,
              skills,
              preprompts,
              assetsRevision,
            })
            .pipe(Effect.ignore);
          if (team.antigravitySeatMode === "per_member") {
            const connectedMemberIds = yield* antigravitySeatServiceOption.value
              .listConnectedMemberIds(team.id)
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<TeamMemberId>));
            for (const memberId of connectedMemberIds) {
              yield* antigravitySeatServiceOption.value
                .rematerializeMemberProfile({
                  teamId: team.id,
                  memberId,
                  skills,
                  preprompts,
                  assetsRevision,
                })
                .pipe(Effect.ignore);
            }
          }
        }
        refreshedIds.push(seatAntigravityId);
      }
    }
    yield* PubSub.publish(virtualChangesPubSub, undefined);
    if (refreshedIds.length > 0) {
      yield* PubSub.publish(skillRefreshPubSub, refreshedIds);
    }
  });

  return TeamProviderManager.of({
    getVirtualProviderConfigs: getVirtualProviderConfigs(),
    get streamVirtualProviderChanges() {
      return Stream.fromPubSub(virtualChangesPubSub);
    },
    get streamSkillCatalogRefreshes() {
      return Stream.fromPubSub(skillRefreshPubSub);
    },
    notifyTeamServerAssetsOrProvidersChanged,

    syncLocalTeamBinding: Effect.fn("TeamProviderManager.syncLocalTeamBinding")(function* (input) {
      if (!isValidHttpUrl(input.teamServerUrl)) {
        yield* Effect.logWarning("TeamProviderManager rejected invalid teamServerUrl", {
          teamId: input.teamId,
        });
        return {
          synced: false,
          virtualInstanceIds: [],
          assetsRevision: NonNegativeInt.make(0),
        } satisfies TeamSyncLocalBindingResult;
      }

      return yield* getLocalBindingLock(input.teamId).withPermits(1)(
        Effect.gen(function* () {
          const providers = input.teamType === "personal" ? [] : input.providers;
          const codexSeatMode =
            input.teamType === "personal"
              ? "disabled"
              : (input.codexSeatMode ??
                (input.allowMemberCodexLogin === true ? "per_member" : "disabled"));
          const allowMemberCodexLogin = codexSeatMode === "per_member";
          const existingOpt = yield* assetsRepo.getLocalBinding(input.teamId).pipe(Effect.orDie);
          const previousSecretKey = Option.isSome(existingOpt)
            ? existingOpt.value.tokenSecretKey
            : null;
          let effectiveSecretKey = previousSecretKey;
          const trimmedMemberToken = input.memberToken?.trim() ?? "";
          let memberTokenChanged = false;
          if (trimmedMemberToken.length > 0) {
            const previousTokenBytes = previousSecretKey
              ? yield* secrets
                  .get(previousSecretKey)
                  .pipe(Effect.orElseSucceed(() => Option.none()))
              : Option.none();
            const previousToken = Option.isSome(previousTokenBytes)
              ? textDecoder.decode(previousTokenBytes.value)
              : null;
            memberTokenChanged = previousToken !== trimmedMemberToken;
          }

          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const antigravitySeatMode =
            input.teamType === "personal" ? "disabled" : (input.antigravitySeatMode ?? "disabled");
          const antigravityAuthMethod = input.antigravityAuthMethod ?? "oauth-personal";
          const antigravityGcpProject = input.antigravityGcpProject ?? null;
          const antigravityGcpLocation = input.antigravityGcpLocation ?? null;

          // Fail closed when member ownership changes, is unknown (e.g. legacy client omitting
          // memberId or migrated binding), or a new binding is created. Verified same-member
          // token rotations preserve local seat credentials.
          const nextMemberId = input.memberId ?? null;
          const isNewBinding = Option.isNone(existingOpt);
          const memberIdentityChanged =
            isNewBinding || nextMemberId === null || existingOpt.value.memberId !== nextMemberId;
          const prevAntigravityAuthChanged =
            Option.isSome(existingOpt) &&
            (existingOpt.value.antigravityAuthMethod !== antigravityAuthMethod ||
              existingOpt.value.antigravityGcpProject !== antigravityGcpProject ||
              existingOpt.value.antigravityGcpLocation !== antigravityGcpLocation);

          // Purge local credentials before staging a replacement member token or updating the
          // binding so cleanup failures cannot leave a mismatched token or previous-member files.
          if (
            (!allowMemberCodexLogin || memberIdentityChanged) &&
            Option.isSome(memberCodexServiceOption)
          ) {
            yield* memberCodexServiceOption.value
              .disconnectLocalBinding({ teamId: input.teamId })
              .pipe(Effect.orDie);
          }
          if (
            (antigravitySeatMode !== "per_member" ||
              prevAntigravityAuthChanged ||
              memberIdentityChanged) &&
            Option.isSome(antigravitySeatServiceOption)
          ) {
            yield* antigravitySeatServiceOption.value
              .disconnectLocalBinding({ teamId: input.teamId })
              .pipe(Effect.orDie);
          }

          let stagedSecretKey: string | null = null;
          if (memberTokenChanged) {
            stagedSecretKey = nextLocalBindingTokenSecretKey(input.teamId);
            yield* secrets
              .set(stagedSecretKey, textEncoder.encode(trimmedMemberToken))
              .pipe(Effect.orDie);
            effectiveSecretKey = stagedSecretKey;
          } else if (memberIdentityChanged && trimmedMemberToken.length === 0) {
            effectiveSecretKey = null;
          }

          const saved = yield* assetsRepo
            .upsertLocalBinding({
              teamId: input.teamId,
              teamName: input.teamName,
              teamType: input.teamType,
              teamServerUrl: input.teamServerUrl,
              memberId: nextMemberId,
              tokenSecretKey: effectiveSecretKey,
              allowMemberCodexLogin,
              codexSeatMode,
              antigravitySeatMode,
              antigravityAuthMethod,
              antigravityGcpProject,
              antigravityGcpLocation,
              providers: providers,
              ...(input.teamType === "personal"
                ? { skills: [], preprompts: [], assetsRevision: 0 }
                : {}),
              projects: input.projects,
              updatedAt: nowIso,
            })
            .pipe(
              Effect.tapError(() =>
                stagedSecretKey ? secrets.remove(stagedSecretKey).pipe(Effect.ignore) : Effect.void,
              ),
              Effect.orDie,
            );
          if (previousSecretKey && previousSecretKey !== effectiveSecretKey) {
            yield* secrets.remove(previousSecretKey).pipe(Effect.ignore);
          }

          const providersChanged =
            Option.isNone(existingOpt) ||
            existingOpt.value.providers.length !== providers.length ||
            existingOpt.value.providers.some((prev, index) => {
              const next = providers[index];
              return (
                next === undefined ||
                prev.providerInstanceId !== next.providerInstanceId ||
                prev.driver !== next.driver ||
                prev.displayName !== next.displayName ||
                prev.enabled !== next.enabled ||
                prev.deliveryStrategy !== next.deliveryStrategy ||
                prev.apiKeyPrefix !== next.apiKeyPrefix ||
                prev.updatedAt !== next.updatedAt
              );
            });
          const bindingMetadataChanged =
            Option.isNone(existingOpt) ||
            existingOpt.value.teamName !== input.teamName ||
            existingOpt.value.teamType !== input.teamType ||
            existingOpt.value.teamServerUrl !== input.teamServerUrl ||
            existingOpt.value.tokenSecretKey !== effectiveSecretKey ||
            existingOpt.value.allowMemberCodexLogin !== allowMemberCodexLogin ||
            existingOpt.value.codexSeatMode !== codexSeatMode ||
            existingOpt.value.antigravitySeatMode !== antigravitySeatMode ||
            existingOpt.value.antigravityAuthMethod !== antigravityAuthMethod ||
            existingOpt.value.antigravityGcpProject !== antigravityGcpProject ||
            existingOpt.value.antigravityGcpLocation !== antigravityGcpLocation ||
            memberTokenChanged ||
            providersChanged;

          // Purge any isolated profiles belonging to providers that were removed or disabled.
          if (Option.isSome(existingOpt)) {
            const nextIds = new Set(
              providers
                .filter((p) => p.enabled && p.deliveryStrategy !== "remote-only")
                .map((p) => p.providerInstanceId),
            );
            for (const prev of existingOpt.value.providers) {
              if (!nextIds.has(prev.providerInstanceId)) {
                const virtualId = makeTeamProviderInstanceId(input.teamId, prev.providerInstanceId);
                yield* purgeTeamProfileDirectory({
                  stateDir: config.stateDir,
                  teamId: input.teamId,
                  virtualInstanceId: virtualId,
                  driver: prev.driver,
                }).pipe(
                  Effect.provideService(Digest.Digest, digest),
                  Effect.provideService(Path.Path, path),
                );
              }
            }
          }

          // Sync skills & preprompts delta whenever Team Server revision is ahead (or initial sync).
          let syncedRevision = saved.assetsRevision;
          let assetsOrProfilesChanged = false;
          if (
            input.teamType !== "personal" &&
            (input.assetsRevision > saved.assetsRevision || Option.isNone(existingOpt))
          ) {
            syncedRevision = yield* syncLocalAssetsDelta(input.teamId, {
              targetRevision: input.assetsRevision,
              forceFull: Option.isNone(existingOpt),
              holdingLocalBindingLock: true,
            }).pipe(Effect.orElseSucceed(() => saved.assetsRevision));
            assetsOrProfilesChanged = true;
          } else {
            // Ensure profiles are materialized for newly added or re-enabled providers without
            // re-materializing unchanged providers or triggering a redundant login-shell refresh.
            const existingEnabledKeys = new Set(
              (Option.isSome(existingOpt) ? existingOpt.value.providers : [])
                .filter((p) => p.enabled && p.deliveryStrategy !== "remote-only")
                .map((p) => `${p.providerInstanceId}\0${p.driver}`),
            );
            for (const provider of providers) {
              const virtualId = makeTeamProviderInstanceId(
                input.teamId,
                provider.providerInstanceId,
              );
              if (!provider.enabled || provider.deliveryStrategy === "remote-only") continue;
              if (existingEnabledKeys.has(`${provider.providerInstanceId}\0${provider.driver}`))
                continue;
              assetsOrProfilesChanged = true;
              yield* materializeTeamProfileAssets({
                stateDir: config.stateDir,
                teamId: input.teamId,
                virtualInstanceId: virtualId,
                driver: provider.driver,
                skills: saved.skills,
                preprompts: saved.preprompts,
                revision: saved.assetsRevision,
              }).pipe(
                Effect.provideService(Digest.Digest, digest),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
            }
          }

          const virtualInstanceIds: Array<ProviderInstanceId> = providers
            .filter((p) => p.enabled && p.deliveryStrategy !== "remote-only")
            .map((p) => makeTeamProviderInstanceId(input.teamId, p.providerInstanceId));

          let localCodexAuth: TeamSyncLocalBindingResult["localCodexAuth"] = null;
          if (allowMemberCodexLogin && Option.isSome(memberCodexServiceOption)) {
            localCodexAuth = yield* memberCodexServiceOption.value
              .getLocalBindingCodexStatus(input.teamId)
              .pipe(Effect.orElseSucceed(() => null));
            if (localCodexAuth?.connected === true) {
              const prevAllowedMemberCodex =
                Option.isSome(existingOpt) && existingOpt.value.allowMemberCodexLogin;
              if (assetsOrProfilesChanged || !prevAllowedMemberCodex) {
                assetsOrProfilesChanged = true;
                yield* memberCodexServiceOption.value
                  .rematerializeLocalBindingForTeam(input.teamId)
                  .pipe(Effect.ignore);
              }
              virtualInstanceIds.push(makeTeamMemberCodexInstanceId(input.teamId));
            }
          }

          let localAntigravityAuth: TeamSyncLocalBindingResult["localAntigravityAuth"] = null;
          if (antigravitySeatMode === "per_member" && Option.isSome(antigravitySeatServiceOption)) {
            localAntigravityAuth = yield* antigravitySeatServiceOption.value
              .getLocalBindingAuthStatus({ teamId: input.teamId })
              .pipe(Effect.orElseSucceed(() => null));
            if (localAntigravityAuth?.connected === true) {
              const prevAllowedAntigravity =
                Option.isSome(existingOpt) &&
                existingOpt.value.antigravitySeatMode === "per_member";
              if (assetsOrProfilesChanged || !prevAllowedAntigravity) {
                assetsOrProfilesChanged = true;
                yield* antigravitySeatServiceOption.value
                  .rematerializeLocalBindingForTeam(input.teamId)
                  .pipe(Effect.ignore);
              }
              virtualInstanceIds.push(makeTeamAntigravitySeatInstanceId(input.teamId));
            }
          }

          if (bindingMetadataChanged || assetsOrProfilesChanged) {
            yield* PubSub.publish(virtualChangesPubSub, undefined);
          }
          if (assetsOrProfilesChanged && virtualInstanceIds.length > 0) {
            yield* PubSub.publish(skillRefreshPubSub, virtualInstanceIds);
          }

          return {
            synced: true,
            virtualInstanceIds,
            assetsRevision: NonNegativeInt.make(syncedRevision),
            localCodexAuth,
            localAntigravityAuth,
          } satisfies TeamSyncLocalBindingResult;
        }),
      );
    }),

    removeLocalTeamBinding: Effect.fn("TeamProviderManager.removeLocalTeamBinding")(
      function* (teamId) {
        return yield* getLocalBindingLock(teamId).withPermits(1)(
          Effect.gen(function* () {
            const existingOpt = yield* assetsRepo.getLocalBinding(teamId).pipe(Effect.orDie);
            if (Option.isNone(existingOpt)) return false;
            const existing = existingOpt.value;
            if (Option.isSome(memberCodexServiceOption)) {
              yield* memberCodexServiceOption.value
                .disconnectLocalBinding({ teamId })
                .pipe(Effect.orDie);
            }
            if (Option.isSome(antigravitySeatServiceOption)) {
              yield* antigravitySeatServiceOption.value
                .disconnectLocalBinding({ teamId })
                .pipe(Effect.orDie);
            }
            const deletedOpt = yield* assetsRepo.deleteLocalBinding(teamId).pipe(Effect.orDie);
            if (Option.isNone(deletedOpt)) return false;
            if (existing.tokenSecretKey) {
              yield* secrets.remove(existing.tokenSecretKey).pipe(Effect.ignore);
            }
            for (const provider of existing.providers) {
              const virtualId = makeTeamProviderInstanceId(teamId, provider.providerInstanceId);
              yield* purgeTeamProfileDirectory({
                stateDir: config.stateDir,
                teamId,
                virtualInstanceId: virtualId,
                driver: provider.driver,
              }).pipe(
                Effect.provideService(Digest.Digest, digest),
                Effect.provideService(Path.Path, path),
              );
            }
            yield* PubSub.publish(virtualChangesPubSub, undefined);
            return true;
          }),
        );
      },
    ),

    getLocalCodexStatus: Effect.fn("TeamProviderManager.getLocalCodexStatus")(function* (teamId) {
      const bindingOpt = yield* assetsRepo
        .getLocalBinding(teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (
        Option.isNone(bindingOpt) ||
        bindingOpt.value.teamType !== "professional" ||
        bindingOpt.value.allowMemberCodexLogin !== true ||
        Option.isNone(memberCodexServiceOption)
      ) {
        return {
          flowId: null,
          status: "idle" as const,
          mode: null,
          verificationUrl: null,
          userCode: null,
          error: null,
          codexAuth: null,
        };
      }
      return yield* memberCodexServiceOption.value.getLocalBindingLoginStatus({ teamId });
    }),

    startLocalCodexLogin: Effect.fn("TeamProviderManager.startLocalCodexLogin")(function* (input) {
      const bindingOpt = yield* assetsRepo
        .getLocalBinding(input.teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (
        Option.isNone(bindingOpt) ||
        bindingOpt.value.teamType !== "professional" ||
        bindingOpt.value.allowMemberCodexLogin !== true
      ) {
        return yield* new TeamOperationError({
          code: "forbidden",
          message: "Per-member Codex login is not enabled for this team on this device.",
        });
      }
      if (Option.isNone(memberCodexServiceOption)) {
        return yield* new TeamOperationError({
          code: "internal",
          message: "Per-member Codex service is unavailable on this device.",
        });
      }
      const expectedMemberId = bindingOpt.value.memberId;
      const memberCodexId = makeTeamMemberCodexInstanceId(input.teamId);
      return yield* memberCodexServiceOption.value
        .startLocalBindingLogin({
          teamId: input.teamId,
          mode: input.mode ?? "browser",
          validateStillAuthorized: () =>
            assetsRepo.getLocalBinding(input.teamId).pipe(
              Effect.map(
                (opt) =>
                  Option.isSome(opt) &&
                  opt.value.teamType === "professional" &&
                  opt.value.allowMemberCodexLogin === true &&
                  opt.value.memberId === expectedMemberId,
              ),
              Effect.orElseSucceed(() => false),
            ),
          onStatusChanged: Effect.fn("TeamProviderManager.onLocalCodexStatusChanged")(
            function* (status) {
              yield* PubSub.publish(virtualChangesPubSub, undefined);
              if (status?.connected === true) {
                yield* PubSub.publish(skillRefreshPubSub, [memberCodexId]);
              }
            },
          ),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new TeamOperationError({
                code: "invalid_input",
                message: error.message,
              }),
          ),
        );
    }),

    cancelLocalCodexLogin: Effect.fn("TeamProviderManager.cancelLocalCodexLogin")(
      function* (teamId) {
        if (Option.isNone(memberCodexServiceOption)) {
          return { cancelled: false };
        }
        const cancelled = yield* memberCodexServiceOption.value.cancelLocalBindingLogin({
          teamId,
        });
        return { cancelled };
      },
    ),

    disconnectLocalCodex: Effect.fn("TeamProviderManager.disconnectLocalCodex")(function* (teamId) {
      if (Option.isNone(memberCodexServiceOption)) {
        return { disconnected: false };
      }
      const disconnected = yield* memberCodexServiceOption.value
        .disconnectLocalBinding({
          teamId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new TeamOperationError({
                code: "internal",
                message: cause.detail,
              }),
          ),
        );
      yield* PubSub.publish(virtualChangesPubSub, undefined);
      return { disconnected };
    }),

    getLocalAntigravityStatus: Effect.fn("TeamProviderManager.getLocalAntigravityStatus")(
      function* (teamId) {
        const bindingOpt = yield* assetsRepo
          .getLocalBinding(teamId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(bindingOpt) ||
          bindingOpt.value.teamType !== "professional" ||
          bindingOpt.value.antigravitySeatMode !== "per_member" ||
          Option.isNone(antigravitySeatServiceOption)
        ) {
          return {
            flowId: null,
            status: "idle" as const,
            authMethod: null,
            responseKind: null,
            authorizationUrl: null,
            error: null,
            antigravityAuth: null,
          };
        }
        return yield* antigravitySeatServiceOption.value
          .getLocalBindingLoginStatus({ teamId })
          .pipe(
            Effect.mapError(
              (error) => new TeamOperationError({ code: "internal", message: error.message }),
            ),
          );
      },
    ),

    startLocalAntigravityLogin: Effect.fn("TeamProviderManager.startLocalAntigravityLogin")(
      function* (teamId) {
        const bindingOpt = yield* assetsRepo
          .getLocalBinding(teamId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(bindingOpt) ||
          bindingOpt.value.teamType !== "professional" ||
          bindingOpt.value.antigravitySeatMode !== "per_member"
        ) {
          return yield* new TeamOperationError({
            code: "forbidden",
            message: "Per-member Antigravity seats are not enabled for this team on this device.",
          });
        }
        if (Option.isNone(antigravitySeatServiceOption)) {
          return yield* new TeamOperationError({
            code: "internal",
            message: "Team Antigravity seat service is unavailable on this device.",
          });
        }
        const binding = bindingOpt.value;
        return yield* antigravitySeatServiceOption.value
          .startLocalBindingLogin({
            teamId,
            authConfig: {
              authMethod: binding.antigravityAuthMethod,
              gcpProject: binding.antigravityGcpProject,
              gcpLocation: binding.antigravityGcpLocation,
            },
            skills: binding.skills,
            preprompts: binding.preprompts,
            assetsRevision: binding.assetsRevision,
          })
          .pipe(
            Effect.tap((result) =>
              result.status === "completed"
                ? PubSub.publish(virtualChangesPubSub, undefined)
                : Effect.void,
            ),
            Effect.mapError(
              (error) => new TeamOperationError({ code: "internal", message: error.message }),
            ),
          );
      },
    ),

    submitLocalAntigravityLogin: Effect.fn("TeamProviderManager.submitLocalAntigravityLogin")(
      function* (input) {
        if (Option.isNone(antigravitySeatServiceOption)) {
          return yield* new TeamOperationError({
            code: "internal",
            message: "Team Antigravity seat service is unavailable on this device.",
          });
        }
        return yield* antigravitySeatServiceOption.value.submitLocalBindingLogin(input).pipe(
          Effect.tap(() => PubSub.publish(virtualChangesPubSub, undefined)),
          Effect.mapError(
            (error) => new TeamOperationError({ code: "invalid_input", message: error.message }),
          ),
        );
      },
    ),

    cancelLocalAntigravityLogin: Effect.fn("TeamProviderManager.cancelLocalAntigravityLogin")(
      function* (teamId) {
        if (Option.isNone(antigravitySeatServiceOption)) {
          return { cancelled: false };
        }
        const cancelled = yield* antigravitySeatServiceOption.value
          .cancelLocalBindingLogin({ teamId })
          .pipe(
            Effect.mapError(
              (error) => new TeamOperationError({ code: "internal", message: error.message }),
            ),
          );
        return { cancelled };
      },
    ),

    disconnectLocalAntigravity: Effect.fn("TeamProviderManager.disconnectLocalAntigravity")(
      function* (teamId) {
        if (Option.isNone(antigravitySeatServiceOption)) {
          return { disconnected: false };
        }
        const disconnected = yield* antigravitySeatServiceOption.value
          .disconnectLocalBinding({ teamId })
          .pipe(
            Effect.mapError(
              (error) => new TeamOperationError({ code: "internal", message: error.message }),
            ),
          );
        yield* PubSub.publish(virtualChangesPubSub, undefined);
        return { disconnected };
      },
    ),

    purgeTeamWorkspaceProfiles: Effect.fn("TeamProviderManager.purgeTeamWorkspaceProfiles")(
      function* (input) {
        for (const provider of input.providers) {
          const virtualId = makeTeamProviderInstanceId(input.teamId, provider.providerInstanceId);
          yield* purgeTeamProfileDirectory({
            stateDir: config.stateDir,
            teamId: input.teamId,
            virtualInstanceId: virtualId,
            driver: provider.driver,
          }).pipe(
            Effect.provideService(Digest.Digest, digest),
            Effect.provideService(Path.Path, path),
          );
        }
        yield* PubSub.publish(virtualChangesPubSub, undefined);
      },
    ),

    syncLocalAssetsDelta,
    resolveTeamIdForProject,
    resolveProfessionalTeamIdForProject,
    resolveProfessionalTeamIdForHost,
    assertProviderAllowedForProject,
    resolveMemberCodexSessionEnvironment,
    getMemberCodexAuthGeneration,
    resolveAntigravitySeatSessionEnvironment,
    getAntigravitySeatAuthGeneration,
    resolveAntigravitySeatDiscoveryContext: Effect.fn(
      "TeamProviderManager.resolveAntigravitySeatDiscoveryContext",
    )(function* (virtualInstanceId: ProviderInstanceId) {
      if (Option.isNone(antigravitySeatServiceOption)) return null;
      const parsed = parseTeamProviderInstanceId(virtualInstanceId);
      if (parsed === null || !isTeamAntigravitySeatInstanceId(virtualInstanceId, parsed.teamId)) {
        return null;
      }
      const seatService = antigravitySeatServiceOption.value;
      const workspaceOpt = yield* teamRepo
        .getWorkspace()
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(workspaceOpt)) {
        const team = workspaceOpt.value;
        const seatMode = team.antigravitySeatMode ?? "disabled";
        if (
          team.id !== parsed.teamId ||
          team.teamType !== "professional" ||
          seatMode === "disabled" ||
          config.teamHubOnly === true
        ) {
          return null;
        }
        const candidates: Array<Readonly<Record<string, string>>> = [];
        const fingerprintParts: Array<string> = [
          team.id,
          seatMode,
          team.antigravityAuthMethod ?? "oauth-personal",
          team.antigravityGcpProject ?? "",
          team.antigravityGcpLocation ?? "",
        ];
        const shared = yield* seatService
          .getSharedAuthStatus({ teamId: parsed.teamId })
          .pipe(Effect.orElseSucceed(() => null));
        if (shared?.connected === true) {
          const sharedGen = yield* seatService
            .getSharedAuthGeneration(parsed.teamId)
            .pipe(Effect.orElseSucceed(() => 0));
          candidates.push({ GEMINI_HOME: seatService.resolveSharedAntigravityHome(parsed.teamId) });
          fingerprintParts.push(`shared:${sharedGen}`);
        }
        if (seatMode === "per_member") {
          const activeMembers = yield* teamRepo
            .listMembers(parsed.teamId)
            .pipe(Effect.orElseSucceed(() => [] as const));
          const activeMemberIds = new Set(
            activeMembers.filter((member) => member.status === "active").map((member) => member.id),
          );
          const connectedMembers = yield* seatService
            .listConnectedMemberIds(parsed.teamId)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<TeamMemberId>));
          for (const memberId of [...connectedMembers].sort()) {
            if (!activeMemberIds.has(memberId)) continue;
            const memberAuth = yield* seatService
              .getMemberAuthStatus({ teamId: parsed.teamId, memberId })
              .pipe(Effect.orElseSucceed(() => null));
            if (memberAuth?.connected === true) {
              const memberGen = yield* seatService
                .getMemberAuthGeneration(parsed.teamId, memberId)
                .pipe(Effect.orElseSucceed(() => 0));
              candidates.push({
                GEMINI_HOME: seatService.resolveMemberAntigravityHome(parsed.teamId, memberId),
              });
              fingerprintParts.push(`member:${memberId}:${memberGen}`);
            }
          }
        }
        return {
          fingerprint: fingerprintParts.join("|"),
          seatMode,
          candidates,
        };
      }
      const bindingOpt = yield* assetsRepo
        .getLocalBinding(parsed.teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (
        Option.isNone(bindingOpt) ||
        bindingOpt.value.teamType !== "professional" ||
        bindingOpt.value.antigravitySeatMode !== "per_member"
      ) {
        return null;
      }
      const binding = bindingOpt.value;
      const localConnected = yield* seatService
        .isLocalBindingAntigravityConnected(parsed.teamId)
        .pipe(Effect.orElseSucceed(() => false));
      const localGen = yield* seatService
        .getLocalBindingAuthGeneration(parsed.teamId)
        .pipe(Effect.orElseSucceed(() => 0));
      return {
        fingerprint: [
          "local",
          binding.teamId,
          binding.memberId ?? "",
          binding.antigravitySeatMode,
          binding.antigravityAuthMethod,
          binding.antigravityGcpProject ?? "",
          binding.antigravityGcpLocation ?? "",
          localConnected ? `connected:${localGen}` : "disconnected",
        ].join("|"),
        seatMode: "per_member" as const,
        candidates: localConnected
          ? [{ GEMINI_HOME: seatService.resolveLocalBindingAntigravityHome(parsed.teamId) }]
          : [],
      };
    }),

    prepareForTurn: Effect.fn("TeamProviderManager.prepareForTurn")(function* (input) {
      const parsed = parseTeamProviderInstanceId(input.instanceId);
      if (input.verifiedRunnerTeam !== undefined && isTeamMemberCodexInstanceId(input.instanceId)) {
        return yield* new TeamProviderIsolationError({
          teamId: parsed?.teamId ?? input.verifiedRunnerTeam,
          instanceId: input.instanceId,
          detail: "Per-member Codex ChatGPT accounts cannot be used on attached runner turns.",
        });
      }
      if (
        input.verifiedRunnerTeam !== undefined &&
        isTeamAntigravitySeatInstanceId(input.instanceId)
      ) {
        return yield* new TeamProviderIsolationError({
          teamId: parsed?.teamId ?? input.verifiedRunnerTeam,
          instanceId: input.instanceId,
          detail: "Team Antigravity seats cannot be used on attached runner turns.",
        });
      }
      const runnerProvider =
        input.verifiedRunnerTeam !== undefined && parsed?.teamId === input.verifiedRunnerTeam
          ? (yield* configuredRunnerProviders()).find(
              ({ provider }) =>
                provider.teamId === parsed.teamId &&
                provider.providerInstanceId === parsed.sourceInstanceId &&
                provider.driver === input.driver,
            )
          : undefined;
      if (runnerProvider === undefined) {
        yield* assertProviderAllowedForProject({
          projectId: input.projectId,
          ...(input.repoIdentityKey !== undefined
            ? { repoIdentityKey: input.repoIdentityKey }
            : {}),
          ...(input.repoIdentityKeys !== undefined
            ? { repoIdentityKeys: input.repoIdentityKeys }
            : {}),
          instanceId: input.instanceId,
          ...(input.actingMemberId === undefined ? {} : { actingMemberId: input.actingMemberId }),
          ...(input.isTeamAutomation === true ? { isTeamAutomation: true } : {}),
          ...(input.verifiedRunnerTeam !== undefined ? { isRunnerTurn: true } : {}),
        });
      }

      const teamIdOpt = yield* resolveTeamIdForProject({
        projectId: input.projectId,
        ...(input.repoIdentityKey !== undefined ? { repoIdentityKey: input.repoIdentityKey } : {}),
        ...(input.repoIdentityKeys !== undefined
          ? { repoIdentityKeys: input.repoIdentityKeys }
          : {}),
      });
      const effectiveTeamId = runnerProvider?.provider.teamId ?? Option.getOrNull(teamIdOpt);

      if (effectiveTeamId === null) {
        return {
          teamId: null,
          recycleWarmSession: false,
          turnPrepromptText: "",
          genericThreadPrepromptText: "",
        };
      }

      const recycleWarmSession = false;

      const { turnPrepromptText, genericThreadPrepromptText } =
        yield* resolvePrepromptsForTeamDriver({
          teamId: effectiveTeamId,
          driver: input.driver,
          nativeThreadHasTurns: input.nativeThreadHasTurns,
          ...(runnerProvider === undefined ? {} : { runnerPreprompts: runnerProvider.preprompts }),
        });

      return {
        teamId: effectiveTeamId,
        recycleWarmSession,
        turnPrepromptText,
        genericThreadPrepromptText,
      };
    }),

    getVirtualProviderUpdatedAt: Effect.fn("TeamProviderManager.getVirtualProviderUpdatedAt")(
      function* (virtualInstanceId) {
        const parsed = parseTeamProviderInstanceId(virtualInstanceId);
        if (parsed === null) return null;
        const workspaceOpt = yield* teamRepo
          .getWorkspace()
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(workspaceOpt) && workspaceOpt.value.id === parsed.teamId) {
          const providerOpt = yield* assetsRepo
            .getProviderByInstanceId(parsed.teamId, parsed.sourceInstanceId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          return Option.isSome(providerOpt) ? providerOpt.value.updatedAt : null;
        }
        const bindingOpt = yield* assetsRepo
          .getLocalBinding(parsed.teamId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(bindingOpt)) {
          const match = bindingOpt.value.providers.find(
            (provider) => provider.providerInstanceId === parsed.sourceInstanceId,
          );
          if (match !== undefined) return match.updatedAt;
        }
        const runnerProviders = yield* configuredRunnerProviders();
        const runnerMatch = runnerProviders.find(
          (bundle) =>
            bundle.provider.teamId === parsed.teamId &&
            bundle.provider.providerInstanceId === parsed.sourceInstanceId,
        );
        return runnerMatch?.provider.updatedAt ?? null;
      },
    ),

    issueInternalProxySessionToken: Effect.fn("TeamProviderManager.issueInternalProxySessionToken")(
      function* (input) {
        const parsed = parseTeamProviderInstanceId(input.virtualInstanceId);
        if (parsed === null) return null;
        const workspaceOpt = yield* teamRepo
          .getWorkspace()
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(workspaceOpt) || workspaceOpt.value.id !== parsed.teamId) {
          return null;
        }
        const serverProviderOpt = yield* assetsRepo
          .getProviderByInstanceId(parsed.teamId, parsed.sourceInstanceId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(serverProviderOpt) ||
          !serverProviderOpt.value.enabled ||
          serverProviderOpt.value.deliveryStrategy !== "proxy" ||
          !serverProviderOpt.value.upstreamBaseUrl
        ) {
          return null;
        }
        const token = `t3teamint_${NodeCrypto.randomBytes(32).toString("base64url")}`;
        yield* Ref.update(internalProxySessionTokensRef, (current) => {
          const next = new Map(current);
          for (const [existingToken, record] of next) {
            if (record.providerSessionId === input.providerSessionId) {
              next.delete(existingToken);
            }
          }
          next.set(token, {
            teamId: parsed.teamId,
            sourceInstanceId: parsed.sourceInstanceId,
            memberId: input.memberId,
            isAutomation: input.memberId === null,
            providerSessionId: input.providerSessionId,
            ...(input.runnerAuthorization === undefined
              ? {}
              : { runnerAuthorization: input.runnerAuthorization }),
          });
          return next;
        });
        return teamProxySessionEnvironment(token);
      },
    ),

    revokeInternalProxySessionToken: Effect.fn(
      "TeamProviderManager.revokeInternalProxySessionToken",
    )(function* (providerSessionId) {
      yield* Ref.update(internalProxySessionTokensRef, (current) => {
        let changed = false;
        const next = new Map(current);
        for (const [token, record] of next) {
          if (record.providerSessionId === providerSessionId) {
            next.delete(token);
            changed = true;
          }
        }
        return changed ? next : current;
      });
    }),

    revokeRunnerProxyToken: Effect.fn("TeamProviderManager.revokeRunnerProxyToken")(
      function* (token, providerSessionId) {
        return yield* Ref.modify(internalProxySessionTokensRef, (current) => {
          const record = current.get(token);
          if (
            record?.runnerAuthorization === undefined ||
            record.providerSessionId !== providerSessionId
          ) {
            return [false, current] as const;
          }
          const next = new Map(current);
          next.delete(token);
          return [true, next] as const;
        });
      },
    ),

    verifyInternalProxyToken: Effect.fn("TeamProviderManager.verifyInternalProxyToken")(
      function* (token, providerInstanceId) {
        const tokens = yield* Ref.get(internalProxySessionTokensRef);
        const presentedBytes = textEncoder.encode(token);
        for (const [expected, record] of tokens) {
          const expectedBytes = textEncoder.encode(expected);
          if (
            presentedBytes.byteLength === expectedBytes.byteLength &&
            NodeCrypto.timingSafeEqual(presentedBytes, expectedBytes)
          ) {
            if (
              providerInstanceId !== undefined &&
              record.sourceInstanceId !== providerInstanceId
            ) {
              return null;
            }
            if (record.runnerAuthorization !== undefined && !(yield* record.runnerAuthorization)) {
              yield* Ref.update(internalProxySessionTokensRef, (current) => {
                const next = new Map(current);
                next.delete(expected);
                return next;
              });
              return null;
            }
            return {
              teamId: record.teamId,
              sourceInstanceId: record.sourceInstanceId,
              memberId: record.memberId,
              isAutomation: record.isAutomation,
              isRunnerTurn: record.runnerAuthorization !== undefined,
            };
          }
        }
        return null;
      },
    ),
  });
});

export const layer = Layer.effect(TeamProviderManager, make);
