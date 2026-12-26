import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { IsoDateTime, NonNegativeInt, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  TeamViewId,
  TEAM_SERVER_SESSION_TOKEN_PENDING,
  TeamId,
  TeamMemberId,
  TeamProviderId,
  TeamPrepromptId,
  TeamSkillId,
  TeamSkillSlug,
  makeTeamAntigravitySeatInstanceId,
  makeTeamMemberCodexInstanceId,
  makeTeamProviderInstanceId,
  type TeamProvider,
} from "@t3tools/contracts/team";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { materializeTeamProfileAssets } from "./TeamProfileMaterializer.ts";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe, expect, it } from "@effect/vitest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  antigravityAuthConfigIssue,
  buildAntigravityAcpSpawnInput,
} from "../provider/antigravityAuthSupport.ts";
import * as TeamAntigravitySeatService from "./TeamAntigravitySeatService.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import * as TeamMemberCodexService from "./TeamMemberCodexService.ts";
import * as TeamProviderManager from "./TeamProviderManager.ts";
import * as TeamRepository from "./TeamRepository.ts";

const makeTestLayer = () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-pm-test-" }).pipe(
    Layer.provideMerge(platform),
  );
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(config));
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(config));
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const assetsRepo = TeamAssetsRepository.layer.pipe(Layer.provide(persistence));
  const memberCodex = TeamMemberCodexService.layer.pipe(
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(persistence),
    Layer.provideMerge(config),
  );
  const antigravitySeat = TeamAntigravitySeatService.TeamAntigravitySeatServiceLive.pipe(
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(persistence),
    Layer.provideMerge(config),
  );
  const manager = TeamProviderManager.layer.pipe(
    Layer.provideMerge(antigravitySeat),
    Layer.provideMerge(memberCodex),
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(secrets),
    Layer.provideMerge(config),
  );
  return Layer.mergeAll(
    manager,
    antigravitySeat,
    memberCodex,
    assetsRepo,
    teamRepo,
    secrets,
    config,
    persistence,
  );
};

const makeTeamProvider = (
  id: string,
  driver: string,
  deliveryStrategy: "proxy" | "remote-only",
): TeamProvider => ({
  id: TeamProviderId.make(`tp-${id}`),
  teamId: TeamId.make("team-1"),
  providerInstanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  displayName: `Team ${id}`,
  deliveryStrategy,
  hasSecret: deliveryStrategy !== "remote-only",
  upstreamBaseUrl: deliveryStrategy === "proxy" ? "https://upstream.example/v1" : null,
  apiKeyHeader: null,
  apiKeyPrefix: null,
  config: {},
  enabled: true,
  updatedByMemberId: TeamMemberId.make("member-alice"),
  createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
});

describe("TeamProviderManager compliance", () => {
  it.effect.each(["personal", "professional"] as const)(
    "isolates providers for %s projects",
    (teamType) =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const teamId = TeamId.make("team-1");
        const projectId = ProjectId.make("project-1");
        const personal = ProviderInstanceId.make("codex");
        const shared = makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("company-api"));
        yield* manager.syncLocalTeamBinding({
          teamId,
          teamType,
          teamName: "Team",
          teamServerUrl: "http://127.0.0.1:1",
          providers: [makeTeamProvider("company-api", "codex", "proxy")],
          projects: [
            { localProjectId: projectId, teamProjectId: projectId, repoIdentityKey: null },
          ],
          assetsRevision: NonNegativeInt.make(0),
        });
        if (teamType === "personal") {
          const assets = yield* TeamAssetsRepository.TeamAssetsRepository;
          expect(Option.getOrThrow(yield* assets.getLocalBinding(teamId)).providers).toEqual([]);
        }
        expect(
          Option.getOrNull(yield* manager.resolveProfessionalTeamIdForProject({ projectId })),
        ).toBe(teamType === "professional" ? teamId : null);
        expect(Option.getOrNull(yield* manager.resolveProfessionalTeamIdForHost())).toBeNull();
        const localResult = yield* Effect.result(
          manager.assertProviderAllowedForProject({ projectId, instanceId: personal }),
        );
        const sharedResult = yield* Effect.result(
          manager.assertProviderAllowedForProject({ projectId, instanceId: shared }),
        );
        expect(localResult._tag).toBe(teamType === "personal" ? "Success" : "Failure");
        expect(sharedResult._tag).toBe(teamType === "personal" ? "Failure" : "Success");
        expect(
          (yield* Effect.result(
            manager.assertProviderAllowedForProject({
              projectId: ProjectId.make("unassigned"),
              instanceId: personal,
            }),
          ))._tag,
        ).toBe("Success");
        expect(
          (yield* Effect.result(
            manager.assertProviderAllowedForProject({
              projectId: ProjectId.make("unassigned"),
              instanceId: shared,
            }),
          ))._tag,
        ).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect.each(["personal", "professional"] as const)(
    "%s hubs enforce local versus API provider isolation on unassigned projects",
    (teamType) =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at) VALUES ('team-1', 1, 'Hub', ${TeamViewId.make("default")}, ${teamType}, '2026-01-01', '2026-01-01')`;
        const projectId = ProjectId.make("unassigned");
        const instanceId = ProviderInstanceId.make("personal-account");
        expect(Option.getOrNull(yield* manager.resolveProfessionalTeamIdForHost())).toBe(
          teamType === "professional" ? "team-1" : null,
        );
        expect(
          Option.getOrNull(yield* manager.resolveProfessionalTeamIdForProject({ projectId })),
        ).toBe(teamType === "professional" ? "team-1" : null);
        expect(
          (yield* Effect.result(manager.assertProviderAllowedForProject({ projectId, instanceId })))
            ._tag,
        ).toBe(teamType === "personal" ? "Success" : "Failure");
        expect(
          (yield* Effect.result(
            manager.prepareForTurn({
              projectId,
              instanceId,
              driver: ProviderDriverKind.make("codex"),
              nativeThreadHasTurns: false,
            }),
          ))._tag,
        ).toBe(teamType === "personal" ? "Success" : "Failure");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect.each(["hub-workspace", "local-binding"] as const)(
    "turn preparation fails closed on a %s lookup failure after startup",
    (failure) =>
      Effect.gen(function* () {
        const teamRepo = yield* TeamRepository.TeamRepository;
        const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
        const sql = yield* SqlClient.SqlClient;
        const teamId = TeamId.make("team-1");
        const projectId = ProjectId.make("project-1");
        const local = failure === "local-binding";
        if (local) {
          yield* assetsRepo.upsertLocalBinding({
            teamId,
            teamType: "professional",
            teamName: "API team",
            teamServerUrl: "http://127.0.0.1:1",
            tokenSecretKey: null,
            providers: [],
            projects: [
              { localProjectId: projectId, teamProjectId: projectId, repoIdentityKey: null },
            ],
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
        } else {
          yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at) VALUES (${teamId}, 1, 'Hub', 'default', 'professional', '2026-01-01', '2026-01-01')`;
        }
        const failing = yield* Ref.make(false);
        const built = yield* Layer.build(
          Layer.fresh(TeamProviderManager.layer).pipe(
            Layer.provide(
              Layer.succeed(TeamRepository.TeamRepository, {
                ...teamRepo,
                getWorkspace: () =>
                  Ref.get(failing).pipe(
                    Effect.flatMap((enabled) =>
                      enabled && !local
                        ? Effect.fail(
                            new TeamRepository.TeamRepositoryError({
                              operation: "getWorkspace",
                              cause: "injected lookup failure",
                            }),
                          )
                        : teamRepo.getWorkspace(),
                    ),
                  ),
              }),
            ),
            Layer.provide(
              Layer.succeed(TeamAssetsRepository.TeamAssetsRepository, {
                ...assetsRepo,
                getLocalBinding: (id) =>
                  Ref.get(failing).pipe(
                    Effect.flatMap((enabled) =>
                      enabled && local
                        ? Effect.fail(
                            new TeamAssetsRepository.TeamAssetsRepositoryError({
                              operation: "getLocalBinding",
                              cause: "injected lookup failure",
                            }),
                          )
                        : assetsRepo.getLocalBinding(id),
                    ),
                  ),
              }),
            ),
          ),
        );
        const manager = Context.get(built, TeamProviderManager.TeamProviderManager);
        expect(Option.getOrThrow(yield* manager.resolveTeamIdForProject({ projectId }))).toBe(
          teamId,
        );
        yield* Ref.set(failing, true);
        expect(
          yield* Effect.result(
            manager.prepareForTurn({
              projectId,
              instanceId: ProviderInstanceId.make("personal-account"),
              driver: ProviderDriverKind.make("codex"),
              nativeThreadHasTurns: false,
            }),
          ),
        ).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: local ? "TeamAssetsRepositoryError" : "TeamRepositoryError",
          },
        });
        if (!local) {
          expect(yield* Effect.result(manager.resolveProfessionalTeamIdForHost())).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "TeamRepositoryError" },
          });
        }
        expect(
          yield* Effect.result(manager.resolveProfessionalTeamIdForProject({ projectId })),
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: local ? "TeamAssetsRepositoryError" : "TeamRepositoryError" },
        });
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect.each(["host", "local-binding"] as const)(
    "keeps existing Personal Team pre-prompts inert on %s for Codex and generic local turns",
    (location) =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const assets = yield* TeamAssetsRepository.TeamAssetsRepository;
        const sql = yield* SqlClient.SqlClient;
        const teamId = TeamId.make("personal-preprompts");
        const projectId = ProjectId.make("personal-project");
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");
        const preprompts = (["turn", "thread"] as const).map((scope) => ({
          id: TeamPrepromptId.make(`legacy-${scope}`),
          teamId,
          name: `Legacy ${scope}`,
          providerDriver: "*" as const,
          injectionScope: scope,
          content: "INJECT_WITHOUT_OWNER_APPROVAL",
          enabled: true,
          revision: NonNegativeInt.make(1),
          contentHash: "legacy",
          updatedByMemberId: TeamMemberId.make("promoted-owner"),
          createdAt: now,
          updatedAt: now,
        }));
        if (location === "host") {
          yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at) VALUES (${teamId}, 1, 'Personal', 'default', 'personal', ${now}, ${now})`;
          yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES ('promoted-owner', ${teamId}, 'colleague', 'owner', 'active', ${now}, ${now})`;
          for (const preprompt of preprompts) yield* assets.upsertPreprompt({ ...preprompt, now });
        } else {
          yield* assets.upsertLocalBinding({
            teamId,
            teamType: "personal",
            teamName: "Personal",
            teamServerUrl: "http://127.0.0.1:1",
            tokenSecretKey: null,
            providers: [],
            projects: [
              { localProjectId: projectId, teamProjectId: projectId, repoIdentityKey: null },
            ],
            preprompts,
            updatedAt: now,
          });
        }
        for (const driver of ["codex", "acpRegistry"] as const) {
          const prepared = yield* manager.prepareForTurn({
            projectId,
            instanceId: ProviderInstanceId.make("own-account"),
            driver: ProviderDriverKind.make(driver),
            nativeThreadHasTurns: false,
          });
          expect(prepared.teamId).toBe(teamId);
          expect(prepared.turnPrepromptText).toBe("");
          expect(prepared.genericThreadPrepromptText).toBe("");
        }
        if (location !== "host") {
          expect(yield* manager.syncLocalAssetsDelta(teamId, { forceFull: true })).toBe(0);
          yield* manager.syncLocalTeamBinding({
            teamId,
            teamType: "personal",
            teamName: "Personal",
            teamServerUrl: "http://127.0.0.1:1",
            providers: [],
            projects: [],
            assetsRevision: NonNegativeInt.make(2),
          });
          expect(Option.getOrThrow(yield* assets.getLocalBinding(teamId)).preprompts).toEqual([]);
        }
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect("startup disables legacy OAuth-only secrets while preserving authorized API keys", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const assets = yield* TeamAssetsRepository.TeamAssetsRepository;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, created_at, updated_at) VALUES ('team-1', 1, 'Upgraded', 'default', '2026-01-01', '2026-01-01')`;
      yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES ('member-alice', 'team-1', 'alice', 'owner', 'active', '2026-01-01', '2026-01-01')`;
      for (const id of ["legacy", "authorized"]) {
        yield* assets.upsertProvider({
          ...makeTeamProvider(id, "codex", "proxy"),
          secretKey: id,
          now: "2026-01-01T00:00:00Z",
        });
        yield* secrets.set(
          id,
          new TextEncoder().encode(
            JSON.stringify(
              id === "legacy"
                ? { oauthAccessToken: "consumer-access", oauthRefreshToken: "consumer-refresh" }
                : { apiKey: " authorized-api-key " },
            ),
          ),
        );
      }
      yield* Layer.build(Layer.fresh(TeamProviderManager.layer));
      const retired = Option.getOrThrow(
        yield* assets.getProviderByInstanceId(
          TeamId.make("team-1"),
          ProviderInstanceId.make("legacy"),
        ),
      );
      expect(retired.enabled).toBe(false);
      expect(retired.secretKey).toBeNull();
      expect(Option.isNone(yield* secrets.get("legacy"))).toBe(true);
      const authorized = Option.getOrThrow(
        yield* assets.getProviderByInstanceId(
          TeamId.make("team-1"),
          ProviderInstanceId.make("authorized"),
        ),
      );
      expect(authorized.enabled).toBe(true);
      expect(
        JSON.parse(new TextDecoder().decode(Option.getOrThrow(yield* secrets.get("authorized")))),
      ).toEqual({ apiKey: "authorized-api-key" });

      // Subsequent startup skips rewriting already-canonical secrets.
      let setCalls = 0;
      const countingStore = {
        ...secrets,
        set: (name: string, value: Uint8Array) => {
          setCalls += 1;
          return secrets.set(name, value);
        },
      };
      yield* Layer.build(
        Layer.fresh(TeamProviderManager.layer).pipe(
          Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, countingStore)),
        ),
      );
      expect(setCalls).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect.each(["get", "set"] as const)(
    "startup contains secret-store %s failures, quarantines execution, and retries cleanup",
    (operation) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const assets = yield* TeamAssetsRepository.TeamAssetsRepository;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, created_at, updated_at) VALUES ('team-1', 1, 'Upgraded', 'default', '2026-01-01', '2026-01-01')`;
        yield* sql`INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at) VALUES ('member-alice', 'team-1', 'alice', 'owner', 'active', '2026-01-01', '2026-01-01')`;
        for (const id of ["affected", "healthy"]) {
          yield* assets.upsertProvider({
            ...makeTeamProvider(id, "codex", "proxy"),
            secretKey: id,
            now: "2026-01-01T00:00:00Z",
          });
          yield* secrets.set(
            id,
            new TextEncoder().encode(
              JSON.stringify({
                apiKey: " authorized-api-key ",
                oauthRefreshToken: "legacy-refresh",
              }),
            ),
          );
        }
        const failingStore = {
          ...secrets,
          get: (name: string) =>
            operation === "get" && name === "affected"
              ? Effect.fail(
                  new ServerSecretStore.SecretStoreReadError({
                    resource: name,
                    cause: "injected read failure",
                  }),
                )
              : secrets.get(name),
          set: (name: string, value: Uint8Array) =>
            operation === "set" && name === "affected"
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: "injected write failure",
                  }),
                )
              : secrets.set(name, value),
        };
        const built = yield* Layer.build(
          Layer.fresh(TeamProviderManager.layer).pipe(
            Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, failingStore)),
          ),
        );
        const manager = Context.get(built, TeamProviderManager.TeamProviderManager);
        const affected = Option.getOrThrow(
          yield* assets.getProviderByInstanceId(
            TeamId.make("team-1"),
            ProviderInstanceId.make("affected"),
          ),
        );
        expect(affected.enabled).toBe(false);
        expect(affected.secretKey).toBe("affected");
        expect(
          Option.getOrThrow(
            yield* assets.getProviderByInstanceId(
              TeamId.make("team-1"),
              ProviderInstanceId.make("healthy"),
            ),
          ).enabled,
        ).toBe(true);
        expect(
          (yield* Effect.result(
            manager.prepareForTurn({
              projectId: ProjectId.make("unassigned"),
              instanceId: makeTeamProviderInstanceId(
                TeamId.make("team-1"),
                ProviderInstanceId.make("affected"),
              ),
              driver: ProviderDriverKind.make("codex"),
              nativeThreadHasTurns: false,
            }),
          ))._tag,
        ).toBe("Failure");
        yield* Layer.build(Layer.fresh(TeamProviderManager.layer));
        expect(
          JSON.parse(new TextDecoder().decode(Option.getOrThrow(yield* secrets.get("affected")))),
        ).toEqual({ apiKey: "authorized-api-key" });
        expect(
          Option.getOrThrow(
            yield* assets.getProviderByInstanceId(
              TeamId.make("team-1"),
              ProviderInstanceId.make("affected"),
            ),
          ).enabled,
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect("startup retires materialized OAuth files without touching personal credentials", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const teamId = TeamId.make("legacy");
      const personalFile = path.join(config.stateDir, "personal-credentials.json");
      yield* fs.writeFileString(personalFile, "personal-secret");
      const tokenPaths: string[] = [];
      for (const driver of ["claudeAgent", "antigravity"] as const) {
        const source = ProviderInstanceId.make(driver);
        const profile = yield* materializeTeamProfileAssets({
          stateDir: config.stateDir,
          teamId,
          driver: ProviderDriverKind.make(driver),
          virtualInstanceId: makeTeamProviderInstanceId(teamId, source),
          skills: [],
          preprompts: [],
          revision: 1,
        });
        for (const tokenFile of profile.ephemeralTokenFiles) {
          yield* fs.makeDirectory(path.dirname(tokenFile), { recursive: true });
          yield* fs.writeFileString(tokenFile, "legacy-access-token");
          tokenPaths.push(tokenFile);
        }
        yield* sql`INSERT INTO team_retired_provider_profiles VALUES (${teamId}, ${source}, ${driver})`;
      }
      yield* Layer.build(Layer.fresh(TeamProviderManager.layer));
      for (const tokenFile of tokenPaths) expect(yield* fs.exists(tokenFile)).toBe(false);
      expect(yield* fs.readFileString(personalFile)).toBe("personal-secret");
      expect(yield* sql`SELECT * FROM team_retired_provider_profiles`).toEqual([]);
      const tokenFile = tokenPaths[0]!;
      const profileDir = path.dirname(tokenFile);
      const personalDir = path.join(config.stateDir, "personal-profile");
      yield* fs.makeDirectory(personalDir);
      const personalToken = path.join(personalDir, ".credentials.json");
      yield* fs.writeFileString(personalToken, "personal-token");
      yield* fs.remove(profileDir, { recursive: true });
      yield* fs.symlink(personalDir, profileDir);
      yield* sql`INSERT INTO team_retired_provider_profiles VALUES (${teamId}, 'claudeAgent', 'claudeAgent')`;
      yield* Layer.build(Layer.fresh(TeamProviderManager.layer));
      expect(yield* fs.readFileString(personalToken)).toBe("personal-token");
      expect((yield* sql`SELECT * FROM team_retired_provider_profiles`).length).toBe(1);
      yield* fs.remove(profileDir);
      yield* fs.makeDirectory(profileDir);
      yield* fs.writeFileString(tokenFile, "retired-token");
      yield* Layer.build(Layer.fresh(TeamProviderManager.layer));
      expect(yield* fs.exists(tokenFile)).toBe(false);
      expect(yield* sql`SELECT * FROM team_retired_provider_profiles`).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect(
    "provisions antigravity proxy with ephemeral GEMINI_API_KEY precedence and strips ambient ANTHROPIC_AUTH_TOKEN",
    () =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const teamRepo = yield* TeamRepository.TeamRepository;
        const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
        const teamId = TeamId.make("team-proxy-env");
        const ownerId = TeamMemberId.make("member-owner");
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        yield* teamRepo.initializeWorkspace({
          team: {
            id: teamId,
            name: "Acme",
            teamType: "professional",
            creatorMemberId: ownerId,
            defaultViewId: TeamViewId.make("view-default"),
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: ownerId,
            teamId,
            pseudo: "alice",
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: "sess-owner" as never,
        });

        yield* assetsRepo.upsertProvider({
          id: TeamProviderId.make("tp-agy"),
          teamId,
          providerInstanceId: ProviderInstanceId.make("team-gemini"),
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Team Antigravity",
          deliveryStrategy: "proxy",
          upstreamBaseUrl: "https://generativelanguage.googleapis.com",
          apiKeyHeader: "x-goog-api-key",
          apiKeyPrefix: "",
          secretKey: "team-secret-agy",
          config: {},
          enabled: true,
          updatedByMemberId: ownerId,
          now,
        });
        yield* assetsRepo.upsertProvider({
          id: TeamProviderId.make("tp-claude"),
          teamId,
          providerInstanceId: ProviderInstanceId.make("team-claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Team Claude",
          deliveryStrategy: "proxy",
          upstreamBaseUrl: "https://train.msldev.io",
          apiKeyHeader: "Authorization",
          apiKeyPrefix: "Bearer ",
          secretKey: "team-secret-claude",
          config: {},
          enabled: true,
          updatedByMemberId: ownerId,
          now,
        });

        const virtualConfigs = yield* manager.getVirtualProviderConfigs;
        const agyId = makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("team-gemini"));
        const claudeId = makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("team-claude"));
        const agyConfig = virtualConfigs[agyId];
        const claudeConfig = virtualConfigs[claudeId];
        expect(agyConfig).toBeDefined();
        expect(claudeConfig).toBeDefined();

        // Ambient ANTHROPIC_AUTH_TOKEN is explicitly stripped to empty string.
        const claudeAuthTokenEnv = claudeConfig!.environment?.find(
          (entry) => entry.name === "ANTHROPIC_AUTH_TOKEN",
        );
        expect(claudeAuthTokenEnv).toEqual({
          name: "ANTHROPIC_AUTH_TOKEN",
          value: "",
          sensitive: false,
        });

        // Antigravity placeholder satisfies antigravityAuthConfigIssue, while an ephemeral session
        // GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL always win over the pending placeholder.
        const agyRawConfig = (agyConfig!.config ?? {}) as Record<string, unknown>;
        expect(agyRawConfig.authMethod).toBe("gemini-api-key");
        expect(agyRawConfig.apiKey).toBe(TEAM_SERVER_SESSION_TOKEN_PENDING);
        const agyAuth = {
          authMethod: "gemini-api-key" as const,
          apiKey: String(agyRawConfig.apiKey),
          gcpProject: "",
          gcpLocation: "",
        };
        expect(antigravityAuthConfigIssue(agyAuth)).toBeNull();

        const proxyUrl = agyConfig!.environment?.find(
          (entry) => entry.name === "GOOGLE_GEMINI_BASE_URL",
        )?.value;
        expect(proxyUrl).toContain("/api/team/provider-proxy/team-gemini");
        if (typeof proxyUrl !== "string") {
          throw new Error("Expected string GOOGLE_GEMINI_BASE_URL on antigravity virtual config");
        }

        const spawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "/usr/bin/agy" },
          profile: {
            platform: "linux",
            geminiHome: "/tmp/gemini-home",
            acpDirectory: "/tmp/gemini-home/antigravity-acp",
            tokenPath: "/tmp/gemini-home/antigravity-acp/acp_token.json",
            browserCommand: "'/usr/bin/node' -e ''",
          },
          cwd: "/tmp/work",
          baseEnv: {
            GOOGLE_GEMINI_BASE_URL: proxyUrl,
            GEMINI_API_KEY: "t3teamint_ephemeral_token_123",
          },
          auth: agyAuth,
        });
        expect(spawn.env?.GEMINI_API_KEY).toBe("t3teamint_ephemeral_token_123");
        expect(spawn.env?.GOOGLE_GEMINI_BASE_URL).toBe(proxyUrl);

        // Personal explicit API key still overrides any ambient GEMINI_API_KEY.
        const personalSpawn = buildAntigravityAcpSpawnInput({
          installation: { executablePath: "/usr/bin/agy" },
          profile: {
            platform: "linux",
            geminiHome: "/tmp/gemini-home",
            acpDirectory: "/tmp/gemini-home/antigravity-acp",
            tokenPath: "/tmp/gemini-home/antigravity-acp/acp_token.json",
            browserCommand: "'/usr/bin/node' -e ''",
          },
          cwd: "/tmp/work",
          baseEnv: { GEMINI_API_KEY: "ambient-should-not-win" },
          auth: {
            authMethod: "gemini-api-key",
            apiKey: "explicit-personal-key",
            gcpProject: "",
            gcpLocation: "",
          },
        });
        expect(personalSpawn.env?.GEMINI_API_KEY).toBe("explicit-personal-key");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces strict per-member Codex isolation, graceful partial adoption, team-automation denial, and credential purge",
    () =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const memberCodex = yield* TeamMemberCodexService.TeamMemberCodexService;
        const teamRepo = yield* TeamRepository.TeamRepository;
        const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const teamId = TeamId.make("team-member-codex");
        const aliceId = TeamMemberId.make("member-alice");
        const bobId = TeamMemberId.make("member-bob");
        const projectId = ProjectId.make("proj-1");
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        yield* teamRepo.initializeWorkspace({
          team: {
            id: teamId,
            name: "Acme",
            teamType: "professional",
            creatorMemberId: aliceId,
            defaultViewId: TeamViewId.make("view-default"),
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: aliceId,
            teamId,
            pseudo: "alice",
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: "sess-alice" as never,
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at)
          VALUES (${bobId}, ${teamId}, 'bob', 'regular', 'active', ${now}, ${now})
        `;
        yield* teamRepo.setAllowMemberCodexLogin({
          teamId,
          allowMemberCodexLogin: true,
          updatedAt: now,
        });
        yield* assetsRepo.upsertProvider({
          id: TeamProviderId.make("tp-claude"),
          teamId,
          providerInstanceId: ProviderInstanceId.make("company-claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Company Claude",
          deliveryStrategy: "proxy",
          upstreamBaseUrl: "https://train.msldev.io",
          apiKeyHeader: "Authorization",
          apiKeyPrefix: "Bearer ",
          secretKey: "team-secret-claude",
          config: {},
          enabled: true,
          updatedByMemberId: aliceId,
          now,
        });
        yield* assetsRepo.upsertSkill({
          id: TeamSkillId.make("skill-codex-1"),
          teamId,
          slug: TeamSkillSlug.make("team-codex-rule"),
          providerDriver: ProviderDriverKind.make("codex"),
          skillMd: "---\nname: team-codex-rule\ndescription: Team rule\n---\n# Team rule\n",
          references: [],
          enabled: true,
          contentHash: "hash-1",
          updatedByMemberId: aliceId,
          now,
        });
        yield* assetsRepo.upsertPreprompt({
          id: TeamPrepromptId.make("pp-codex-1"),
          teamId,
          name: "Codex Standards",
          providerDriver: ProviderDriverKind.make("codex"),
          injectionScope: "thread",
          content: "Always run tests before merging.",
          enabled: true,
          contentHash: "hash-pp-1",
          updatedByMemberId: aliceId,
          now,
        });

        const memberCodexId = makeTeamMemberCodexInstanceId(teamId);
        const claudeId = makeTeamProviderInstanceId(
          teamId,
          ProviderInstanceId.make("company-claude"),
        );

        // Virtual provider config appears when enabled on the Professional Team server.
        const virtualConfigs = yield* manager.getVirtualProviderConfigs;
        expect(virtualConfigs[memberCodexId]).toBeDefined();
        expect(virtualConfigs[memberCodexId]!.driver).toBe("codex");

        const makeFakeJwt = (claims: Record<string, unknown>) =>
          `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}.sig`;

        // Write valid isolated ChatGPT Business Premium auth.json only for Alice.
        const aliceCodexHome = memberCodex.resolveMemberCodexHome(teamId, aliceId);
        const bobCodexHome = memberCodex.resolveMemberCodexHome(teamId, bobId);
        expect(aliceCodexHome).not.toBe(bobCodexHome);
        yield* fs.makeDirectory(aliceCodexHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(aliceCodexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "alice-chatgpt-access-token",
              id_token: makeFakeJwt({
                email: "alice@acme.com",
                "https://api.openai.com/auth": { chatgpt_plan_type: "self_serve_business_prolite" },
              }),
            },
          }),
        );

        // Consumer personal ChatGPT plan (e.g. "plus") MUST be rejected for Bob.
        yield* fs.makeDirectory(bobCodexHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(bobCodexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "bob-consumer-plus-token",
              id_token: makeFakeJwt({
                email: "bob@gmail.com",
                "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
              }),
            },
          }),
        );

        // Alice can run on member-codex and receives strictly Alice's isolated CODEX_HOME with team assets.
        const aliceEnv = yield* manager.resolveMemberCodexSessionEnvironment({
          virtualInstanceId: memberCodexId,
          actingMemberId: aliceId,
        });
        expect(aliceEnv?.CODEX_HOME).toBe(aliceCodexHome);
        expect(aliceEnv?.OPENAI_API_KEY).toBe("");
        expect(yield* fs.exists(path.join(aliceCodexHome, "AGENTS.md"))).toBe(true);
        expect(
          yield* fs.exists(path.join(aliceCodexHome, "skills", "team-codex-rule", "SKILL.md")),
        ).toBe(true);

        // Omitting actingMemberId MUST fail closed (never fail open).
        const missingPrincipalResult = yield* Effect.result(
          manager.assertProviderAllowedForProject({
            projectId,
            instanceId: memberCodexId,
          }),
        );
        expect(missingPrincipalResult._tag).toBe("Failure");

        // Bob (consumer Plus plan only) CANNOT execute on member-codex (fails closed, never uses Alice's auth).
        const bobCodexResult = yield* Effect.result(
          manager.resolveMemberCodexSessionEnvironment({
            virtualInstanceId: memberCodexId,
            actingMemberId: bobId,
          }),
        );
        expect(bobCodexResult._tag).toBe("Failure");

        // Graceful partial adoption: Bob CAN still use other Team Providers (e.g. company-claude).
        yield* manager.assertProviderAllowedForProject({
          projectId,
          instanceId: claudeId,
          actingMemberId: bobId,
        });

        // Team-owned scheduled tasks CANNOT use per-member Codex auth when no team automation Codex account is connected.
        const automationResultBefore = yield* Effect.result(
          manager.prepareForTurn({
            projectId,
            instanceId: memberCodexId,
            driver: ProviderDriverKind.make("codex"),
            nativeThreadHasTurns: false,
            isTeamAutomation: true,
          }),
        );
        expect(automationResultBefore._tag).toBe("Failure");

        // Configuring a dedicated Team Automation Codex account enables team-owned scheduled threads
        // in their own isolated CODEX_HOME while STILL blocking disconnected human members (Bob).
        const automationCodexHome = memberCodex.resolveAutomationCodexHome(teamId);
        expect(automationCodexHome).not.toBe(aliceCodexHome);
        expect(automationCodexHome).not.toBe(bobCodexHome);
        yield* fs.makeDirectory(automationCodexHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(automationCodexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "team-automation-chatgpt-access-token",
              id_token: makeFakeJwt({
                email: "codex-bot@acme.com",
                "https://api.openai.com/auth": { chatgpt_plan_type: "self_serve_business_prolite" },
              }),
            },
          }),
        );
        expect(yield* memberCodex.getAutomationCodexStatus(teamId)).toMatchObject({
          connected: true,
          planType: "self_serve_business_prolite",
        });
        const automationEnv = yield* manager.resolveMemberCodexSessionEnvironment({
          virtualInstanceId: memberCodexId,
          actingMemberId: null,
          isTeamAutomation: true,
        });
        expect(automationEnv?.CODEX_HOME).toBe(automationCodexHome);
        expect(automationEnv?.OPENAI_API_KEY).toBe("");
        expect(yield* fs.exists(path.join(automationCodexHome, "AGENTS.md"))).toBe(true);
        expect(
          yield* fs.exists(path.join(automationCodexHome, "skills", "team-codex-rule", "SKILL.md")),
        ).toBe(true);

        // Bob (disconnected human member) STILL cannot use the team automation Codex account!
        const bobStillBlocked = yield* Effect.result(
          manager.resolveMemberCodexSessionEnvironment({
            virtualInstanceId: memberCodexId,
            actingMemberId: bobId,
          }),
        );
        expect(bobStillBlocked._tag).toBe("Failure");

        for (const [mode, plan] of [
          ["chatgpt", "prolite"],
          ["chatgpt", "self_serve_business_unknown"],
          ["api_key", "self_serve_business_prolite"],
        ]) {
          yield* fs.writeFileString(
            path.join(bobCodexHome, "auth.json"),
            JSON.stringify({
              auth_mode: mode,
              tokens: {
                id_token: makeFakeJwt({
                  "https://api.openai.com/auth": { chatgpt_plan_type: plan },
                }),
              },
            }),
          );
          expect(yield* memberCodex.getMemberCodexStatus(teamId, bobId)).toBeNull();
        }

        // Disconnecting team automation Codex bumps auth generation, purges its isolated profile, and blocks scheduled tasks.
        const autoGenBefore = yield* manager.getMemberCodexAuthGeneration({
          virtualInstanceId: memberCodexId,
          isTeamAutomation: true,
        });
        const disconnectedAutomation = yield* memberCodex.disconnectAutomation({ teamId });
        expect(disconnectedAutomation).toBe(true);
        const autoGenAfter = yield* manager.getMemberCodexAuthGeneration({
          virtualInstanceId: memberCodexId,
          isTeamAutomation: true,
        });
        expect(autoGenAfter).not.toBe(autoGenBefore);
        expect(yield* fs.exists(path.join(automationCodexHome, "auth.json"))).toBe(false);
        const automationAfterDisconnect = yield* Effect.result(
          manager.resolveMemberCodexSessionEnvironment({
            virtualInstanceId: memberCodexId,
            actingMemberId: null,
            isTeamAutomation: true,
          }),
        );
        expect(automationAfterDisconnect._tag).toBe("Failure");

        // Disconnecting Alice bumps auth generation, purges her isolated Codex profile, and immediately blocks execution.
        const aliceGenBefore = yield* manager.getMemberCodexAuthGeneration({
          virtualInstanceId: memberCodexId,
          actingMemberId: aliceId,
        });
        const disconnected = yield* memberCodex.disconnectMember({ teamId, memberId: aliceId });
        expect(disconnected).toBe(true);
        const aliceGenAfter = yield* manager.getMemberCodexAuthGeneration({
          virtualInstanceId: memberCodexId,
          actingMemberId: aliceId,
        });
        expect(aliceGenAfter).not.toBe(aliceGenBefore);
        expect(yield* fs.exists(path.join(aliceCodexHome, "auth.json"))).toBe(false);
        const aliceAfterDisconnect = yield* Effect.result(
          manager.resolveMemberCodexSessionEnvironment({
            virtualInstanceId: memberCodexId,
            actingMemberId: aliceId,
          }),
        );
        expect(aliceAfterDisconnect._tag).toBe("Failure");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "exposes team:<teamId>:member-codex on local bindings when organization ChatGPT auth is configured locally and purges on disable/remove",
    () =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const memberCodex = yield* TeamMemberCodexService.TeamMemberCodexService;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const teamId = TeamId.make("team-local-codex");
        const localProjectId = ProjectId.make("proj-local-codex");
        const teamProjectId = ProjectId.make("proj-team-codex");
        const claudeProvider = makeTeamProvider("company-claude", "claudeAgent", "proxy");
        const memberCodexId = makeTeamMemberCodexInstanceId(teamId);
        const now = IsoDateTime.make("2026-12-11T10:00:00.000Z");

        const makeFakeJwt = (payload: Record<string, unknown>) =>
          `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.sig`;

        // Sync local binding with allowMemberCodexLogin: true (no local ChatGPT auth yet).
        const syncedInitial = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId,
          teamName: "Acme Local",
          teamServerUrl: "https://team.acme.example",
          memberToken: "t3tls_local_token",
          providers: [claudeProvider],
          projects: [
            {
              localProjectId,
              teamProjectId,
              repoIdentityKey: "github.com/acme/app",
            },
          ],
          assetsRevision: NonNegativeInt.make(0),
          allowMemberCodexLogin: true,
        });
        expect(syncedInitial.synced).toBe(true);
        expect(syncedInitial.virtualInstanceIds).not.toContain(memberCodexId);

        // Before connecting local ChatGPT account, member-codex is not exposed and fails closed.
        const configsBefore = yield* manager.getVirtualProviderConfigs;
        expect(configsBefore[memberCodexId]).toBeUndefined();
        const blockedBefore = yield* Effect.result(
          manager.assertProviderAllowedForProject({
            projectId: localProjectId,
            instanceId: memberCodexId,
          }),
        );
        expect(blockedBefore._tag).toBe("Failure");

        // Consumer Plus plan in isolated local CODEX_HOME is rejected.
        const localCodexHome = memberCodex.resolveLocalBindingCodexHome(teamId);
        yield* fs.makeDirectory(localCodexHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(localCodexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "personal-plus-token",
              id_token: makeFakeJwt({
                email: "alice@personal.example",
                "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
              }),
            },
          }),
        );
        expect((yield* manager.getVirtualProviderConfigs)[memberCodexId]).toBeUndefined();

        // Organization Business/Enterprise plan exposes team:<teamId>:member-codex locally!
        yield* fs.writeFileString(
          path.join(localCodexHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "acme-enterprise-local-token",
              id_token: makeFakeJwt({
                email: "alice@acme.com",
                "https://api.openai.com/auth": { chatgpt_plan_type: "business" },
              }),
            },
          }),
        );

        const configsAfter = yield* manager.getVirtualProviderConfigs;
        expect(configsAfter[memberCodexId]).toBeDefined();
        expect(configsAfter[memberCodexId]?.driver).toBe("codex");
        expect(configsAfter[memberCodexId]?.config).toMatchObject({ homePath: localCodexHome });

        yield* manager.assertProviderAllowedForProject({
          projectId: localProjectId,
          instanceId: memberCodexId,
        });
        const localEnv = yield* manager.resolveMemberCodexSessionEnvironment({
          virtualInstanceId: memberCodexId,
          actingMemberId: null,
        });
        expect(localEnv?.CODEX_HOME).toBe(localCodexHome);
        expect(localEnv?.OPENAI_API_KEY).toBe("");

        // COMPLIANCE: team automation and remote runner actingMemberId principals MUST fail closed on local device Codex!
        const localAutomationBlocked = yield* Effect.result(
          manager.assertProviderAllowedForProject({
            projectId: localProjectId,
            instanceId: memberCodexId,
            isTeamAutomation: true,
          }),
        );
        expect(localAutomationBlocked._tag).toBe("Failure");
        const localRunnerMemberBlocked = yield* Effect.result(
          manager.assertProviderAllowedForProject({
            projectId: localProjectId,
            instanceId: memberCodexId,
            actingMemberId: TeamMemberId.make("m-colleague"),
          }),
        );
        expect(localRunnerMemberBlocked._tag).toBe("Failure");
        const localRunnerEnvBlocked = yield* Effect.result(
          manager.resolveMemberCodexSessionEnvironment({
            virtualInstanceId: memberCodexId,
            actingMemberId: TeamMemberId.make("m-colleague"),
          }),
        );
        expect(localRunnerEnvBlocked._tag).toBe("Failure");
        const localRunnerTurnBlocked = yield* Effect.result(
          manager.prepareForTurn({
            projectId: localProjectId,
            instanceId: memberCodexId,
            driver: ProviderDriverKind.make("codex"),
            nativeThreadHasTurns: false,
            verifiedRunnerTeam: teamId,
          }),
        );
        expect(localRunnerTurnBlocked._tag).toBe("Failure");

        // Multi-remote checkout (origin=alice/app, upstream/msl=acme/app) still enforces Professional Team isolation via repoIdentityKeys!
        const forkPersonalBlocked = yield* Effect.result(
          manager.assertProviderAllowedForProject({
            projectId: ProjectId.make("proj-unmapped-fork"),
            repoIdentityKey: "github.com/alice/app",
            repoIdentityKeys: ["github.com/alice/app", "github.com/acme/app"],
            instanceId: ProviderInstanceId.make("codex"),
          }),
        );
        expect(forkPersonalBlocked._tag).toBe("Failure");

        // Disabling allowMemberCodexLogin in synced binding immediately purges local credentials & hides provider.
        const syncedDisabled = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId,
          teamName: "Acme Local",
          teamServerUrl: "https://team.acme.example",
          providers: [claudeProvider],
          projects: [
            {
              localProjectId,
              teamProjectId,
              repoIdentityKey: "github.com/acme/app",
            },
          ],
          assetsRevision: NonNegativeInt.make(0),
          allowMemberCodexLogin: false,
        });
        expect(syncedDisabled.virtualInstanceIds).not.toContain(memberCodexId);
        expect(yield* fs.exists(path.join(localCodexHome, "auth.json"))).toBe(false);
        expect((yield* manager.getVirtualProviderConfigs)[memberCodexId]).toBeUndefined();
        expect(now).toBeDefined();
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "supports Antigravity Team/Enterprise seats in both shared (remote-only) and per_member (isolated + local) modes",
    () =>
      Effect.gen(function* () {
        const teamRepo = yield* TeamRepository.TeamRepository;
        const antigravitySeat = yield* TeamAntigravitySeatService.TeamAntigravitySeatService;
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        const teamId = TeamId.make("team-antigravity-seats");
        const aliceId = TeamMemberId.make("member-alice");
        const bobId = TeamMemberId.make("member-bob");
        const seatInstanceId = makeTeamAntigravitySeatInstanceId(teamId);

        yield* teamRepo.initializeWorkspace({
          team: {
            id: teamId,
            name: "Acme Antigravity",
            teamType: "professional",
            creatorMemberId: aliceId,
            defaultViewId: TeamViewId.make("view-default"),
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: aliceId,
            teamId,
            pseudo: "alice",
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: "sess-alice-agy" as never,
        });
        yield* sql`
          INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at)
          VALUES (${bobId}, ${teamId}, 'bob', 'regular', 'active', ${now}, ${now})
        `;

        const writeOAuthToken = (geminiHome: string, email: string) =>
          Effect.gen(function* () {
            const tokenDir = path.join(geminiHome, "antigravity-acp");
            yield* fs.makeDirectory(tokenDir, { recursive: true });
            yield* fs.writeFileString(
              path.join(tokenDir, "antigravity-oauth-token"),
              JSON.stringify({
                token: { access_token: "test-access", refresh_token: "test-refresh" },
                id_token_email: email,
              }),
            );
          });

        // 1. Shared mode: both Alice and Bob share the single team GEMINI_HOME on Team Server.
        yield* teamRepo.setAntigravitySeatConfig({
          teamId,
          seatMode: "shared",
          authMethod: "oauth-personal",
          gcpProject: null,
          gcpLocation: null,
          updatedAt: now,
        });
        const sharedHome = antigravitySeat.resolveSharedAntigravityHome(teamId);
        yield* writeOAuthToken(sharedHome, "shared@acme.example");
        yield* sql`
          INSERT INTO team_shared_antigravity_auth (team_id, account_email, updated_by_member_id, connected_at, updated_at)
          VALUES (${teamId}, 'shared@acme.example', ${aliceId}, ${now}, ${now})
        `;

        const sharedConfigs = yield* manager.getVirtualProviderConfigs;
        expect(sharedConfigs[seatInstanceId]?.driver).toBe("antigravity");
        const aliceSharedEnv = yield* manager.resolveAntigravitySeatSessionEnvironment({
          virtualInstanceId: seatInstanceId,
          actingMemberId: aliceId,
        });
        const bobSharedEnv = yield* manager.resolveAntigravitySeatSessionEnvironment({
          virtualInstanceId: seatInstanceId,
          actingMemberId: bobId,
        });
        expect(aliceSharedEnv?.GEMINI_HOME).toBe(sharedHome);
        expect(bobSharedEnv?.GEMINI_HOME).toBe(sharedHome);

        // 2. Per-member mode: Alice gets her own GEMINI_HOME; Bob (unauthenticated) fails closed.
        yield* teamRepo.setAntigravitySeatConfig({
          teamId,
          seatMode: "per_member",
          authMethod: "oauth-personal",
          gcpProject: null,
          gcpLocation: null,
          updatedAt: now,
        });
        const aliceHome = antigravitySeat.resolveMemberAntigravityHome(teamId, aliceId);
        yield* writeOAuthToken(aliceHome, "alice@acme.example");
        yield* sql`
          INSERT INTO team_member_antigravity_auth (member_id, team_id, account_email, connected_at, updated_at)
          VALUES (${aliceId}, ${teamId}, 'alice@acme.example', ${now}, ${now})
        `;

        const aliceMemberEnv = yield* manager.resolveAntigravitySeatSessionEnvironment({
          virtualInstanceId: seatInstanceId,
          actingMemberId: aliceId,
        });
        expect(aliceMemberEnv?.GEMINI_HOME).toBe(aliceHome);

        const bobBlocked = yield* manager
          .resolveAntigravitySeatSessionEnvironment({
            virtualInstanceId: seatInstanceId,
            actingMemberId: bobId,
          })
          .pipe(Effect.result);
        expect(bobBlocked._tag).toBe("Failure");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "exposes Antigravity seat on local bindings only in per_member mode and purges on switch to shared or disabled",
    () =>
      Effect.gen(function* () {
        const antigravitySeat = yield* TeamAntigravitySeatService.TeamAntigravitySeatService;
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        const localTeamId = TeamId.make("team-agy-local");
        const localMemberId = TeamMemberId.make("member-alice");
        const localSeatId = makeTeamAntigravitySeatInstanceId(localTeamId);
        const localHome = antigravitySeat.resolveLocalBindingAntigravityHome(localTeamId);
        const tokenDir = path.join(localHome, "antigravity-acp");

        // Initial binding establishes ownership before local sign-in.
        const initialBind = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId: localTeamId,
          teamName: "Acme Local Agy",
          teamServerUrl: "https://team.acme.example",
          memberId: localMemberId,
          providers: [],
          projects: [],
          assetsRevision: NonNegativeInt.make(0),
          antigravitySeatMode: "per_member",
          antigravityAuthMethod: "oauth-personal",
        });
        expect(initialBind.synced).toBe(true);

        yield* fs.makeDirectory(tokenDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(tokenDir, "antigravity-oauth-token"),
          JSON.stringify({
            token: { access_token: "test-access", refresh_token: "test-refresh" },
            id_token_email: "alice@acme.example",
          }),
        );
        yield* sql`
          INSERT INTO team_local_antigravity_auth (team_id, account_email, connected_at, updated_at)
          VALUES (${localTeamId}, 'alice@acme.example', ${now}, ${now})
        `;

        const statusBeforeSync = yield* antigravitySeat.getLocalBindingAuthStatus({
          teamId: localTeamId,
        });
        expect(statusBeforeSync?.connected).toBe(true);

        const syncedPerMember = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId: localTeamId,
          teamName: "Acme Local Agy",
          teamServerUrl: "https://team.acme.example",
          memberId: localMemberId,
          memberToken: "t3teamsync_initial_token",
          providers: [],
          projects: [],
          assetsRevision: NonNegativeInt.make(0),
          antigravitySeatMode: "per_member",
          antigravityAuthMethod: "oauth-personal",
        });
        expect(syncedPerMember.synced).toBe(true);
        expect(syncedPerMember.localAntigravityAuth?.connected).toBe(true);
        expect(syncedPerMember.virtualInstanceIds).toContain(localSeatId);

        // Rotating the sync token for the same verified member preserves local seat credentials.
        const rotatedTokenSync = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId: localTeamId,
          teamName: "Acme Local Agy",
          teamServerUrl: "https://team.acme.example",
          memberId: localMemberId,
          memberToken: "t3teamsync_rotated_token",
          providers: [],
          projects: [],
          assetsRevision: NonNegativeInt.make(0),
          antigravitySeatMode: "per_member",
          antigravityAuthMethod: "oauth-personal",
        });
        expect(rotatedTokenSync.synced).toBe(true);
        expect(rotatedTokenSync.localAntigravityAuth?.connected).toBe(true);
        expect(rotatedTokenSync.virtualInstanceIds).toContain(localSeatId);

        // Switching to shared mode (remote-only) purges local credentials and hides the local provider.
        const syncedShared = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId: localTeamId,
          teamName: "Acme Local Agy",
          teamServerUrl: "https://team.acme.example",
          memberId: localMemberId,
          providers: [],
          projects: [],
          assetsRevision: NonNegativeInt.make(0),
          antigravitySeatMode: "shared",
          antigravityAuthMethod: "oauth-personal",
        });
        expect(syncedShared.virtualInstanceIds).not.toContain(localSeatId);
        expect(
          yield* fs.exists(path.join(localHome, "antigravity-acp", "antigravity-oauth-token")),
        ).toBe(false);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "provisions Codex shared seat on Team Server for all active members and keeps it remote-only on local bindings",
    () =>
      Effect.gen(function* () {
        const manager = yield* TeamProviderManager.TeamProviderManager;
        const memberCodex = yield* TeamMemberCodexService.TeamMemberCodexService;
        const teamRepo = yield* TeamRepository.TeamRepository;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const teamId = TeamId.make("team-codex-shared");
        const aliceId = TeamMemberId.make("member-alice-codex");
        const bobId = TeamMemberId.make("member-bob-codex");
        const now = IsoDateTime.make("2026-01-01T00:00:00.000Z");

        yield* teamRepo.initializeWorkspace({
          team: {
            id: teamId,
            name: "Acme Codex",
            teamType: "professional",
            creatorMemberId: aliceId,
            defaultViewId: TeamViewId.make("view-default"),
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: aliceId,
            teamId,
            pseudo: "alice",
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: "sess-alice-codex" as never,
        });
        yield* sql`
          INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at)
          VALUES (${bobId}, ${teamId}, 'bob', 'regular', 'active', ${now}, ${now})
        `;

        yield* teamRepo.setAllowMemberCodexLogin({
          teamId,
          allowMemberCodexLogin: false,
          codexSeatMode: "shared",
          updatedAt: now,
        });

        const makeFakeJwt = (payload: Record<string, unknown>) =>
          `header.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.sig`;
        const codexInstanceId = makeTeamMemberCodexInstanceId(teamId);
        const sharedHome = memberCodex.resolveAutomationCodexHome(teamId);
        yield* fs.makeDirectory(sharedHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(sharedHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              access_token: "test-shared-access",
              refresh_token: "test-shared-refresh",
              id_token: makeFakeJwt({
                email: "shared@acme.example",
                "https://api.openai.com/auth": { chatgpt_plan_type: "team" },
              }),
            },
          }),
        );
        yield* sql`
          INSERT INTO team_automation_codex_auth (team_id, account_label, plan_type, connected_at, updated_at, updated_by_member_id)
          VALUES (${teamId}, 'shared@acme.example', 'team', ${now}, ${now}, ${aliceId})
        `;

        const configs = yield* manager.getVirtualProviderConfigs;
        const sharedConfig = configs[codexInstanceId];
        expect(sharedConfig?.displayName).toBe("Acme Codex · Codex (Shared Seat)");

        const aliceEnv = yield* manager.resolveMemberCodexSessionEnvironment({
          virtualInstanceId: codexInstanceId,
          actingMemberId: aliceId,
        });
        const bobEnv = yield* manager.resolveMemberCodexSessionEnvironment({
          virtualInstanceId: codexInstanceId,
          actingMemberId: bobId,
        });
        expect(aliceEnv?.CODEX_HOME).toBe(sharedHome);
        expect(bobEnv?.CODEX_HOME).toBe(sharedHome);

        // Local binding in shared mode never exposes team:<T>:member-codex and purges local credentials.
        const localTeamId = TeamId.make("team-codex-local-shared");
        const localCodexId = makeTeamMemberCodexInstanceId(localTeamId);
        const localHome = memberCodex.resolveLocalBindingCodexHome(localTeamId);
        yield* fs.makeDirectory(localHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(localHome, "auth.json"),
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: { access_token: "local-access", refresh_token: "local-refresh" },
          }),
        );
        yield* sql`
          INSERT INTO team_local_codex_auth (team_id, account_label, plan_type, connected_at, updated_at)
          VALUES (${localTeamId}, 'alice@acme.example', 'team', ${now}, ${now})
        `;

        const syncedShared = yield* manager.syncLocalTeamBinding({
          teamType: "professional",
          teamId: localTeamId,
          teamName: "Acme Local Codex",
          teamServerUrl: "https://team.acme.example",
          providers: [],
          projects: [],
          assetsRevision: NonNegativeInt.make(0),
          allowMemberCodexLogin: false,
          codexSeatMode: "shared",
        });
        expect(syncedShared.virtualInstanceIds).not.toContain(localCodexId);
        expect(yield* fs.exists(path.join(localHome, "auth.json"))).toBe(false);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "TeamAntigravitySeatService disconnectMember and disconnectAllForTeam purge stored credentials, bump generations, and publish invalidations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const seatService = yield* TeamAntigravitySeatService.TeamAntigravitySeatService;
          const sql = yield* SqlClient.SqlClient;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const teamId = TeamId.make("team-ag-disconnect");
          const aliceId = TeamMemberId.make("member-ag-alice");
          const bobId = TeamMemberId.make("member-ag-bob");
          const now = "2026-12-01T00:00:00.000Z";

          const aliceHome = seatService.resolveMemberAntigravityHome(teamId, aliceId);
          const bobHome = seatService.resolveMemberAntigravityHome(teamId, bobId);
          const sharedHome = seatService.resolveSharedAntigravityHome(teamId);
          for (const dir of [aliceHome, bobHome, sharedHome]) {
            const acpDir = path.join(dir, "antigravity-acp");
            yield* fs.makeDirectory(acpDir, { recursive: true });
            yield* fs.writeFileString(
              path.join(acpDir, "acp_token.json"),
              JSON.stringify({ access_token: "secret", refresh_token: "refresh" }),
            );
          }
          yield* sql`
            INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at)
            VALUES (${teamId}, 1, 'AG Team', 'view-default', 'professional', ${now}, ${now})
          `;
          yield* sql`
            INSERT INTO team_members (id, team_id, pseudo, role, status, created_at, updated_at)
            VALUES (${aliceId}, ${teamId}, 'alice', 'owner', 'active', ${now}, ${now}),
                   (${bobId}, ${teamId}, 'bob', 'regular', 'active', ${now}, ${now})
          `;
          yield* sql`
            INSERT INTO team_member_antigravity_auth (member_id, team_id, account_email, connected_at, updated_at)
            VALUES (${aliceId}, ${teamId}, 'alice@acme.dev', ${now}, ${now}),
                   (${bobId}, ${teamId}, 'bob@acme.dev', ${now}, ${now})
          `;
          yield* sql`
            INSERT INTO team_shared_antigravity_auth (team_id, account_email, updated_by_member_id, connected_at, updated_at)
            VALUES (${teamId}, 'shared@acme.dev', ${aliceId}, ${now}, ${now})
          `;

          const aliceGen0 = yield* seatService.getMemberAuthGeneration(teamId, aliceId);
          const bobGen0 = yield* seatService.getMemberAuthGeneration(teamId, bobId);
          const sharedGen0 = yield* seatService.getSharedAuthGeneration(teamId);

          // Suspending/disconnecting Bob removes only Bob's credentials & DB row and bumps Bob's generation.
          expect(yield* seatService.disconnectMember({ teamId, memberId: bobId })).toBe(true);
          expect(yield* fs.exists(bobHome)).toBe(false);
          expect(yield* seatService.getMemberAuthStatus({ teamId, memberId: bobId })).toBeNull();
          expect(yield* seatService.getMemberAuthGeneration(teamId, bobId)).toBeGreaterThan(
            bobGen0,
          );
          // Alice and shared seats remain intact.
          expect(yield* fs.exists(aliceHome)).toBe(true);
          expect(
            yield* seatService.getMemberAuthStatus({ teamId, memberId: aliceId }),
          ).not.toBeNull();
          expect(yield* fs.exists(sharedHome)).toBe(true);
          expect(yield* seatService.getSharedAuthStatus({ teamId })).not.toBeNull();

          // Deleting team (disconnectAllForTeam) purges all remaining member & shared seats
          // and bumps team/member/shared generations to invalidate active sessions.
          const aliceGen1 = yield* seatService.getMemberAuthGeneration(teamId, aliceId);
          yield* seatService.disconnectAllForTeam({ teamId, memberIds: [aliceId, bobId] });
          expect(yield* fs.exists(aliceHome)).toBe(false);
          expect(yield* fs.exists(sharedHome)).toBe(false);
          expect(yield* seatService.getMemberAuthStatus({ teamId, memberId: aliceId })).toBeNull();
          expect(yield* seatService.getSharedAuthStatus({ teamId })).toBeNull();
          expect(yield* seatService.getMemberAuthGeneration(teamId, aliceId)).toBeGreaterThan(
            aliceGen1,
          );
          expect(yield* seatService.getMemberAuthGeneration(teamId, aliceId)).toBeGreaterThan(
            aliceGen0,
          );
          expect(yield* seatService.getSharedAuthGeneration(teamId)).toBeGreaterThan(sharedGen0);
          expect(yield* seatService.listConnectedMemberIds(teamId)).toEqual([]);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );
});
