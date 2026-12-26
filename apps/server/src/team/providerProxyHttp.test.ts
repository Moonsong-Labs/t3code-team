// oxlint-disable effecttsgo/node-builtin-import -- Spins up an ephemeral loopback mock upstream LLM & OAuth server.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  TeamSkillSlug,
  TeamSkillId,
  TeamPrepromptId,
  type TeamAssetsDeltaResponse,
} from "@t3tools/contracts/team";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { describe, expect, it } from "@effect/vitest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import * as TeamProviderManager from "./TeamProviderManager.ts";
import * as TeamProviderProxyHttp from "./providerProxyHttp.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";

const makeTestLayer = () => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-proxy-http-" }).pipe(
    Layer.provideMerge(platform),
  );
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(base));
  const authSessions = AuthSessions.layer.pipe(Layer.provide(persistence));
  const authDeps = Layer.mergeAll(
    persistence,
    secrets,
    authSessions,
    ServerEnvironment.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(secrets),
      Layer.provide(base),
    ),
  );
  const sessions = SessionStore.layer.pipe(Layer.provideMerge(authDeps), Layer.provide(base));
  const envAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(sessions),
    Layer.provideMerge(secrets),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(base),
  );
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const assetsRepo = TeamAssetsRepository.layer.pipe(Layer.provide(persistence));
  const teamProviderManager = TeamProviderManager.layer.pipe(
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(secrets),
    Layer.provideMerge(base),
  );
  const teamService = TeamService.layer.pipe(
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(sessions),
    Layer.provideMerge(secrets),
    Layer.provide(base),
  );
  return Layer.mergeAll(
    teamService,
    teamProviderManager,
    teamRepo,
    assetsRepo,
    authSessions,
    sessions,
    envAuth,
    secrets,
    persistence,
    base,
  );
};

describe("TeamProviderProxyHttp", () => {
  it.effect("Personal asset sync never returns legacy executable assets", () =>
    Effect.gen(function* () {
      const team = yield* TeamService.TeamService;
      const sessions = yield* SessionStore.SessionStore;
      const assets = yield* TeamAssetsRepository.TeamAssetsRepository;
      const owner = yield* sessions.issue({ subject: "creator" });
      const initialized = yield* team.initializeTeam({
        sessionId: owner.sessionId,
        payload: { teamType: "personal", name: "Knowledge", ownerPseudo: "creator" },
      });
      yield* assets.upsertSkill({
        id: TeamSkillId.make("legacy-skill"),
        teamId: initialized.team.id,
        slug: "legacy",
        providerDriver: "*",
        skillMd: "PRIVATE_SKILL",
        references: [],
        enabled: true,
        contentHash: "legacy",
        updatedByMemberId: initialized.owner.id,
        now: initialized.team.createdAt,
      });
      yield* assets.upsertPreprompt({
        id: TeamPrepromptId.make("legacy-prompt"),
        teamId: initialized.team.id,
        name: "legacy",
        providerDriver: "*",
        content: "PRIVATE_PROMPT",
        injectionScope: "turn",
        enabled: true,
        contentHash: "legacy",
        updatedByMemberId: initialized.owner.id,
        now: initialized.team.createdAt,
      });
      const token = (yield* team.issueLocalSyncToken(owner.sessionId)).token;
      const context = yield* Effect.context<
        | TeamRepository.TeamRepository
        | TeamAssetsRepository.TeamAssetsRepository
        | TeamProviderManager.TeamProviderManager
        | AuthSessions.AuthSessionRepository
        | EnvironmentAuth.EnvironmentAuth
        | ServerSecretStore.ServerSecretStore
        | HttpClient.HttpClient
        | SecureRandom.SecureRandom
      >();
      const { handler, dispose } = HttpRouter.toWebHandler(
        TeamProviderProxyHttp.layer.pipe(Layer.provideMerge(Layer.succeedContext(context))),
        { disableLogger: true },
      );
      try {
        const response = yield* Effect.promise(() =>
          handler(
            new Request("http://team.local/api/team/assets?since=0", {
              headers: { authorization: `Bearer ${token}` },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          teamId: initialized.team.id,
          revision: 0,
          fullSync: true,
          skills: [],
          preprompts: [],
          deletedSkillIds: [],
          deletedPrepromptIds: [],
        });
        const proxyResponse = yield* Effect.promise(() =>
          handler(
            new Request("http://team.local/api/team/provider-proxy/company-openai/v1/chat", {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ prompt: "hello" }),
            }),
          ),
        );
        expect(proxyResponse.status).toBe(403);
      } finally {
        yield* Effect.promise(dispose);
      }
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.live(
    "proxies API-key requests with server-injected secret, records centralized usage, serves delta assets, and returns 403 immediately on revocation",
    () =>
      Effect.gen(function* () {
        const upstreamRequests: Array<{
          readonly url: string;
          readonly authHeader: string | undefined;
          readonly body: string;
        }> = [];
        const upstreamServer = NodeHttp.createServer((req, res) => {
          const chunks: Array<Buffer> = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            upstreamRequests.push({
              url: req.url ?? "",
              authHeader: req.headers.authorization,
              body,
            });
            if (req.url === "/v1/models") {
              res.writeHead(302, { location: `${upstreamOrigin}/redirect-target` });
              res.end();
              return;
            }
            if (req.url === "/v1/chat/completions") {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.write('data: {"error":"COMPANY_SECRET_');
              res.end('API_KEY"}\n\ndata: [DONE]\n\n');
              return;
            }
            if (req.url === "/v1/responses") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: req.headers.authorization }));
              return;
            }
            if (req.headers.authorization !== "Bearer COMPANY_SECRET_API_KEY") {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "unauthorized" }));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, echoed: body }));
          });
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve())),
        );
        const upstreamPort = (upstreamServer.address() as { port: number }).port;
        const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

        try {
          const team = yield* TeamService.TeamService;
          const sessions = yield* SessionStore.SessionStore;

          const aliceSession = yield* sessions.issue({ subject: "alice-owner" });
          yield* team.initializeTeam({
            sessionId: aliceSession.sessionId,
            payload: {
              teamType: "professional" as const,
              name: "Acme",
              ownerPseudo: "alice",
            },
          });
          const bobInvite = yield* team.createInvite({
            sessionId: aliceSession.sessionId,
            payload: { role: "regular", prefilledPseudo: "bob" },
          });
          const bobRedeemed = yield* team.redeemInvite({
            token: bobInvite.token,
            pseudo: "bob",
            client: { deviceType: "desktop" },
          });
          const bobSession = yield* sessions.verify(bobRedeemed.accessToken);

          // Alice configures a API proxy provider.
          yield* team.upsertProvider({
            sessionId: aliceSession.sessionId,
            payload: {
              providerInstanceId: ProviderInstanceId.make("company-openai"),
              driver: ProviderDriverKind.make("codex"),
              displayName: "Company OpenAI",
              deliveryStrategy: "proxy",
              upstreamBaseUrl: upstreamOrigin,
              apiKey: "COMPANY_SECRET_API_KEY",
            },
          });

          // Alice adds a skill and a pre-prompt, then deletes a second skill to create a tombstone.
          const skill1 = yield* team.upsertSkill({
            sessionId: aliceSession.sessionId,
            payload: {
              slug: TeamSkillSlug.make("review"),
              providerDriver: "*",
              skillMd: "---\nname: review\ndescription: Review\n---\nCheck everything.",
            },
          });
          const skill2 = yield* team.upsertSkill({
            sessionId: aliceSession.sessionId,
            payload: {
              slug: TeamSkillSlug.make("obsolete"),
              providerDriver: "*",
              skillMd: "---\nname: obsolete\ndescription: Old\n---\nOld.",
            },
          });
          yield* team.deleteSkill({
            sessionId: aliceSession.sessionId,
            payload: { skillId: skill2.id },
          });

          // Bob obtains a dedicated local sync token (opaque, never valid as a general session).
          const bobSync = yield* team.issueLocalSyncToken(bobSession.sessionId);
          expect(bobSync.token.startsWith("t3teamsync_")).toBe(true);
          const verifySyncAsSession = yield* Effect.result(sessions.verify(bobSync.token));
          expect(verifySyncAsSession._tag).toBe("Failure");

          const teamProviderManager = yield* TeamProviderManager.TeamProviderManager;

          const testContext = yield* Effect.context<
            | TeamRepository.TeamRepository
            | TeamAssetsRepository.TeamAssetsRepository
            | TeamProviderManager.TeamProviderManager
            | AuthSessions.AuthSessionRepository
            | EnvironmentAuth.EnvironmentAuth
            | ServerSecretStore.ServerSecretStore
            | HttpClient.HttpClient
            | SecureRandom.SecureRandom
          >();
          const routerLayer = TeamProviderProxyHttp.layer.pipe(
            Layer.provideMerge(Layer.succeedContext(testContext)),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, {
            disableLogger: true,
          });
          const servedLoopback = yield* Layer.build(
            HttpRouter.serve(routerLayer, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const loopbackServer = Context.get(servedLoopback, HttpServer.HttpServer);
          const loopbackPort = (loopbackServer.address as { readonly port: number }).port;
          const loopbackOrigin = `http://127.0.0.1:${loopbackPort}`;
          const httpClient = yield* HttpClient.HttpClient;
          try {
            // 1. Proxy request injects COMPANY_SECRET_API_KEY and strips Bob's token.
            const proxyRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/provider-proxy/company-openai/v1/chat", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${bobSync.token}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ prompt: "hello" }),
                }),
              ),
            );
            expect(proxyRes.status).toBe(200);
            const proxyJson = (yield* Effect.promise(() => proxyRes.json())) as {
              ok: boolean;
              echoed: string;
            };
            expect(proxyJson.ok).toBe(true);
            expect(upstreamRequests[0]?.authHeader).toBe("Bearer COMPANY_SECRET_API_KEY");

            // 2. Centralized usage accounting recorded Bob's proxy request!
            const usage = yield* team.listProviderUsage(aliceSession.sessionId);
            expect(
              usage.some(
                (entry) =>
                  entry.memberId === bobRedeemed.member.id &&
                  entry.providerInstanceId === "company-openai" &&
                  entry.requestCount === 1,
              ),
            ).toBe(true);

            // 4. Delta assets endpoint supports full sync (?since=0) and incremental delta + tombstones!
            const fullAssetsRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/assets?since=0", {
                  headers: { authorization: `Bearer ${bobSync.token}` },
                }),
              ),
            );
            expect(fullAssetsRes.status).toBe(200);
            const fullAssets = (yield* Effect.promise(() =>
              fullAssetsRes.json(),
            )) as TeamAssetsDeltaResponse;
            expect(fullAssets.fullSync).toBe(true);
            expect(fullAssets.skills.map((s) => s.id)).toEqual([skill1.id]);

            const deltaAssetsRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://team.local/api/team/assets?since=${skill1.revision}`, {
                  headers: { authorization: `Bearer ${bobSync.token}` },
                }),
              ),
            );
            expect(deltaAssetsRes.status).toBe(200);
            const deltaAssets = (yield* Effect.promise(() =>
              deltaAssetsRes.json(),
            )) as TeamAssetsDeltaResponse;
            expect(deltaAssets.fullSync).toBe(false);
            expect(deltaAssets.deletedSkillIds).toEqual([skill2.id]);

            // 4b. Security hardening: path traversal, malformed percent-encoding, and 3xx redirects are blocked.
            const traversalRes = yield* Effect.promise(() =>
              handler(
                new Request(
                  "http://team.local/api/team/provider-proxy/company-openai/v1/..%2fadmin",
                  {
                    method: "POST",
                    headers: { authorization: `Bearer ${bobSync.token}` },
                  },
                ),
              ),
            );
            expect(traversalRes.status).toBe(400);

            const malformedRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/provider-proxy/company-openai/v1/%ZZ", {
                  method: "POST",
                  headers: { authorization: `Bearer ${bobSync.token}` },
                }),
              ),
            );
            expect([400, 404]).toContain(malformedRes.status);

            for (const [method, route] of [
              ["POST", "oauth/token"],
              ["DELETE", "v1/models"],
              ["GET", "v1/responses/private"],
              ["POST", "v1/files"],
            ] as const) {
              const denied = yield* Effect.promise(() =>
                handler(
                  new Request(`http://team.local/api/team/provider-proxy/company-openai/${route}`, {
                    method,
                    headers: { authorization: `Bearer ${bobSync.token}` },
                  }),
                ),
              );
              expect(denied.status).toBe(403);
            }
            expect(upstreamRequests).toHaveLength(1);

            const redirectRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/provider-proxy/company-openai/v1/models", {
                  method: "GET",
                  headers: { authorization: `Bearer ${bobSync.token}` },
                }),
              ),
            );
            expect(redirectRes.status).toBe(502);
            expect(upstreamRequests.some((r) => r.url === "/redirect-target")).toBe(false);

            // 4c. Team Server per-session internal loopback proxy tokens keep raw company key out of
            // agent env, isolate concurrent Alice & Bob turns cleanly, reject cross-provider use,
            // reject suspended members immediately with ZERO owner fallback, and revoke on session close!
            const virtualConfigs = yield* teamProviderManager.getVirtualProviderConfigs;
            const virtualOpenAiKey = Object.keys(virtualConfigs).find((k) =>
              k.endsWith(":company-openai"),
            );
            expect(virtualOpenAiKey).toBeDefined();
            const virtualOpenAi = virtualConfigs[virtualOpenAiKey as ProviderInstanceId]!;
            expect(
              virtualOpenAi.environment?.some((entry) => entry.value === "COMPANY_SECRET_API_KEY"),
            ).toBe(false);

            const aliceSessionId = ProviderSessionId.make("sess-alice-1");
            const bobSessionId = ProviderSessionId.make("sess-bob-1");
            const aliceOwnerMember = (yield* team.getState(aliceSession.sessionId)).currentMember!;
            const aliceEnv = yield* teamProviderManager.issueInternalProxySessionToken({
              virtualInstanceId: virtualOpenAiKey as ProviderInstanceId,
              providerSessionId: aliceSessionId,
              memberId: aliceOwnerMember.id,
            });
            const bobEnv = yield* teamProviderManager.issueInternalProxySessionToken({
              virtualInstanceId: virtualOpenAiKey as ProviderInstanceId,
              providerSessionId: bobSessionId,
              memberId: bobRedeemed.member.id,
            });
            expect(aliceEnv?.T3_TEAM_PROXY_TOKEN).toBeDefined();
            expect(bobEnv?.T3_TEAM_PROXY_TOKEN).toBeDefined();
            expect(aliceEnv?.T3_TEAM_PROXY_TOKEN).not.toBe(bobEnv?.T3_TEAM_PROXY_TOKEN);

            // Internal proxy token MUST fail closed when peer socket address is missing (web handler)
            // OR when proxy-forwarding headers like x-forwarded-for are present on a loopback peer!
            const missingRemoteRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/provider-proxy/company-openai/v1/chat", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${aliceEnv!.T3_TEAM_PROXY_TOKEN}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ prompt: "missing-socket" }),
                }),
              ),
            );
            expect(missingRemoteRes.status).toBe(403);

            const forwardedLoopbackRes = yield* httpClient.execute(
              HttpClientRequest.post(
                `${loopbackOrigin}/api/team/provider-proxy/company-openai/v1/chat`,
              ).pipe(
                HttpClientRequest.setHeader(
                  "authorization",
                  `Bearer ${aliceEnv!.T3_TEAM_PROXY_TOKEN}`,
                ),
                HttpClientRequest.setHeader("x-forwarded-for", "198.51.100.42"),
                HttpClientRequest.bodyText(
                  JSON.stringify({ prompt: "via-reverse-proxy" }),
                  "application/json",
                ),
              ),
            );
            expect(forwardedLoopbackRes.status).toBe(403);

            // Concurrent direct loopback requests from Alice and Bob are each attributed to their own member ID!
            const [aliceProxyRes, bobProxyRes] = yield* Effect.all(
              [
                httpClient.execute(
                  HttpClientRequest.post(
                    `${loopbackOrigin}/api/team/provider-proxy/company-openai/v1/chat`,
                  ).pipe(
                    HttpClientRequest.setHeader(
                      "authorization",
                      `Bearer ${aliceEnv!.T3_TEAM_PROXY_TOKEN}`,
                    ),
                    HttpClientRequest.bodyText(
                      JSON.stringify({ prompt: "from-alice" }),
                      "application/json",
                    ),
                  ),
                ),
                httpClient.execute(
                  HttpClientRequest.post(
                    `${loopbackOrigin}/api/team/provider-proxy/company-openai/v1/chat`,
                  ).pipe(
                    HttpClientRequest.setHeader(
                      "authorization",
                      `Bearer ${bobEnv!.T3_TEAM_PROXY_TOKEN}`,
                    ),
                    HttpClientRequest.bodyText(
                      JSON.stringify({ prompt: "from-bob" }),
                      "application/json",
                    ),
                  ),
                ),
              ],
              { concurrency: "unbounded" },
            );
            expect(aliceProxyRes.status).toBe(200);
            expect(bobProxyRes.status).toBe(200);

            const concurrentUsage = yield* team.listProviderUsage(aliceSession.sessionId);
            expect(
              concurrentUsage.find(
                (entry) =>
                  entry.memberId === aliceOwnerMember.id &&
                  entry.providerInstanceId === "company-openai",
              )?.requestCount,
            ).toBe(1);
            // Bob made 3 company-openai proxy calls so far: initial /v1/chat, /v1/models (redirect blocked), and concurrent internal proxy call.
            expect(
              concurrentUsage.find(
                (entry) =>
                  entry.memberId === bobRedeemed.member.id &&
                  entry.providerInstanceId === "company-openai",
              )?.requestCount,
            ).toBe(3);

            const rejected = yield* Effect.promise(() =>
              handler(
                new Request(
                  "http://team.local/api/team/provider-proxy/company-openai/v1/responses",
                  {
                    method: "POST",
                    headers: { authorization: `Bearer ${bobSync.token}` },
                  },
                ),
              ),
            );
            expect(rejected.status).toBe(401);
            expect(yield* Effect.promise(() => rejected.text())).not.toContain(
              "COMPANY_SECRET_API_KEY",
            );

            const echoed = yield* Effect.promise(() =>
              handler(
                new Request(
                  "http://team.local/api/team/provider-proxy/company-openai/v1/chat/completions",
                  {
                    method: "POST",
                    headers: { authorization: `Bearer ${bobSync.token}` },
                  },
                ),
              ),
            );
            expect(yield* Effect.promise(() => echoed.text())).toBe(
              'data: {"error":"[redacted]"}\n\ndata: [DONE]\n\n',
            );

            // Session release revokes Alice's ephemeral token immediately.
            yield* teamProviderManager.revokeInternalProxySessionToken(aliceSessionId);
            const afterCloseRes = yield* httpClient.execute(
              HttpClientRequest.post(
                `${loopbackOrigin}/api/team/provider-proxy/company-openai/v1/chat`,
              ).pipe(
                HttpClientRequest.setHeader(
                  "authorization",
                  `Bearer ${aliceEnv!.T3_TEAM_PROXY_TOKEN}`,
                ),
                HttpClientRequest.bodyText(
                  JSON.stringify({ prompt: "after-close" }),
                  "application/json",
                ),
              ),
            );
            expect(afterCloseRes.status).toBe(401);

            // 4d. Revoking Bob's underlying AuthSession immediately rejects bobSync.token even while member stays active!
            const bobInvite2 = yield* team.createInvite({
              sessionId: aliceSession.sessionId,
              payload: { role: "regular", prefilledPseudo: "charlie" },
            });
            const charlieRedeemed = yield* team.redeemInvite({
              token: bobInvite2.token,
              pseudo: "charlie",
              client: { deviceType: "desktop" },
            });
            const charlieSession = yield* sessions.verify(charlieRedeemed.accessToken);
            const charlieSync = yield* team.issueLocalSyncToken(charlieSession.sessionId);
            yield* sessions.revoke(charlieSession.sessionId);

            const revokedSessionRes = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/assets?since=0", {
                  headers: { authorization: `Bearer ${charlieSync.token}` },
                }),
              ),
            );
            expect(revokedSessionRes.status).toBe(403);
            expect(yield* Effect.promise(() => revokedSessionRes.text())).toContain(
              "team_access_revoked",
            );

            // 5. Alice suspends Bob -> proxy, lease, and assets endpoints IMMEDIATELY return 403 team_access_revoked!
            yield* team.updateMemberStatus({
              sessionId: aliceSession.sessionId,
              payload: { memberId: bobRedeemed.member.id, status: "suspended" },
            });

            const revokedProxy = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/provider-proxy/company-openai/v1/chat", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${bobSync.token}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ prompt: "after-revoke" }),
                }),
              ),
            );
            expect(revokedProxy.status).toBe(403);
            expect(yield* Effect.promise(() => revokedProxy.text())).toContain(
              "team_access_revoked",
            );

            // Bob's still-live internal per-session proxy token MUST ALSO immediately fail with 403 (NO fallback to owner)!
            const revokedInternalProxy = yield* httpClient.execute(
              HttpClientRequest.post(
                `${loopbackOrigin}/api/team/provider-proxy/company-openai/v1/chat`,
              ).pipe(
                HttpClientRequest.setHeader(
                  "authorization",
                  `Bearer ${bobEnv!.T3_TEAM_PROXY_TOKEN}`,
                ),
                HttpClientRequest.bodyText(
                  JSON.stringify({ prompt: "after-suspend-internal" }),
                  "application/json",
                ),
              ),
            );
            expect(revokedInternalProxy.status).toBe(403);
            expect(yield* revokedInternalProxy.text).toContain("team_access_revoked");

            const revokedAssets = yield* Effect.promise(() =>
              handler(
                new Request("http://team.local/api/team/assets?since=0", {
                  headers: { authorization: `Bearer ${bobSync.token}` },
                }),
              ),
            );
            expect(revokedAssets.status).toBe(403);
          } finally {
            yield* Effect.promise(() => dispose());
          }
        } finally {
          yield* Effect.promise(
            () => new Promise<void>((resolve) => upstreamServer.close(() => resolve())),
          );
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it("isLocalInternalProxyRequest allows loopback and same-host explicit binds while rejecting remote peers, forwarded requests, and missing socket addresses", () => {
    const makeFakeRequest = (input: {
      readonly headers?: Record<string, string>;
      readonly remoteAddress?: string;
      readonly localAddress?: string;
    }) =>
      ({
        headers: input.headers ?? {},
        remoteAddress:
          input.remoteAddress === undefined ? Option.none() : Option.some(input.remoteAddress),
        source:
          input.remoteAddress !== undefined || input.localAddress !== undefined
            ? {
                socket: {
                  remoteAddress: input.remoteAddress ?? null,
                  localAddress: input.localAddress ?? null,
                },
              }
            : undefined,
      }) as unknown as HttpServerRequest.HttpServerRequest;

    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({ remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" }),
      ),
    ).toBe(true);
    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({ remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" }),
      ),
    ).toBe(true);
    // Explicit tailnet/LAN bind: same-host subprocess has remoteAddress === localAddress.
    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({ remoteAddress: "100.64.0.5", localAddress: "100.64.0.5" }),
      ),
    ).toBe(true);
    // Remote peer on the same tailnet/LAN MUST be rejected.
    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({ remoteAddress: "100.64.0.99", localAddress: "100.64.0.5" }),
      ),
    ).toBe(false);
    // Reverse-proxied loopback (e.g. Tailscale Serve / nginx) MUST be rejected.
    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({
          remoteAddress: "127.0.0.1",
          localAddress: "127.0.0.1",
          headers: { "x-forwarded-for": "203.0.113.10" },
        }),
      ),
    ).toBe(false);
    expect(
      TeamProviderProxyHttp.isLocalInternalProxyRequest(
        makeFakeRequest({
          remoteAddress: "127.0.0.1",
          localAddress: "127.0.0.1",
          headers: { forwarded: "for=203.0.113.10" },
        }),
      ),
    ).toBe(false);
    // Missing peer socket address fails closed.
    expect(TeamProviderProxyHttp.isLocalInternalProxyRequest(makeFakeRequest({}))).toBe(false);
  });

  it.live(
    "proxies antigravity Gemini SSE (?alt=sse, x-goog-api-key without Bearer prefix, ?key= stripping) and claudeAgent enterprise gateway auth headers",
    () =>
      Effect.gen(function* () {
        const receivedRequests: Array<{
          readonly url: string;
          readonly headers: Record<string, string | string[] | undefined>;
        }> = [];
        const upstreamServer = NodeHttp.createServer((req, res) => {
          receivedRequests.push({ url: req.url ?? "", headers: { ...req.headers } });
          if ((req.url ?? "").includes("alt=sse")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n');
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              upstreamServer.listen(0, "127.0.0.1", () => resolve());
            }),
        );
        const address = upstreamServer.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected ephemeral port for mock upstream server");
        }
        const upstreamOrigin = `http://127.0.0.1:${address.port}`;

        try {
          const teamService = yield* TeamService.TeamService;
          const sessions = yield* SessionStore.SessionStore;
          const ownerSession = yield* sessions.issue({ subject: "owner-proxy-test" });
          yield* teamService.initializeTeam({
            sessionId: ownerSession.sessionId,
            payload: {
              teamType: "professional",
              name: "Gateway Team",
              ownerPseudo: "alice",
            },
          });

          // 1. Register antigravity proxy provider with x-goog-api-key and empty prefix.
          yield* teamService.upsertProvider({
            sessionId: ownerSession.sessionId,
            payload: {
              providerInstanceId: ProviderInstanceId.make("company-gemini"),
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Company Gemini",
              deliveryStrategy: "proxy",
              upstreamBaseUrl: upstreamOrigin,
              apiKeyHeader: "x-goog-api-key",
              apiKeyPrefix: "",
              apiKey: "AIzaRealCompanyGeminiSecret",
              enabled: true,
            },
          });

          // 2. Register claudeAgent enterprise gateway with Authorization: Bearer <token>.
          yield* teamService.upsertProvider({
            sessionId: ownerSession.sessionId,
            payload: {
              providerInstanceId: ProviderInstanceId.make("company-claude"),
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: "Company Claude Gateway",
              deliveryStrategy: "proxy",
              upstreamBaseUrl: upstreamOrigin,
              apiKeyHeader: "Authorization",
              apiKeyPrefix: "Bearer ",
              apiKey: "gateway-bearer-secret",
              enabled: true,
            },
          });

          const syncToken = yield* teamService.issueLocalSyncToken(ownerSession.sessionId);
          const env = yield* Effect.context<
            | TeamRepository.TeamRepository
            | TeamAssetsRepository.TeamAssetsRepository
            | EnvironmentAuth.EnvironmentAuth
            | ServerSecretStore.ServerSecretStore
            | HttpClient.HttpClient
            | SecureRandom.SecureRandom
            | AuthSessions.AuthSessionRepository
            | TeamProviderManager.TeamProviderManager
          >();
          const routerLayer = TeamProviderProxyHttp.layer.pipe(
            Layer.provideMerge(Layer.succeedContext(env)),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, {
            disableLogger: true,
          });

          try {
            // Gemini SSE with x-goog-api-key header.
            const geminiSse = yield* Effect.promise(() =>
              handler(
                new Request(
                  "http://team.local/api/team/provider-proxy/company-gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-goog-api-key": syncToken.token,
                    },
                    body: JSON.stringify({ contents: [] }),
                  },
                ),
              ),
            );
            expect(geminiSse.status).toBe(200);
            expect(geminiSse.headers.get("content-type")).toContain("text/event-stream");
            const sseBody = yield* Effect.promise(() => geminiSse.text());
            expect(sseBody).toContain('"text":"hi"');
            expect(receivedRequests[0]?.url).toBe(
              "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            );
            expect(receivedRequests[0]?.headers["x-goog-api-key"]).toBe(
              "AIzaRealCompanyGeminiSecret",
            );

            // Gemini SSE with ?key=<token> query auth -> stripped before forwarding!
            const geminiQueryKey = yield* Effect.promise(() =>
              handler(
                new Request(
                  `http://team.local/api/team/provider-proxy/company-gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${encodeURIComponent(syncToken.token)}`,
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ contents: [] }),
                  },
                ),
              ),
            );
            expect(geminiQueryKey.status).toBe(200);
            expect(receivedRequests[1]?.url).toBe(
              "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            );
            expect(receivedRequests[1]?.headers["x-goog-api-key"]).toBe(
              "AIzaRealCompanyGeminiSecret",
            );

            // Gemini SSE with percent-encoded ?%6bey=<token> query auth -> STILL stripped before forwarding!
            const geminiEncodedKey = yield* Effect.promise(() =>
              handler(
                new Request(
                  `http://team.local/api/team/provider-proxy/company-gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&%6bey=${encodeURIComponent(syncToken.token)}`,
                  {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ contents: [] }),
                  },
                ),
              ),
            );
            expect(geminiEncodedKey.status).toBe(200);
            expect(receivedRequests[2]?.url).toBe(
              "/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            );
            expect(receivedRequests[2]?.headers["x-goog-api-key"]).toBe(
              "AIzaRealCompanyGeminiSecret",
            );

            // Claude enterprise gateway with x-api-key inbound -> Authorization: Bearer outbound!
            const claudeRes = yield* Effect.promise(() =>
              handler(
                new Request(
                  "http://team.local/api/team/provider-proxy/company-claude/v1/messages",
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-api-key": syncToken.token,
                      "anthropic-version": "2023-06-01",
                    },
                    body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
                  },
                ),
              ),
            );
            expect(claudeRes.status).toBe(200);
            expect(receivedRequests[3]?.url).toBe("/v1/messages");
            expect(receivedRequests[3]?.headers.authorization).toBe("Bearer gateway-bearer-secret");
            expect(receivedRequests[3]?.headers["x-api-key"]).toBeUndefined();
            expect(receivedRequests[3]?.headers["anthropic-version"]).toBe("2023-06-01");
          } finally {
            yield* Effect.promise(() => dispose());
          }
        } finally {
          yield* Effect.promise(
            () => new Promise<void>((resolve) => upstreamServer.close(() => resolve())),
          );
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
