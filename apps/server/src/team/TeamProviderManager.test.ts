import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamId,
  TeamMemberId,
  TeamProviderId,
  makeTeamProviderInstanceId,
  type TeamProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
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
  return Layer.mergeAll(manager, assetsRepo, teamRepo, secrets, config);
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
          providers:
            teamType === "personal" ? [] : [makeTeamProvider("company-api", "codex", "proxy")],
          projects: [
            { localProjectId: projectId, teamProjectId: projectId, repoIdentityKey: null },
          ],
          assetsRevision: NonNegativeInt.make(0),
        });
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
              instanceId: shared,
            }),
          ))._tag,
        ).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
});
