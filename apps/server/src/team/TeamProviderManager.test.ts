import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  IsoDateTime,
  TeamViewId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamId,
  TeamMemberId,
  TeamProviderId,
  TeamPrepromptId,
  makeTeamProviderInstanceId,
  type TeamProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { materializeTeamProfileAssets } from "./TeamProfileMaterializer.ts";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "@effect/vitest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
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
  const manager = TeamProviderManager.layer.pipe(
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(secrets),
    Layer.provideMerge(config),
  );
  return Layer.mergeAll(manager, assetsRepo, teamRepo, secrets, config, persistence);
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
  it.effect.each([
    "hub-workspace",
    "local-assignment",
    "local-binding",
    "workspace-recheck",
    "turn-recheck",
  ] as const)("turn preparation fails closed on a %s lookup failure after startup", (failure) =>
    Effect.gen(function* () {
      const teamRepo = yield* TeamRepository.TeamRepository;
      const assetsRepo = yield* TeamAssetsRepository.TeamAssetsRepository;
      const sql = yield* SqlClient.SqlClient;
      const teamId = TeamId.make("team-1");
      const projectId = ProjectId.make("project-1");
      const local = failure === "local-assignment" || failure === "local-binding";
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
        const teamType = failure === "turn-recheck" ? "personal" : "professional";
        yield* sql`INSERT INTO team_workspaces (id, singleton, name, default_view_id, team_type, created_at, updated_at) VALUES (${teamId}, 1, 'Hub', 'default', ${teamType}, '2026-01-01', '2026-01-01')`;
      }
      const failing = yield* Ref.make(false);
      const workspaceReads = yield* Ref.make(0);
      const built = yield* Layer.build(
        Layer.fresh(TeamProviderManager.layer).pipe(
          Layer.provide(
            Layer.succeed(TeamRepository.TeamRepository, {
              ...teamRepo,
              getWorkspace: () =>
                Effect.gen(function* () {
                  if (yield* Ref.get(failing)) {
                    const read = yield* Ref.updateAndGet(workspaceReads, (count) => count + 1);
                    if (
                      failure === "hub-workspace" ||
                      (failure === "workspace-recheck" && read === 2) ||
                      (failure === "turn-recheck" && read === 3)
                    ) {
                      return yield* new TeamRepository.TeamRepositoryError({
                        operation: "getWorkspace",
                        cause: "injected lookup failure",
                      });
                    }
                  }
                  return yield* teamRepo.getWorkspace();
                }),
            }),
          ),
          Layer.provide(
            Layer.succeed(TeamAssetsRepository.TeamAssetsRepository, {
              ...assetsRepo,
              findLocalTeamIdForProject: (input) =>
                Ref.get(failing).pipe(
                  Effect.flatMap((enabled) =>
                    enabled && failure === "local-assignment"
                      ? Effect.fail(
                          new TeamAssetsRepository.TeamAssetsRepositoryError({
                            operation: "findLocalTeamIdForProject",
                            cause: "injected lookup failure",
                          }),
                        )
                      : assetsRepo.findLocalTeamIdForProject(input),
                  ),
                ),
              getLocalBinding: (id) =>
                Ref.get(failing).pipe(
                  Effect.flatMap((enabled) =>
                    enabled && failure === "local-binding"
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
      expect(Option.getOrThrow(yield* manager.resolveTeamIdForProject({ projectId }))).toBe(teamId);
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
      if (failure === "hub-workspace") {
        expect(yield* Effect.result(manager.resolveProfessionalTeamIdForHost())).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "TeamRepositoryError" },
        });
      }
      if (failure !== "turn-recheck") {
        yield* Ref.set(workspaceReads, 0);
        expect(
          yield* Effect.result(manager.resolveProfessionalTeamIdForProject({ projectId })),
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: local ? "TeamAssetsRepositoryError" : "TeamRepositoryError" },
        });
      }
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
});
