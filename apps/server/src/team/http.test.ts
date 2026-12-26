import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  TEAM_CLIENT_CAPABILITY_HEADER,
  TEAM_CLIENT_CAPABILITY_VALUE,
} from "@t3tools/contracts/team";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as OrchestrationV2Http from "../orchestration-v2/http.ts";
import { encodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import { threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamHttp from "./http.ts";
import { seedAssignedPersonalThread } from "./personalTeam.testkit.ts";

class TeamTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.team) {}
class OrchestrationTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeTurnItem = Schema.decodeSync(OrchestrationV2TurnItem);
const decodeThreadProjection = Schema.decodeSync(OrchestrationV2ThreadProjection);
const decodeConversationMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const makeTestMessage = (input: Parameters<typeof decodeConversationMessage>[0]) =>
  decodeConversationMessage(input);
const makeTestProjection = (
  threadId: ThreadId,
  updatedAtIso: string,
  settledAtIso: string | null = null,
) => {
  const ts = DateTime.makeUnsafe(updatedAtIso);
  const baseItem = {
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: ts,
    completedAt: ts,
    updatedAt: ts,
  };
  const textItem = decodeTurnItem({
    ...baseItem,
    id: `msg-item-${threadId}`,
    type: "user_message",
    messageId: `msg-${threadId}`,
    createdBy: "user",
    creationSource: "web",
    inputIntent: "turn_start",
    text: "SHARED_CONVERSATION_TEXT",
    attachments: [],
  });
  const toolItem = decodeTurnItem({
    ...baseItem,
    ordinal: 2,
    id: `tool-item-${threadId}`,
    type: "dynamic_tool",
    toolName: "Bash",
    input: { cmd: "echo PRIVATE_EXEC_INPUT" },
    output: "PRIVATE_EXEC_OUTPUT",
    status: "completed",
  });
  return decodeThreadProjection({
    thread: {
      id: threadId,
      projectId: ProjectId.make("proj-1"),
      title: `Thread ${threadId}`,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("PRIVATE_PROVIDER"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("PRIVATE_PROVIDER"),
        model: "PRIVATE_MODEL",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "PRIVATE_BRANCH",
      worktreePath: "/PRIVATE_WORKTREE",
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: ts,
      updatedAt: ts,
      archivedAt: null,
      deletedAt: null,
      settledOverride: settledAtIso !== null ? "settled" : null,
      settledAt: settledAtIso !== null ? DateTime.makeUnsafe(settledAtIso) : null,
      lastVisitedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [textItem, toolItem],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [textItem, toolItem].map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
    updatedAt: ts,
  });
};
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

const makeTeamHttpFixture = () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-http-test-" }).pipe(
    Layer.provideMerge(platform),
  );
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  const secretStore = ServerSecretStore.layer.pipe(Layer.provide(base));
  const authDeps = Layer.mergeAll(
    persistence,
    secretStore,
    AuthSessions.layer.pipe(Layer.provide(persistence)),
    ServerEnvironment.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(secretStore),
      Layer.provide(base),
    ),
  );
  const sessions = SessionStore.layer.pipe(Layer.provideMerge(authDeps), Layer.provide(base));
  const envAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(sessions),
    Layer.provideMerge(secretStore),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(base),
  );
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const teamService = TeamService.layer.pipe(
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(sessions),
    Layer.provide(base),
  );
  return Layer.mergeAll(teamService, envAuth, secretStore, persistence, platform);
};

describe("TeamHttp", () => {
  it.effect("Personal password HTTP sessions support direct bearer, cookies, and DPoP", () =>
    Effect.gen(function* () {
      const service = yield* TeamService.TeamService;
      const sessions = yield* SessionStore.SessionStore;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const random = yield* SecureRandom.SecureRandom;
      const clock = yield* Clock.Clock;
      const owner = yield* sessions.issue({ subject: "personal-http-owner" });
      yield* service.initializeTeam({
        sessionId: owner.sessionId,
        payload: { teamType: "personal", name: "Personal HTTP", ownerPseudo: "creator" },
      });
      const invite = yield* service.createInvite({
        sessionId: owner.sessionId,
        payload: { role: "regular", password: "personal-http-password" },
      });
      const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
        Context.add(ServerSecretStore.ServerSecretStore, secretStore),
        Context.add(Clock.Clock, clock),
      );
      const httpLayer = HttpApiBuilder.layer(TeamTestApi).pipe(
        Layer.provide(TeamHttp.layer),
        Layer.provide(Layer.succeed(TeamService.TeamService, service)),
        Layer.provide(Layer.succeed(SessionStore.SessionStore, sessions)),
        Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
        (web) =>
          Effect.gen(function* () {
            const handle = (
              path: string,
              data: unknown,
              headers?: Readonly<Record<string, string>>,
            ) => Effect.promise(() => web.handler(postJson(path, data, headers), requestContext));
            expect(
              (yield* handle("/api/team/invites/redeem", {
                token: invite.token,
                pseudo: "bob",
                password: "wrong-password",
              })).status,
            ).toBe(400);
            const redeemed = yield* handle("/api/team/invites/redeem", {
              token: invite.token,
              pseudo: "bob",
              password: "personal-http-password",
            });
            expect(redeemed.status).toBe(200);
            const bearer = yield* Effect.promise(() => redeemed.json());
            expect(bearer).toMatchObject({
              tokenType: "Bearer",
              member: { pseudo: "bob", hasPassword: true },
            });
            expect(JSON.stringify(bearer)).not.toContain("personal-http-password");
            const url = "http://127.0.0.1/api/team/auth/password-login";
            const key = makeDpopKey();
            const proof = key.sign({
              method: "POST",
              url,
              token: "",
              iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1000),
            });
            const dpop = yield* handle(
              "/api/team/auth/password-login",
              { pseudo: "bob", password: "personal-http-password" },
              { dpop: proof },
            );
            expect(dpop.status).toBe(200);
            expect(yield* Effect.promise(() => dpop.json())).toMatchObject({ tokenType: "DPoP" });
            const cookie = yield* handle("/api/team/auth/password-login", {
              pseudo: "bob",
              password: "personal-http-password",
              establishBrowserSession: true,
            });
            expect(cookie.status).toBe(200);
            expect(cookie.headers.get("set-cookie")).toContain("HttpOnly");
            expect(cookie.headers.get("cache-control")).toBe("no-store");
            expect(yield* Effect.promise(() => cookie.json())).not.toHaveProperty("accessToken");
          }),
        (web) => Effect.promise(() => web.dispose()),
      );
    }).pipe(Effect.scoped, Effect.provide(makeTeamHttpFixture())),
  );

  it.effect("previews invites, enforces DPoP replay protection, and maps error statuses", () =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const clock = yield* Clock.Clock;
      const teamService = yield* TeamService.TeamService;
      const sessions = yield* SessionStore.SessionStore;
      const ownerSessionId = AuthSessionId.make("owner-http-session-1");

      yield* teamService.initializeTeam({
        sessionId: ownerSessionId,
        payload: {
          teamType: "professional" as const,
          name: "HTTP Team",
          ownerPseudo: "alice",
        },
      });
      const multiUseInvite = yield* teamService.createInvite({
        sessionId: ownerSessionId,
        payload: {
          role: "regular",
          maxUses: 3,
        },
      });
      const revokedInvite = yield* teamService.createInvite({
        sessionId: ownerSessionId,
        payload: {
          role: "regular",
          maxUses: 1,
        },
      });
      yield* teamService.revokeInvite({
        sessionId: ownerSessionId,
        payload: { inviteId: revokedInvite.invite.id },
      });

      const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
        Context.add(ServerSecretStore.ServerSecretStore, secretStore),
        Context.add(Clock.Clock, clock),
      );
      const httpLayer = HttpApiBuilder.layer(TeamTestApi).pipe(
        Layer.provide(TeamHttp.layer),
        Layer.provide(Layer.succeed(TeamService.TeamService, teamService)),
        Layer.provide(Layer.succeed(SessionStore.SessionStore, sessions)),
        Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      const redeemUrl = "http://127.0.0.1/api/team/invites/redeem";
      const dpopKey = makeDpopKey();

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
        (web) =>
          Effect.gen(function* () {
            const handle = (...args: Parameters<typeof web.handler>) =>
              Effect.promise(() => web.handler(...args));
            const unknownPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: "t3team_unknown" }),
              requestContext,
            );
            expect(unknownPreview.status).toBe(400);
            expect(yield* Effect.promise(() => unknownPreview.json())).toMatchObject({
              code: "invite_invalid",
            });

            const validPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: multiUseInvite.token }),
              requestContext,
            );
            expect(validPreview.status).toBe(200);
            expect(yield* Effect.promise(() => validPreview.json())).toMatchObject({
              teamName: "HTTP Team",
              role: "regular",
            });

            const revokedPreview = yield* handle(
              postJson("/api/team/invites/preview", { token: revokedInvite.token }),
              requestContext,
            );
            expect(revokedPreview.status).toBe(409);
            expect(yield* Effect.promise(() => revokedPreview.json())).toMatchObject({
              code: "invite_revoked",
            });

            const browserInvite = yield* Effect.suspend(() =>
              teamService.createInvite({
                sessionId: ownerSessionId,
                payload: { role: "regular", maxUses: 1 },
              }),
            );
            const browserRedeem = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: browserInvite.token,
                pseudo: "web-member",
                establishBrowserSession: true,
              }),
              requestContext,
            );
            expect(browserRedeem.status).toBe(200);
            const cookie = browserRedeem.headers.get("set-cookie")!;
            expect(cookie).toContain("HttpOnly");
            expect(cookie).toContain("SameSite=Lax");
            expect(cookie).toContain("Path=/");
            expect(cookie).not.toContain("Secure");
            const browserResult = (yield* Effect.promise(() => browserRedeem.json())) as {
              member: { id: import("@t3tools/contracts/team").TeamMemberId };
            };
            expect(browserResult).not.toHaveProperty("accessToken");
            const browserSession = yield* Effect.suspend(() =>
              sessions.verify(
                decodeURIComponent(cookie.split(";")[0]!.split("=").slice(1).join("=")),
              ),
            );
            expect(browserSession.method).toBe("browser-session-cookie");
            const reconnect = yield* Effect.suspend(() =>
              teamService.createMemberReconnectLink({
                callerScopes: AuthStandardClientScopes,
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id },
              }),
            );
            const preview = yield* handle(
              postJson("/api/team/reconnect/preview", { token: reconnect.token }),
              requestContext,
            );
            expect(preview.headers.get("cache-control")).toBe("no-store");
            expect(yield* Effect.promise(() => preview.json())).toMatchObject({
              memberPseudo: "web-member",
              role: "regular",
            });
            const resumed = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: reconnect.token, establishBrowserSession: true },
                { "x-forwarded-proto": "https" },
              ),
              requestContext,
            );
            expect(resumed.status).toBe(200);
            expect(resumed.headers.get("set-cookie")).toContain("Secure");
            expect(yield* Effect.promise(() => resumed.json())).toMatchObject({
              member: { id: browserResult.member.id },
            });
            const reused = yield* handle(
              postJson("/api/team/reconnect/redeem", { token: reconnect.token }),
              requestContext,
            );
            expect(reused.status).toBe(400);
            const forbidden = yield* Effect.suspend(() =>
              teamService
                .createMemberReconnectLink({
                  callerScopes: AuthStandardClientScopes,
                  sessionId: browserSession.sessionId,
                  payload: { memberId: browserResult.member.id },
                })
                .pipe(Effect.flip),
            );
            expect(forbidden.code).toBe("forbidden");
            const remoteReconnect = yield* teamService.createMemberReconnectLink({
              callerScopes: AuthStandardClientScopes,
              sessionId: ownerSessionId,
              payload: { memberId: browserResult.member.id },
            });
            const wrongPath = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: remoteReconnect.token },
                { dpop: dpopKey.sign({ method: "POST", url: redeemUrl, token: "", iat }) },
              ),
              requestContext,
            );
            expect(wrongPath.status).toBe(400);
            const remoteResume = yield* handle(
              postJson(
                "/api/team/reconnect/redeem",
                { token: remoteReconnect.token },
                {
                  dpop: dpopKey.sign({
                    method: "POST",
                    url: "http://127.0.0.1/api/team/reconnect/redeem",
                    token: "",
                    iat,
                  }),
                },
              ),
              requestContext,
            );
            expect(remoteResume.status).toBe(200);
            const remoteResult = yield* Effect.promise(() => remoteResume.json());
            expect(remoteResult).toMatchObject({
              tokenType: "DPoP",
              expiresIn: expect.closeTo(3600, -1),
              member: { id: browserResult.member.id },
            });
            const revokedReconnect = yield* Effect.suspend(() =>
              teamService.createMemberReconnectLink({
                callerScopes: AuthStandardClientScopes,
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id },
              }),
            );
            yield* Effect.suspend(() =>
              teamService.updateMemberStatus({
                sessionId: ownerSessionId,
                payload: { memberId: browserResult.member.id, status: "removed" },
              }),
            );
            const removedPreview = yield* handle(
              postJson("/api/team/reconnect/preview", { token: revokedReconnect.token }),
              requestContext,
            );
            expect(removedPreview.status).toBe(400);

            const bearerRedeem = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: multiUseInvite.token,
                pseudo: "bob",
              }),
              requestContext,
            );
            expect(bearerRedeem.status).toBe(200);
            expect(bearerRedeem.headers.get("cache-control")).toBe("no-store");
            expect(bearerRedeem.headers.get("pragma")).toBe("no-cache");
            expect(yield* Effect.promise(() => bearerRedeem.json())).toMatchObject({
              tokenType: "Bearer",
              member: { pseudo: "bob", role: "regular" },
            });

            const duplicatePseudo = yield* handle(
              postJson("/api/team/invites/redeem", {
                token: multiUseInvite.token,
                pseudo: "bob",
              }),
              requestContext,
            );
            expect(duplicatePseudo.status).toBe(409);
            expect(yield* Effect.promise(() => duplicatePseudo.json())).toMatchObject({
              code: "pseudo_taken",
            });

            const badDpop = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "carol" },
                { dpop: "not-a-dpop-proof" },
              ),
              requestContext,
            );
            expect(badDpop.status).toBe(400);
            expect(yield* Effect.promise(() => badDpop.json())).toMatchObject({
              code: "invite_invalid",
            });

            const dpopProof = dpopKey.sign({ method: "POST", url: redeemUrl, token: "", iat });
            const dpopRedeem = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "carol" },
                { dpop: dpopProof },
              ),
              requestContext,
            );
            expect(dpopRedeem.status).toBe(200);
            expect(yield* Effect.promise(() => dpopRedeem.json())).toMatchObject({
              tokenType: "DPoP",
              member: { pseudo: "carol", role: "regular" },
            });

            const replayedDpop = yield* handle(
              postJson(
                "/api/team/invites/redeem",
                { token: multiUseInvite.token, pseudo: "dave" },
                { dpop: dpopProof },
              ),
              requestContext,
            );
            expect(replayedDpop.status).toBe(400);
            expect(yield* Effect.promise(() => replayedDpop.json())).toMatchObject({
              code: "invite_invalid",
              message: "DPoP proof has already been used.",
            });
          }),
        (web) => Effect.promise(() => web.dispose()),
      );
    }).pipe(Effect.provide(makeTeamHttpFixture())),
  );

  it.effect(
    "orchestration HTTP read routes enforce thread readability, redact Personal colleague execution data, and pre-filter hidden threads before olderSettled cutoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const buildOrchestrationHandler = (input: {
            readonly team: TeamService.TeamService["Service"];
            readonly envAuth: EnvironmentAuth.EnvironmentAuth["Service"];
            readonly projections: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
            readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
            readonly historyPage: OrchestrationV2ThreadHistoryPage;
          }) =>
            Effect.gen(function* () {
              const clock = yield* Clock.Clock;
              const serverEnv = yield* ServerEnvironment.ServerEnvironmentIdentity;
              const sql = yield* SqlClient.SqlClient;
              const layer = HttpApiBuilder.layer(OrchestrationTestApi).pipe(
                Layer.provide(OrchestrationV2Http.layer),
                Layer.provide(AuthHttp.layerAuthenticatedAuth),
                Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, input.envAuth)),
                Layer.provide(Layer.succeed(TeamService.TeamService, input.team)),
                Layer.provide(
                  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, serverEnv),
                ),
                Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
                Layer.provide(
                  Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
                    eventLogId: "team-http-test",
                    latestApplicationSequence: Effect.succeed(10),
                  } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"]),
                ),
                Layer.provide(
                  Layer.succeed(ProjectStore.ProjectStoreV2, {
                    listShells: () => Effect.succeed([]),
                  } as unknown as ProjectStore.ProjectStoreV2["Service"]),
                ),
                Layer.provide(
                  Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
                    getAvailable: () =>
                      Effect.succeed({
                        faviconPath: null,
                        repositoryIdentity: null,
                        repositoryIdentityResolved: true,
                      }),
                  } as unknown as ProjectEnrichmentService.ProjectEnrichmentService["Service"]),
                ),
                Layer.provide(
                  Layer.succeed(ThreadManagementService.ThreadManagementService, {
                    listActiveShellIndex: () =>
                      Effect.succeed(
                        input.shells.map((shell) => ({
                          id: shell.id,
                          projectId: shell.projectId,
                          lineage: shell.lineage,
                          settledAt: shell.settledAt,
                          settledOverride: shell.settledOverride,
                          mayBeLive: false,
                          hasRemoteTasks: false,
                        })),
                      ),
                    readShellSnapshot: (options?: {
                      readonly threadIds?: ReadonlyArray<ThreadId>;
                    }) =>
                      Effect.succeed(
                        Effect.succeed({
                          schemaVersion: 2,
                          snapshotSequence: 10,
                          threads:
                            options?.threadIds === undefined
                              ? [...input.shells]
                              : input.shells.filter((s) => options.threadIds!.includes(s.id)),
                          archivedThreads: [],
                          projects: [],
                        }),
                      ),
                    getThreadSnapshotWindow: (threadId: ThreadId) => {
                      const projection = input.projections.get(threadId);
                      return projection
                        ? Effect.succeed({
                            snapshotSequence: 10,
                            projection,
                            detachedPrompt: undefined,
                          })
                        : Effect.die(`missing projection ${threadId}`);
                    },
                    getThreadHistoryPage: () => Effect.succeed(input.historyPage),
                  } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
                ),
                Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
                Layer.provideMerge(
                  HttpPlatform.layer.pipe(
                    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                    Layer.provideMerge(Etag.layerWeak),
                  ),
                ),
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              );
              const web = HttpRouter.toWebHandler(layer, { disableLogger: true });
              yield* Effect.addFinalizer(() => Effect.promise(web.dispose));
              return (path: string, token: string) =>
                Effect.promise(() =>
                  web.handler(
                    new Request(`http://127.0.0.1${path}`, {
                      headers: {
                        authorization: `Bearer ${token}`,
                        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
                        [TEAM_CLIENT_CAPABILITY_HEADER]: TEAM_CLIENT_CAPABILITY_VALUE,
                      },
                    }),
                  ),
                );
            });

          // 1. Professional Team: restricted threads denied (403) and hidden settled threads
          //    never crowd out Bob's visible settled thread past the 25-thread olderSettled cap.
          yield* Effect.gen(function* () {
            const team = yield* TeamService.TeamService;
            const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
            const sessions = yield* SessionStore.SessionStore;

            const alice = yield* sessions.issue({
              subject: "alice-orch",
              scopes: AuthStandardClientScopes,
            });
            yield* team.initializeTeam({
              sessionId: alice.sessionId,
              payload: { teamType: "professional", name: "Orch Team", ownerPseudo: "alice" },
            });
            const bobInvite = yield* team.createInvite({
              sessionId: alice.sessionId,
              payload: { role: "regular", prefilledPseudo: "bob" },
            });
            const bobJoined = yield* team.redeemInvite({
              token: bobInvite.token,
              pseudo: "bob",
              client: { deviceType: "desktop" },
            });
            const staffOnly = yield* team.createView({
              sessionId: alice.sessionId,
              payload: {
                name: "Staff Only",
                readRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
                postRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
              },
            });

            const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
            const shells: Array<OrchestrationV2ThreadShell> = [];

            // 26 newer settled threads hidden in Staff Only, plus 1 older settled thread visible to Bob.
            for (let i = 0; i < 26; i++) {
              const hiddenId = ThreadId.make(`hidden-settled-${i}`);
              yield* team.recordThreadCreated({
                sessionId: alice.sessionId,
                threadId: hiddenId,
                viewId: staffOnly.id,
              });
              const iso = `2026-12-10T00:${String(i).padStart(2, "0")}:00.000Z`;
              const proj = makeTestProjection(hiddenId, iso, iso);
              projections.set(hiddenId, proj);
              shells.push(threadShellFromProjection(proj));
            }
            const visibleId = ThreadId.make("visible-older-settled");
            yield* team.recordThreadCreated({
              sessionId: alice.sessionId,
              threadId: visibleId,
            });
            const olderIso = "2026-11-01T00:00:00.000Z";
            const visibleProj = makeTestProjection(visibleId, olderIso, olderIso);
            projections.set(visibleId, visibleProj);
            shells.push(threadShellFromProjection(visibleProj));

            const call = yield* buildOrchestrationHandler({
              team,
              envAuth,
              projections,
              shells,
              historyPage: {
                snapshotSequence: 10,
                items: [],
                messages: [],
                subagents: [],
                hasMoreHistory: false,
                nextCursor: null,
              } as never,
            });

            // Bob is blocked (403) on restricted thread bounded snapshot and history page.
            const hiddenId = ThreadId.make("hidden-settled-0");
            const hiddenCursor = encodeThreadHistoryCursor({
              snapshotSequence: 10,
              sourceThreadId: hiddenId,
              sourceItemId: `msg-item-${hiddenId}`,
              position: 0,
            });
            expect(
              (yield* call(`/api/orchestration/threads/${hiddenId}/bounded`, bobJoined.accessToken))
                .status,
            ).toBe(403);
            expect(
              (yield* call(
                `/api/orchestration/threads/${hiddenId}/history?cursor=${encodeURIComponent(hiddenCursor)}`,
                bobJoined.accessToken,
              )).status,
            ).toBe(403);

            // Shell snapshot with omitOlderSettled=1 keeps Bob's older visible thread (not crowded out by 26 hidden threads).
            const shellRes = yield* call(
              "/api/orchestration/shell?omitOlderSettled=1",
              bobJoined.accessToken,
            );
            expect(shellRes.status).toBe(200);
            const shellJson = (yield* Effect.promise(() => shellRes.json())) as {
              readonly threads: ReadonlyArray<{ readonly id: string }>;
              readonly olderSettled?: {
                readonly counts: ReadonlyArray<{ readonly count: number }>;
              };
            };
            expect(shellJson.threads.map((t) => t.id)).toEqual([visibleId]);
            const hiddenCountSum = (shellJson.olderSettled?.counts ?? []).reduce(
              (sum, row) => sum + row.count,
              0,
            );
            expect(hiddenCountSum).toBe(0);
          }).pipe(Effect.provide(makeTeamHttpFixture()));

          // 2. Personal Team colleague gets redacted execution items, subagents, and workflow messages
          //    on threadBoundedSnapshot and threadHistoryPage while creator sees unredacted data.
          yield* Effect.gen(function* () {
            const team = yield* TeamService.TeamService;
            const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
            const sessions = yield* SessionStore.SessionStore;

            const creator = yield* sessions.issue({
              subject: "personal-orch-creator",
              scopes: AuthStandardClientScopes,
            });
            yield* team.initializeTeam({
              sessionId: creator.sessionId,
              payload: { teamType: "personal", name: "Personal Orch", ownerPseudo: "creator" },
            });
            const invite = yield* team.createInvite({
              sessionId: creator.sessionId,
              payload: { role: "regular", password: "personal-orch-password" },
            });
            const colleagueJoined = yield* team.redeemInvite({
              token: invite.token,
              password: "personal-orch-password",
              pseudo: "colleague",
              client: { deviceType: "desktop" },
            });

            const sharedId = ThreadId.make("personal-orch-shared");
            yield* seedAssignedPersonalThread(sharedId);
            yield* team.recordThreadCreated({ sessionId: creator.sessionId, threadId: sharedId });

            const proj = makeTestProjection(sharedId, "2026-12-10T00:00:00.000Z");
            const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
            const normalMsg = makeTestMessage({
              id: MessageId.make("m-shared"),
              threadId: sharedId,
              role: "assistant",
              text: "SHARED_HISTORY_MSG",
              createdBy: "agent",
              creationSource: "web",
              runId: RunId.make("PRIVATE_RUN"),
              nodeId: NodeId.make("PRIVATE_NODE"),
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            });
            const workflowMsg = makeTestMessage({
              id: MessageId.make("m-workflow"),
              threadId: sharedId,
              role: "user",
              text: "PRIVATE_WORKFLOW_MSG",
              workflowScript: true,
              createdBy: "user",
              creationSource: "web",
              runId: null,
              nodeId: null,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            });
            const historyPage = {
              snapshotSequence: 10,
              items: proj.visibleTurnItems,
              messages: [normalMsg, workflowMsg],
              subagents: [{ id: "PRIVATE_SUBAGENT" }],
              hasMoreHistory: false,
              nextCursor: null,
            } as unknown as OrchestrationV2ThreadHistoryPage;

            const call = yield* buildOrchestrationHandler({
              team,
              envAuth,
              projections: new Map([[sharedId, proj]]),
              shells: [threadShellFromProjection(proj)],
              historyPage,
            });

            const colleagueBounded = yield* call(
              `/api/orchestration/threads/${sharedId}/bounded`,
              colleagueJoined.accessToken,
            );
            expect(colleagueBounded.status).toBe(200);
            const colleagueBoundedText = yield* Effect.promise(() => colleagueBounded.text());
            expect(colleagueBoundedText).toContain("SHARED_CONVERSATION_TEXT");
            expect(colleagueBoundedText).not.toContain("PRIVATE_");

            const sharedCursor = encodeThreadHistoryCursor({
              snapshotSequence: 10,
              sourceThreadId: sharedId,
              sourceItemId: `msg-item-${sharedId}`,
              position: 0,
            });
            const colleagueHistory = yield* call(
              `/api/orchestration/threads/${sharedId}/history?cursor=${encodeURIComponent(sharedCursor)}`,
              colleagueJoined.accessToken,
            );
            expect(colleagueHistory.status).toBe(200);
            const colleagueHistoryText = yield* Effect.promise(() => colleagueHistory.text());
            expect(colleagueHistoryText).toContain("SHARED_CONVERSATION_TEXT");
            expect(colleagueHistoryText).toContain("SHARED_HISTORY_MSG");
            expect(colleagueHistoryText).not.toContain("PRIVATE_");

            const creatorBounded = yield* call(
              `/api/orchestration/threads/${sharedId}/bounded`,
              creator.token,
            );
            expect(creatorBounded.status).toBe(200);
            expect(yield* Effect.promise(() => creatorBounded.text())).toContain(
              "PRIVATE_EXEC_INPUT",
            );
          }).pipe(Effect.provide(makeTeamHttpFixture()));
        }),
      ),
  );
});
