import * as TeamProviderManager from "./TeamProviderManager.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Local mock GitHub API and binding digest helpers for HTTP route tests.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  makeTeamProviderInstanceId,
  TeamGitHubRemoteLeaseIssueResponse,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
} from "@t3tools/contracts/team";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it } from "@effect/vitest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import * as TeamGitHubHttp from "./githubBrokerHttp.ts";
import * as RunnerBinding from "./RunnerBinding.ts";
import * as RunnerScheduledTaskHttp from "./runnerScheduledTaskHttp.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import * as TeamGitHubRepository from "./TeamGitHubRepository.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";

const decodeLease = Schema.decodeUnknownSync(TeamGitHubRemoteLeaseIssueResponse);
const decodePreparedPayload = Schema.decodeUnknownSync(
  Schema.Struct({
    authorMemberId: Schema.String,
    githubLease: TeamGitHubRemoteLeaseIssueResponse,
  }),
);

function startMockGitHubApi() {
  return new Promise<{
    readonly baseUrl: string;
    readonly close: () => Promise<void>;
    readonly setRunnerBindingActive: (active: boolean) => void;
  }>((resolve, reject) => {
    let runnerBindingActive = true;
    const server = NodeHttp.createServer((req, res) => {
      if (
        req.url === "/api/team/runner/scheduled-tasks" &&
        req.headers.authorization === "Bearer peer-session"
      ) {
        res.writeHead(runnerBindingActive ? 200 : 403, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/user" && req.headers.authorization === "Bearer PAT_ALICE") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 1,
            login: "alice-gh",
            name: "Alice",
            email: "alice@acme.dev",
          }),
        );
        return;
      }
      if (req.url === "/user" && req.headers.authorization === "Bearer PAT_BOB") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 2,
            login: "bob-gh",
            name: "Bob",
            email: "bob@acme.dev",
          }),
        );
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        setRunnerBindingActive: (active) => {
          runnerBindingActive = active;
        },
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function swapAllowedGitHubOriginsEnv(value: string | undefined): string | undefined {
  const prev = process.env.T3_TEAM_GITHUB_ALLOWED_API_ORIGINS;
  if (value === undefined) {
    delete process.env.T3_TEAM_GITHUB_ALLOWED_API_ORIGINS;
  } else {
    process.env.T3_TEAM_GITHUB_ALLOWED_API_ORIGINS = value;
  }
  return prev;
}

function makeHttpTestLayer() {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    PlatformNodeCrypto.layer,
    FetchHttpClient.layer,
  );
  const base = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-team-gh-http-test-",
    teamHubOnly: true,
  }).pipe(Layer.provideMerge(platform));
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(base));
  const authSessions = AuthSessions.layer.pipe(Layer.provide(persistence));
  const serverEnv = ServerEnvironment.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(secrets),
    Layer.provide(base),
  );
  const sessions = SessionStore.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(persistence, secrets, authSessions, serverEnv)),
    Layer.provide(base),
  );
  const envAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(sessions),
    Layer.provideMerge(secrets),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(base),
  );
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const assetsRepo = TeamAssetsRepository.layer.pipe(Layer.provide(persistence));
  const githubRepo = TeamGitHubRepository.layer.pipe(
    Layer.provide(persistence),
    Layer.provide(base),
  );
  const teamService = TeamService.layer.pipe(
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(githubRepo),
    Layer.provideMerge(sessions),
    Layer.provideMerge(secrets),
    Layer.provideMerge(serverEnv),
    Layer.provideMerge(base),
  );
  return Layer.mergeAll(
    Layer.mock(TeamProviderManager.TeamProviderManager)({
      issueInternalProxySessionToken: () =>
        Effect.succeed({ T3_TEAM_PROXY_TOKEN: "runner-api-proxy-token" }),
      revokeRunnerProxyToken: () => Effect.succeed(true),
    }),
    TeamGitHubBroker.layer.pipe(Layer.provideMerge(teamService)),
    envAuth,
  );
}

describe("TeamGitHubHttp (/api/team/github-lease/*)", () => {
  it.live(
    "Personal colleagues cannot issue or revoke host GitHub leases, including promoted owners",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "creator" });
        yield* team.initializeTeam({
          sessionId: owner.sessionId,
          payload: { teamType: "personal", name: "Knowledge", ownerPseudo: "creator" },
        });
        const invite = yield* team.createInvite({
          sessionId: owner.sessionId,
          payload: { role: "regular", password: "personal-member-password" },
        });
        const joined = yield* team.redeemInvite({
          token: invite.token,
          password: "personal-member-password",
          pseudo: "colleague",
          client: { deviceType: "desktop", label: "Colleague" },
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE team_members SET role = 'owner' WHERE id = ${joined.member.id}`;
        const colleague = yield* sessions.verify(joined.accessToken);
        const token = (yield* team.issueLocalSyncToken(colleague.sessionId)).token;
        let revocations = 0;
        const context = yield* Effect.context<
          | TeamGitHubBroker.TeamGitHubBroker
          | TeamService.TeamService
          | TeamRepository.TeamRepository
          | TeamAssetsRepository.TeamAssetsRepository
          | TeamGitHubRepository.TeamGitHubRepository
          | AuthSessions.AuthSessionRepository
          | EnvironmentAuth.EnvironmentAuth
        >();
        const { handler, dispose } = HttpRouter.toWebHandler(
          TeamGitHubHttp.layer.pipe(
            Layer.provide(
              Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
                revokeRemoteTurnLease: () =>
                  Effect.sync(() => {
                    revocations++;
                    return true;
                  }),
              }),
            ),
            Layer.provideMerge(Layer.succeedContext(context)),
          ),
          { disableLogger: true },
        );
        try {
          for (const [path, body] of [
            ["revoke", {}],
            ["revoke", { threadId: "creator-thread" }],
            ["issue", { threadId: "creator-thread", turnId: "turn", environmentId: "host" }],
          ] as const) {
            const response = yield* Effect.promise(() =>
              handler(
                new Request(`http://team.local/api/team/github-lease/${path}`, {
                  method: "POST",
                  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            expect(response.status).toBe(403);
          }
          expect(revocations).toBe(0);
        } finally {
          yield* Effect.promise(dispose);
        }
      }).pipe(Effect.scoped, Effect.provide(makeHttpTestLayer())),
  );
  it.live(
    "enforces environment ACL, blocks cross-member spoofing, resolves exact tuple, and revokes cleanly",
    () => {
      const fullLayer = makeHttpTestLayer();

      return Effect.gen(function* () {
        const mockGitHub = yield* Effect.acquireRelease(
          Effect.promise(() => startMockGitHubApi()),
          (m) => Effect.promise(() => m.close()),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => swapAllowedGitHubOriginsEnv(mockGitHub.baseUrl)),
          (prev) =>
            Effect.sync(() => {
              swapAllowedGitHubOriginsEnv(prev);
            }),
        );
        const team = yield* TeamService.TeamService;
        const repo = yield* TeamRepository.TeamRepository;
        const sessionStore = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;

        const aliceSession = yield* sessionStore.issue({
          subject: "alice",
          scopes: ["orchestration:read", "orchestration:operate", "access:write"],
          client: { label: "Alice", deviceType: "desktop", os: "linux" },
        });
        const init = yield* team.initializeTeam({
          sessionId: aliceSession.sessionId,
          payload: {
            teamType: "professional" as const,
            name: "Acme",
            ownerPseudo: "alice",
          },
        });
        const invite = yield* team.createInvite({
          sessionId: aliceSession.sessionId,
          payload: { role: "regular", prefilledPseudo: "bob" },
        });
        const bobJoined = yield* team.redeemInvite({
          token: invite.token,
          pseudo: "bob",
          client: { label: "Bob", deviceType: "desktop", os: "linux" },
        });
        const bobSessionRows = yield* sql<{ readonly session_id: string }>`
            SELECT session_id FROM team_session_meta WHERE member_id = ${bobJoined.member.id} LIMIT 1
          `;
        const bobSessionId = AuthSessionId.make(bobSessionRows[0]!.session_id);

        yield* team.connectMyGitHub({
          sessionId: aliceSession.sessionId,
          payload: { token: "PAT_ALICE", apiBaseUrl: mockGitHub.baseUrl },
        });
        yield* team.connectMyGitHub({
          sessionId: bobSessionId,
          payload: { token: "PAT_BOB", apiBaseUrl: mockGitHub.baseUrl },
        });

        const adminOnlyEnvId = EnvironmentId.make("env-admin-only");
        yield* repo.createEnvironment({
          id: TeamEnvironmentRecordId.make("te-1"),
          teamId: init.team.id,
          environmentId: adminOnlyEnvId,
          name: "Admin Runner",
          isDefault: false,
          peerLinkId: adminOnlyEnvId,
          accessRule: { roles: ["owner", "admin"], memberIds: [] },
          createdAt: "2026-11-26T12:00:00.000Z",
          updatedAt: "2026-11-26T12:00:00.000Z",
        });

        const aliceToken = (yield* team.issueLocalSyncToken(aliceSession.sessionId)).token;
        const bobToken = (yield* team.issueLocalSyncToken(bobSessionId)).token;

        const seedAttributedTurn = (input: {
          readonly threadId: ThreadId;
          readonly turnId: string;
          readonly environmentId: EnvironmentId;
          readonly creatorMemberId: typeof init.owner.id;
          readonly authorMemberId: typeof init.owner.id;
          readonly viewId?: typeof init.team.defaultViewId;
          readonly locked?: boolean;
        }) =>
          Effect.gen(function* () {
            yield* repo.recordThreadAttribution({
              threadId: input.threadId,
              teamId: init.team.id,
              creatorMemberId: input.creatorMemberId,
              viewId: input.viewId ?? init.team.defaultViewId,
              ...(input.locked !== undefined ? { locked: input.locked } : {}),
              executionEnvironmentId: input.environmentId,
              createdAt: "2026-11-26T12:00:00.000Z",
            });
            yield* repo.recordTurnAttribution({
              turnId: input.turnId,
              threadId: input.threadId,
              authorMemberId: input.authorMemberId,
              createdAt: "2026-11-26T12:00:00.000Z",
            });
          });

        const testContext = yield* Effect.context<
          | TeamService.TeamService
          | TeamRepository.TeamRepository
          | TeamAssetsRepository.TeamAssetsRepository
          | TeamGitHubBroker.TeamGitHubBroker
          | TeamGitHubRepository.TeamGitHubRepository
          | AuthSessions.AuthSessionRepository
          | EnvironmentAuth.EnvironmentAuth
        >();
        const runnerToken = "runner-scheduled-token";
        yield* sql`UPDATE team_environments
          SET runner_secret_hash = '66c9b1787c2a7de89ba9ea72975e156626a9b8ee4c76f3bb28c18f14a9cf8cf4'
          WHERE environment_id = ${adminOnlyEnvId}`;
        const now = yield* DateTime.now;
        const routerLayer = Layer.mergeAll(TeamGitHubHttp.layer, TeamGitHubHttp.runnerLayer).pipe(
          Layer.provideMerge(Layer.succeedContext(testContext)),
          Layer.provide(
            Layer.mock(PeerLinks)({
              resolve: (environmentId) =>
                Effect.succeed({
                  url: mockGitHub.baseUrl,
                  token: "peer-session",
                  capabilities: { repositoryIdentity: false },
                  link: {
                    environmentId,
                    label: "runner",
                    urls: [mockGitHub.baseUrl],
                    access: "full-access",
                    linkedAt: now,
                    expiresAt: DateTime.add(now, { hours: 2 }),
                    lastReachedAt: now,
                    lastError: null,
                  },
                }),
            }),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, {
          disableLogger: true,
        });
        const callHandler = (url: string, body: unknown, token?: string) =>
          Effect.promise(() =>
            handler(
              new Request(url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify(body),
              }),
            ),
          );

        try {
          const scheduledTaskId = ScheduledTaskId.make("scheduled-remote-member");
          const scheduledThreadId = ThreadId.make("scheduled-remote-thread");
          const scheduledRunId = "scheduled-remote-run";
          const scheduledMessageId = "scheduled-remote-message";
          const createdAt = DateTime.formatIso(now);
          yield* team.saveScheduledTaskMeta({
            taskId: scheduledTaskId,
            teamId: init.team.id,
            environmentId: adminOnlyEnvId,
            viewId: init.team.defaultViewId,
            ownerKind: "member",
            ownerMemberId: init.owner.id,
            actorMemberId: init.owner.id,
            locked: false,
            mcpAccessLevel: "minimal",
          });
          yield* sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
              model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
              created_at, updated_at, last_run_status, run_count
            ) VALUES (
              ${scheduledTaskId}, 'Scheduled check', 'Check', 1, '{}', 'project', '{}',
              '{}', 'full-access', 'default', 'user', 'web', ${createdAt}, ${createdAt}, 'never', 0
            )
          `;
          yield* seedAttributedTurn({
            threadId: scheduledThreadId,
            environmentId: adminOnlyEnvId,
            turnId: scheduledRunId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES (${scheduledRunId}, ${scheduledThreadId}, 0, 'devReplay', 'running', ${createdAt},
              json_object('userMessageId', ${scheduledMessageId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${scheduledMessageId}, ${scheduledThreadId}, 'user', 0, ${createdAt}, ${createdAt},
              json_object('scheduledTaskId', ${scheduledTaskId}))
          `;
          const scheduledRequest = {
            taskId: scheduledTaskId,
            environmentId: adminOnlyEnvId,
            threadId: scheduledThreadId,
            turnId: scheduledRunId,
          };
          const scheduledEndpoint = "http://team.local/api/team/github-lease/issue-scheduled";
          expect((yield* callHandler(scheduledEndpoint, scheduledRequest, aliceToken)).status).toBe(
            403,
          );
          expect(
            (yield* callHandler(scheduledEndpoint, scheduledRequest, "outbound-peer-token")).status,
          ).toBe(403);
          expect(
            (yield* callHandler(
              "http://team.local/api/team/github-lease/issue",
              scheduledRequest,
              aliceToken,
            )).status,
          ).toBe(403);
          expect(
            (yield* callHandler(
              scheduledEndpoint,
              { ...scheduledRequest, turnId: "wrong-run" },
              runnerToken,
            )).status,
          ).toBe(403);
          const grant = yield* callHandler(scheduledEndpoint, scheduledRequest, runnerToken);
          expect(grant.status).toBe(200);
          const scheduledLease = decodeLease(yield* Effect.promise(() => grant.json()));
          expect(scheduledLease.identity?.githubLogin).toBe("alice-gh");
          const leaseRequest = {
            ...scheduledRequest,
            leaseId: scheduledLease.leaseId,
            leaseToken: scheduledLease.leaseToken,
          };
          const resolveEndpoint = "http://team.local/api/team/github-lease/resolve";
          expect((yield* callHandler(resolveEndpoint, leaseRequest)).status).toBe(200);
          yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = ${scheduledTaskId}`;
          expect(
            (yield* callHandler(scheduledEndpoint, scheduledRequest, runnerToken)).status,
          ).toBe(403);
          yield* sql`UPDATE scheduled_tasks SET enabled = 1 WHERE task_id = ${scheduledTaskId}`;
          expect((yield* callHandler(resolveEndpoint, leaseRequest)).status).toBe(403);
          const resumedGrant = yield* callHandler(scheduledEndpoint, scheduledRequest, runnerToken);
          expect(resumedGrant.status).toBe(200);
          const resumedLease = decodeLease(yield* Effect.promise(() => resumedGrant.json()));
          const resumedRequest = {
            ...scheduledRequest,
            leaseId: resumedLease.leaseId,
            leaseToken: resumedLease.leaseToken,
          };
          const renewEndpoint = "http://team.local/api/team/github-lease/renew";
          expect((yield* callHandler(renewEndpoint, resumedRequest)).status).toBe(200);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${scheduledRunId}`;
          expect((yield* callHandler(renewEndpoint, resumedRequest)).status).toBe(403);

          // The hub has schedule authority and attribution for this runner without a local run.
          const providerInstanceId = makeTeamProviderInstanceId(
            init.team.id,
            ProviderInstanceId.make("test"),
          );
          yield* team.upsertProvider({
            sessionId: aliceSession.sessionId,
            payload: {
              providerInstanceId: ProviderInstanceId.make("test"),
              driver: ProviderDriverKind.make("codex"),
              deliveryStrategy: "proxy",
              upstreamBaseUrl: "https://api.openai.com/v1",
              apiKey: "test-api-key",
            },
          });
          yield* sql`UPDATE team_scheduled_task_meta SET project_id = 'project', runner_provider_id = ${providerInstanceId}
            WHERE task_id = ${scheduledTaskId}`;
          const authorizeEndpoint = "http://team.local/api/team/runner/scheduled-turn/authorize";
          const prepareEndpoint = "http://team.local/api/team/runner/scheduled-turn/prepare";
          const prepareRequest = {
            ...scheduledRequest,
            threadId: ThreadId.make("runner-only-scheduled-thread"),
            turnId: "runner-only-turn",
            projectId: "project",
            providerInstanceId,
            isNewThread: true,
          };
          expect((yield* callHandler(authorizeEndpoint, prepareRequest, aliceToken)).status).toBe(
            403,
          );
          expect((yield* callHandler(authorizeEndpoint, prepareRequest, runnerToken)).status).toBe(
            204,
          );
          expect((yield* callHandler(prepareEndpoint, prepareRequest, aliceToken)).status).toBe(
            403,
          );
          expect(
            (yield* callHandler(
              prepareEndpoint,
              {
                ...prepareRequest,
                projectId: "wrong-project",
              },
              runnerToken,
            )).status,
          ).toBe(403);
          const prepared = yield* callHandler(prepareEndpoint, prepareRequest, runnerToken);
          expect(prepared.status).toBe(200);
          const preparedPayload = decodePreparedPayload(
            yield* Effect.promise(() => prepared.json()),
          );
          expect(preparedPayload.authorMemberId).toBe(init.owner.id);
          const runnerLease = preparedPayload.githubLease;
          const runnerResolve = {
            ...prepareRequest,
            leaseId: runnerLease.leaseId,
            leaseToken: runnerLease.leaseToken,
          };
          expect((yield* callHandler(resolveEndpoint, runnerResolve)).status).toBe(200);
          mockGitHub.setRunnerBindingActive(false);
          expect((yield* callHandler(resolveEndpoint, runnerResolve)).status).toBe(403);
          mockGitHub.setRunnerBindingActive(true);
          expect((yield* callHandler(resolveEndpoint, runnerResolve)).status).toBe(403);
          yield* sql`UPDATE team_scheduled_task_meta SET enabled = 0
            WHERE task_id = ${scheduledTaskId}`;
          expect((yield* callHandler(resolveEndpoint, runnerResolve)).status).toBe(403);

          // Unknown hub-local turn is rejected (P1-2)
          const missingTupleRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: EnvironmentId.make("default-team-environment"),
              threadId: ThreadId.make("t-nonexistent"),
              turnId: "turn-nonexistent",
            },
            aliceToken,
          );
          expect(missingTupleRes.status).toBe(404);

          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-1"),
            turnId: "turn-1",
            environmentId: adminOnlyEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
          });

          // Regular Bob is denied on admin-only environment
          const bobDenied = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-1"),
              turnId: "turn-1",
            },
            bobToken,
          );
          expect(bobDenied.status).toBe(403);

          // Alice cannot spoof Bob's memberId
          const spoofRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-1"),
              turnId: "turn-1",
              authorMemberId: bobJoined.member.id,
            },
            aliceToken,
          );
          expect(spoofRes.status).toBe(403);

          // Alice issues single-turn lease on admin-only env for her attributed turn
          const issueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-1"),
              turnId: "turn-1",
            },
            aliceToken,
          );
          expect(issueRes.status).toBe(200);
          const issued = (yield* Effect.promise(() => issueRes.json())) as {
            readonly hasCredential: boolean;
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          expect(issued.hasCredential).toBe(true);

          // Resolve works with exact tuple
          const resolveRes = yield* callHandler("http://team.local/api/team/github-lease/resolve", {
            leaseId: issued.leaseId,
            leaseToken: issued.leaseToken,
            environmentId: adminOnlyEnvId,
            threadId: ThreadId.make("t-1"),
            turnId: "turn-1",
          });
          expect(resolveRes.status).toBe(200);
          expect(yield* Effect.promise(() => resolveRes.json())).toMatchObject({
            token: "PAT_ALICE",
            githubLogin: "alice-gh",
          });

          // Bob cannot revoke Alice's lease without the leaseToken
          const bobRevokeRes = yield* callHandler(
            "http://team.local/api/team/github-lease/revoke",
            { leaseId: issued.leaseId },
            bobToken,
          );
          expect(bobRevokeRes.status).toBe(200);
          expect(yield* Effect.promise(() => bobRevokeRes.json())).toEqual({ revoked: false });

          // Remote environment revokes using (leaseId, leaseToken)
          const revokeRes = yield* callHandler("http://team.local/api/team/github-lease/revoke", {
            leaseId: issued.leaseId,
            leaseToken: issued.leaseToken,
          });
          expect(revokeRes.status).toBe(200);
          expect(yield* Effect.promise(() => revokeRes.json())).toEqual({ revoked: true });

          // Subsequent resolve fails closed with 403
          const resolveAfter = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: issued.leaseId,
              leaseToken: issued.leaseToken,
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-1"),
              turnId: "turn-1",
            },
          );
          expect(resolveAfter.status).toBe(403);

          // Shared environment: verify foreign-tuple DoS rejection (P1-2) and ACL/detach revocation
          const sharedEnvId = EnvironmentId.make("env-shared-acl");
          yield* repo.createEnvironment({
            id: TeamEnvironmentRecordId.make("te-2"),
            teamId: init.team.id,
            environmentId: sharedEnvId,
            name: "Shared Runner",
            isDefault: false,
            peerLinkId: null,
            accessRule: { roles: ["owner", "admin", "regular"], memberIds: [] },
            createdAt: "2026-11-26T12:00:00.000Z",
            updatedAt: "2026-11-26T12:00:00.000Z",
          });

          // P1-2: Bob cannot pre-reserve/DoS Alice's attributed queued turn on a shared environment
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-alice-queued"),
            turnId: "turn-alice-queued-1",
            environmentId: sharedEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
          });
          const bobDosRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-alice-queued"),
              turnId: "turn-alice-queued-1",
            },
            bobToken,
          );
          expect(bobDosRes.status).toBe(403);
          const aliceLegitAfterDos = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-alice-queued"),
              turnId: "turn-alice-queued-1",
            },
            aliceToken,
          );
          expect(aliceLegitAfterDos.status).toBe(200);
          expect(yield* Effect.promise(() => aliceLegitAfterDos.json())).toMatchObject({
            hasCredential: true,
          });

          // Attached runners may start a turn before its attribution reaches the hub.
          const runnerTurn = {
            environmentId: sharedEnvId,
            threadId: ThreadId.make("runner-local-thread"),
            turnId: "runner-local-turn",
          };
          const authorLeases = [];
          for (const [token, login] of [
            [bobToken, "bob-gh"],
            [aliceToken, "alice-gh"],
          ] as const) {
            const response = yield* callHandler(
              "http://team.local/api/team/github-lease/issue",
              runnerTurn,
              token,
            );
            expect(response.status).toBe(200);
            const lease = (yield* Effect.promise(() => response.json())) as {
              readonly leaseId: string;
              readonly leaseToken: string;
            };
            authorLeases.push({ lease, login });
          }
          for (const { lease, login } of authorLeases) {
            const response = yield* callHandler("http://team.local/api/team/github-lease/resolve", {
              ...runnerTurn,
              leaseId: lease.leaseId,
              leaseToken: lease.leaseToken,
            });
            expect(response.status).toBe(200);
            expect(yield* Effect.promise(() => response.json())).toMatchObject({
              githubLogin: login,
            });
          }

          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-shared"),
            turnId: "turn-shared-1",
            environmentId: sharedEnvId,
            creatorMemberId: bobJoined.member.id,
            authorMemberId: bobJoined.member.id,
          });
          const bobIssueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-shared"),
              turnId: "turn-shared-1",
            },
            bobToken,
          );
          expect(bobIssueRes.status).toBe(200);
          const bobLease = (yield* Effect.promise(() => bobIssueRes.json())) as {
            readonly hasCredential: boolean;
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          expect(bobLease.hasCredential).toBe(true);

          // Alice cannot clobber Bob's attributed turn tuple either (403 foreign turn)
          const aliceCollisionRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-shared"),
              turnId: "turn-shared-1",
            },
            aliceToken,
          );
          expect(aliceCollisionRes.status).toBe(403);
          // Bob's lease still resolves cleanly
          const bobStillValid = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: bobLease.leaseId,
              leaseToken: bobLease.leaseToken,
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-shared"),
              turnId: "turn-shared-1",
            },
          );
          expect(bobStillValid.status).toBe(200);

          // Narrowing environment ACL to owner/admin immediately revokes & blocks Bob's lease
          yield* team.updateEnvironment({
            sessionId: aliceSession.sessionId,
            payload: {
              environmentId: sharedEnvId,
              accessRule: { roles: ["owner", "admin"], memberIds: [] },
            },
          });
          const bobAfterAcl = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: bobLease.leaseId,
              leaseToken: bobLease.leaseToken,
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-shared"),
              turnId: "turn-shared-1",
            },
          );
          expect(bobAfterAcl.status).toBe(403);

          // Alice issues on sharedEnvId, then detaching sharedEnvId immediately revokes Alice's lease
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-detach"),
            turnId: "turn-detach-1",
            environmentId: sharedEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
          });
          const aliceOnShared = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-detach"),
              turnId: "turn-detach-1",
            },
            aliceToken,
          );
          expect(aliceOnShared.status).toBe(200);
          const aliceDetachLease = (yield* Effect.promise(() => aliceOnShared.json())) as {
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          yield* team.detachEnvironment({
            sessionId: aliceSession.sessionId,
            payload: { environmentId: sharedEnvId, unlinkPeer: false },
          });
          const aliceAfterDetach = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: aliceDetachLease.leaseId,
              leaseToken: aliceDetachLease.leaseToken,
              environmentId: sharedEnvId,
              threadId: ThreadId.make("t-detach"),
              turnId: "turn-detach-1",
            },
          );
          expect(aliceAfterDetach.status).toBe(403);

          // Restricted read-only sessions (missing orchestration:operate) are denied lease issuance
          // on BOTH direct HTTP session auth AND local-sync token auth!
          const readOnlyAliceSession = yield* sessionStore.issue({
            subject: "alice-ro",
            scopes: ["orchestration:read"],
            client: { label: "Alice ReadOnly", deviceType: "desktop", os: "linux" },
          });
          yield* repo.bindSession({
            sessionId: readOnlyAliceSession.sessionId,
            teamId: init.team.id,
            memberId: init.owner.id,
            boundAt: "2026-11-26T12:00:00.000Z",
          });
          const roDirectIssue = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-ro-direct"),
              turnId: "turn-ro-1",
            },
            readOnlyAliceSession.token,
          );
          expect(roDirectIssue.status).toBe(403);

          const roSyncToken = (yield* team.issueLocalSyncToken(readOnlyAliceSession.sessionId))
            .token;
          const roSyncIssue = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-ro-sync"),
              turnId: "turn-ro-2",
            },
            roSyncToken,
          );
          expect(roSyncIssue.status).toBe(403);

          // Even the owner may only configure the automation account, never redeem its token.
          expect(
            (yield* callHandler(
              "http://team.local/api/team/github-lease/issue",
              {
                environmentId: adminOnlyEnvId,
                threadId: ThreadId.make("t-auto-owner"),
                turnId: "turn-auto-owner",
                authorKind: "team_automation",
              },
              aliceToken,
            )).status,
          ).toBe(403);
          const operateOnlyAlice = yield* sessionStore.issue({
            subject: "alice-op",
            scopes: ["orchestration:read", "orchestration:operate"],
            client: { label: "Alice OpOnly", deviceType: "desktop", os: "linux" },
          });
          yield* repo.bindSession({
            sessionId: operateOnlyAlice.sessionId,
            teamId: init.team.id,
            memberId: init.owner.id,
            boundAt: "2026-11-26T12:00:00.000Z",
          });
          const autoWithoutAccessWrite = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-auto-scope"),
              turnId: "turn-auto-scope",
              authorKind: "team_automation",
            },
            operateOnlyAlice.token,
          );
          expect(autoWithoutAccessWrite.status).toBe(403);

          // Promoting Bob to admin lets him issue on adminOnlyEnvId; demoting Bob back to regular
          // proactively purges his active remote lease on adminOnlyEnvId!
          yield* team.updateMemberRole({
            sessionId: aliceSession.sessionId,
            payload: { memberId: bobJoined.member.id, role: "admin" },
          });
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-demote"),
            turnId: "turn-demote-1",
            environmentId: adminOnlyEnvId,
            creatorMemberId: bobJoined.member.id,
            authorMemberId: bobJoined.member.id,
          });
          const bobAdminIssue = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-demote"),
              turnId: "turn-demote-1",
            },
            bobToken,
          );
          expect(bobAdminIssue.status).toBe(200);
          const bobAdminLease = (yield* Effect.promise(() => bobAdminIssue.json())) as {
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          // Valid active lease can be renewed via /api/team/github-lease/renew
          const bobRenewOk = yield* callHandler("http://team.local/api/team/github-lease/renew", {
            leaseId: bobAdminLease.leaseId,
            leaseToken: bobAdminLease.leaseToken,
            environmentId: adminOnlyEnvId,
            threadId: ThreadId.make("t-demote"),
            turnId: "turn-demote-1",
          });
          expect(bobRenewOk.status).toBe(200);
          expect(yield* Effect.promise(() => bobRenewOk.json())).toMatchObject({
            expiresAt: expect.any(String),
          });
          yield* team.updateMemberRole({
            sessionId: aliceSession.sessionId,
            payload: { memberId: bobJoined.member.id, role: "regular" },
          });
          const teamBroker = yield* TeamGitHubBroker.TeamGitHubBroker;
          expect(
            yield* teamBroker.hasActiveTurnLease({
              threadId: ThreadId.make("t-demote"),
              turnId: "turn-demote-1",
            }),
          ).toBe(false);
          const bobDemoteRenew = yield* callHandler(
            "http://team.local/api/team/github-lease/renew",
            {
              leaseId: bobAdminLease.leaseId,
              leaseToken: bobAdminLease.leaseToken,
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-demote"),
              turnId: "turn-demote-1",
            },
          );
          expect(bobDemoteRenew.status).toBe(403);
          const bobDemoteResolve = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: bobAdminLease.leaseId,
              leaseToken: bobAdminLease.leaseToken,
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-demote"),
              turnId: "turn-demote-1",
            },
          );
          expect(bobDemoteResolve.status).toBe(403);

          // P1-3: Revoking the issuing session immediately invalidates its remote lease on resolve,
          // renew, and hasActiveTurnLease — even while the member remains active with another session!
          const aliceSecondSession = yield* sessionStore.issue({
            subject: "alice-ephemeral",
            scopes: ["orchestration:read", "orchestration:operate"],
            client: { label: "Alice Laptop", deviceType: "desktop", os: "linux" },
          });
          yield* repo.bindSession({
            sessionId: aliceSecondSession.sessionId,
            teamId: init.team.id,
            memberId: init.owner.id,
            boundAt: "2026-11-26T12:00:00.000Z",
          });
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-session-revoke"),
            turnId: "turn-session-revoke-1",
            environmentId: adminOnlyEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
          });
          const sessionIssueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-session-revoke"),
              turnId: "turn-session-revoke-1",
            },
            aliceSecondSession.token,
          );
          expect(sessionIssueRes.status).toBe(200);
          const sessionLease = (yield* Effect.promise(() => sessionIssueRes.json())) as {
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          expect(
            yield* teamBroker.hasActiveTurnLease({
              threadId: ThreadId.make("t-session-revoke"),
              turnId: "turn-session-revoke-1",
            }),
          ).toBe(true);
          yield* sessionStore.revoke(aliceSecondSession.sessionId);
          expect(
            yield* teamBroker.hasActiveTurnLease({
              threadId: ThreadId.make("t-session-revoke"),
              turnId: "turn-session-revoke-1",
            }),
          ).toBe(false);
          const afterSessionRevokeResolve = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: sessionLease.leaseId,
              leaseToken: sessionLease.leaseToken,
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-session-revoke"),
              turnId: "turn-session-revoke-1",
            },
          );
          expect(afterSessionRevokeResolve.status).toBe(403);
          const afterSessionRevokeRenew = yield* callHandler(
            "http://team.local/api/team/github-lease/renew",
            {
              leaseId: sessionLease.leaseId,
              leaseToken: sessionLease.leaseToken,
              environmentId: adminOnlyEnvId,
              threadId: ThreadId.make("t-session-revoke"),
              turnId: "turn-session-revoke-1",
            },
          );
          expect(afterSessionRevokeRenew.status).toBe(403);

          // P1-3: Absolute maxExpiresAtMs cap clamps renewal (expiry expiration tested with TestClock below)
          const boundedLease = yield* teamBroker.issueRemoteTurnLease({
            teamId: init.team.id,
            environmentId: adminOnlyEnvId,
            threadId: ThreadId.make("t-bounded"),
            turnId: "turn-bounded-1",
            authorKind: "member",
            authorMemberId: init.owner.id,
            issuingSessionId: aliceSession.sessionId,
            ttlMs: 1_000,
            maxLifetimeMs: 1_500,
          });
          expect(boundedLease.hasCredential).toBe(true);
          const renewedBounded = yield* teamBroker.renewRemoteTurnLease({
            leaseId: boundedLease.leaseId!,
            leaseToken: boundedLease.leaseToken!,
            environmentId: adminOnlyEnvId,
            threadId: ThreadId.make("t-bounded"),
            turnId: "turn-bounded-1",
            ttlMs: 60_000,
          });
          expect(renewedBounded).not.toBeNull();
          // Renewed expiry must be clamped to maxExpiresAtMs (within ~2s of issuance, not +60s).
          const issuedAtApproxMs = Date.parse(boundedLease.expiresAt!) - 1_000;
          expect(Date.parse(renewedBounded!.expiresAt) - issuedAtApproxMs).toBeLessThanOrEqual(
            2_000,
          );

          // P3-3: modo may revoke remote leases via session-auth HTTP on unlocked readable threads,
          // while locked threads and unreadable admin-only views remain admin-only.
          const modoInvite = yield* team.createInvite({
            sessionId: aliceSession.sessionId,
            payload: { role: "modo", prefilledPseudo: "carol" },
          });
          const carolJoined = yield* team.redeemInvite({
            token: modoInvite.token,
            pseudo: "carol",
            client: { label: "Carol", deviceType: "desktop", os: "linux" },
          });
          const carolSessionRows = yield* sql<{ readonly session_id: string }>`
            SELECT session_id FROM team_session_meta WHERE member_id = ${carolJoined.member.id} LIMIT 1
          `;
          const carolSessionId = AuthSessionId.make(carolSessionRows[0]!.session_id);
          const carolToken = (yield* team.issueLocalSyncToken(carolSessionId)).token;

          const modoEnvId = EnvironmentId.make("env-modo-test");
          yield* repo.createEnvironment({
            id: TeamEnvironmentRecordId.make("te-modo"),
            teamId: init.team.id,
            environmentId: modoEnvId,
            name: "Modo Test Runner",
            isDefault: false,
            peerLinkId: null,
            accessRule: { roles: ["owner", "admin", "modo", "regular"], memberIds: [] },
            createdAt: "2026-11-26T12:00:00.000Z",
            updatedAt: "2026-11-26T12:00:00.000Z",
          });
          const adminOnlyView = yield* team.createView({
            sessionId: aliceSession.sessionId,
            payload: {
              name: "Secret Ops",
              readRule: { roles: ["owner", "admin"], memberIds: [] },
              postRule: { roles: ["owner", "admin"], memberIds: [] },
            },
          });

          // 1. Unlocked readable thread: Carol (modo) CAN revoke Alice's remote lease
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-modo-unlocked"),
            turnId: "turn-modo-unlocked-1",
            environmentId: modoEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
            locked: false,
          });
          const unlockedIssueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: modoEnvId,
              threadId: ThreadId.make("t-modo-unlocked"),
              turnId: "turn-modo-unlocked-1",
            },
            aliceToken,
          );
          expect(unlockedIssueRes.status).toBe(200);
          const unlockedLease = (yield* Effect.promise(() => unlockedIssueRes.json())) as {
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          const carolRevokeUnlocked = yield* callHandler(
            "http://team.local/api/team/github-lease/revoke",
            { leaseId: unlockedLease.leaseId },
            carolToken,
          );
          expect(carolRevokeUnlocked.status).toBe(200);
          expect(yield* Effect.promise(() => carolRevokeUnlocked.json())).toEqual({
            revoked: true,
          });

          // 2. Locked thread: Carol (modo) CANNOT revoke Alice's remote lease
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-modo-locked"),
            turnId: "turn-modo-locked-1",
            environmentId: modoEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
            locked: true,
          });
          const lockedIssueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: modoEnvId,
              threadId: ThreadId.make("t-modo-locked"),
              turnId: "turn-modo-locked-1",
            },
            aliceToken,
          );
          expect(lockedIssueRes.status).toBe(200);
          const lockedLease = (yield* Effect.promise(() => lockedIssueRes.json())) as {
            readonly leaseId: string;
            readonly leaseToken: string;
          };
          const carolRevokeLocked = yield* callHandler(
            "http://team.local/api/team/github-lease/revoke",
            { leaseId: lockedLease.leaseId },
            carolToken,
          );
          expect(carolRevokeLocked.status).toBe(200);
          expect(yield* Effect.promise(() => carolRevokeLocked.json())).toEqual({
            revoked: false,
          });
          // Locked lease remains valid for Alice
          const lockedStillValid = yield* callHandler(
            "http://team.local/api/team/github-lease/resolve",
            {
              leaseId: lockedLease.leaseId,
              leaseToken: lockedLease.leaseToken,
              environmentId: modoEnvId,
              threadId: ThreadId.make("t-modo-locked"),
              turnId: "turn-modo-locked-1",
            },
          );
          expect(lockedStillValid.status).toBe(200);

          // 3. Admin-only unreadable view: Carol (modo) CANNOT revoke Alice's remote lease
          yield* seedAttributedTurn({
            threadId: ThreadId.make("t-modo-secret-view"),
            turnId: "turn-modo-secret-1",
            environmentId: modoEnvId,
            creatorMemberId: init.owner.id,
            authorMemberId: init.owner.id,
            viewId: adminOnlyView.id,
            locked: false,
          });
          const secretIssueRes = yield* callHandler(
            "http://team.local/api/team/github-lease/issue",
            {
              environmentId: modoEnvId,
              threadId: ThreadId.make("t-modo-secret-view"),
              turnId: "turn-modo-secret-1",
            },
            aliceToken,
          );
          expect(secretIssueRes.status).toBe(200);
          const secretLease = (yield* Effect.promise(() => secretIssueRes.json())) as {
            readonly leaseId: string;
          };
          const carolRevokeSecret = yield* callHandler(
            "http://team.local/api/team/github-lease/revoke",
            { leaseId: secretLease.leaseId },
            carolToken,
          );
          expect(carolRevokeSecret.status).toBe(200);
          expect(yield* Effect.promise(() => carolRevokeSecret.json())).toEqual({
            revoked: false,
          });
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.scoped, Effect.provide(fullLayer));
    },
  );

  it.effect(
    "P1-3: enforces absolute maxExpiresAtMs expiration on renewRemoteTurnLease and resolveRemoteTurnLease via TestClock",
    () => {
      const platform = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        FetchHttpClient.layer,
      );
      const base = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-team-gh-http-clock-test-",
        teamHubOnly: true,
      }).pipe(Layer.provideMerge(platform));
      const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
      const secrets = ServerSecretStore.layer.pipe(Layer.provide(base));
      const authSessions = AuthSessions.layer.pipe(Layer.provide(persistence));
      const serverEnv = ServerEnvironment.layer.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(secrets),
        Layer.provide(base),
      );
      const sessions = SessionStore.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(persistence, secrets, authSessions, serverEnv)),
        Layer.provide(base),
      );
      const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
      const assetsRepo = TeamAssetsRepository.layer.pipe(Layer.provide(persistence));
      const githubRepo = TeamGitHubRepository.layer.pipe(
        Layer.provide(persistence),
        Layer.provide(base),
      );
      const teamService = TeamService.layer.pipe(
        Layer.provideMerge(teamRepo),
        Layer.provideMerge(assetsRepo),
        Layer.provideMerge(githubRepo),
        Layer.provideMerge(sessions),
        Layer.provideMerge(secrets),
        Layer.provideMerge(serverEnv),
        Layer.provideMerge(base),
      );
      const fullLayer = TeamGitHubBroker.layer.pipe(Layer.provideMerge(teamService));

      return Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const repo = yield* TeamRepository.TeamRepository;
        const githubRepoSvc = yield* TeamGitHubRepository.TeamGitHubRepository;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const sessionStore = yield* SessionStore.SessionStore;
        const broker = yield* TeamGitHubBroker.TeamGitHubBroker;

        const aliceSession = yield* sessionStore.issue({
          subject: "alice-clock",
          scopes: ["orchestration:read", "orchestration:operate", "access:write"],
          client: { label: "Alice", deviceType: "desktop", os: "linux" },
        });
        const init = yield* team.initializeTeam({
          sessionId: aliceSession.sessionId,
          payload: {
            teamType: "professional" as const,
            name: "Acme",
            ownerPseudo: "alice",
          },
        });
        const secretKey = TeamGitHubRepository.teamMemberGitHubSecretKey(
          init.team.id,
          init.owner.id,
        );
        yield* TeamGitHubRepository.writeTeamGitHubSecret(secretStore, secretKey, {
          authMethod: "pat",
          accessToken: "PAT_ALICE_CLOCK",
          apiBaseUrl: "https://api.github.com",
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
        });
        yield* githubRepoSvc.upsertMemberCredential({
          memberId: init.owner.id,
          teamId: init.team.id,
          authMethod: "pat",
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
          apiBaseUrl: "https://api.github.com",
          secretKey,
          connectedAt: "2026-11-26T12:00:00.000Z",
          updatedAt: "2026-11-26T12:00:00.000Z",
        });
        const runnerEnvId = EnvironmentId.make("env-clock-runner");
        yield* repo.createEnvironment({
          id: TeamEnvironmentRecordId.make("te-clock"),
          teamId: init.team.id,
          environmentId: runnerEnvId,
          name: "Clock Runner",
          isDefault: false,
          peerLinkId: null,
          accessRule: { roles: ["owner", "admin", "regular"], memberIds: [] },
          createdAt: "2026-11-26T12:00:00.000Z",
          updatedAt: "2026-11-26T12:00:00.000Z",
        });

        const issued = yield* broker.issueRemoteTurnLease({
          teamId: init.team.id,
          environmentId: runnerEnvId,
          threadId: ThreadId.make("t-clock"),
          turnId: "turn-clock-1",
          authorKind: "member",
          authorMemberId: init.owner.id,
          issuingSessionId: aliceSession.sessionId,
          ttlMs: 10_000,
          maxLifetimeMs: 25_000,
        });
        expect(issued.hasCredential).toBe(true);

        // Advance 9s and renew by 60s -> clamped to 25s maxLifetimeMs from issuance.
        yield* TestClock.adjust("9 seconds");
        const renewed = yield* broker.renewRemoteTurnLease({
          leaseId: issued.leaseId!,
          leaseToken: issued.leaseToken!,
          environmentId: runnerEnvId,
          threadId: ThreadId.make("t-clock"),
          turnId: "turn-clock-1",
          ttlMs: 60_000,
        });
        expect(renewed).not.toBeNull();
        expect(Date.parse(renewed!.expiresAt)).toBe(25_000);

        // Advance past maxExpiresAtMs (total 26s): both renew and resolve fail closed.
        yield* TestClock.adjust("17 seconds");
        expect(
          yield* broker.renewRemoteTurnLease({
            leaseId: issued.leaseId!,
            leaseToken: issued.leaseToken!,
            environmentId: runnerEnvId,
            threadId: ThreadId.make("t-clock"),
            turnId: "turn-clock-1",
            ttlMs: 60_000,
          }),
        ).toBeNull();
        expect(
          yield* broker.resolveRemoteTurnLease({
            leaseId: issued.leaseId!,
            leaseToken: issued.leaseToken!,
            environmentId: runnerEnvId,
            threadId: ThreadId.make("t-clock"),
            turnId: "turn-clock-1",
          }),
        ).toBeNull();
        expect(
          yield* broker.hasActiveTurnLease({
            threadId: ThreadId.make("t-clock"),
            turnId: "turn-clock-1",
          }),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(fullLayer));
    },
  );

  it.effect(
    "enforces Origin CSRF, peerLink full-access, environment match, and active-session takeover protection on /api/team/runner/binding",
    () =>
      Effect.gen(function* () {
        const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const serverEnv = yield* ServerEnvironment.ServerEnvironment;
        const hereEnvId = yield* serverEnv.getEnvironmentId;

        let activeCaller: {
          readonly sessionId: AuthSessionId;
          readonly peerLink: boolean;
          readonly access: "read-only" | "full-access";
        } | null = null;
        const peerA = yield* sessions.issue({ subject: "peer-a" });
        const peerB = yield* sessions.issue({ subject: "peer-b" });

        const clock = yield* Clock.Clock;
        const authSessionsRepo = yield* AuthSessions.AuthSessionRepository;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const team = yield* TeamService.TeamService;
        const repo = yield* TeamRepository.TeamRepository;
        const broker = yield* TeamGitHubBroker.TeamGitHubBroker;
        const routerLayer = TeamGitHubHttp.runnerLayer.pipe(
          Layer.provide(Layer.mock(PeerLinks)({})),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(Clock.Clock, clock),
              Layer.succeed(ServerEnvironment.ServerEnvironment, serverEnv),
              Layer.succeed(ServerSecretStore.ServerSecretStore, secrets),
              Layer.succeed(AuthSessions.AuthSessionRepository, authSessionsRepo),
              Layer.succeed(TeamService.TeamService, team),
              Layer.succeed(TeamRepository.TeamRepository, repo),
              Layer.succeed(TeamGitHubBroker.TeamGitHubBroker, broker),
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
                ...envAuth,
                authenticateMcpClient: () =>
                  activeCaller === null
                    ? Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}))
                    : Effect.succeed({
                        sessionId: activeCaller.sessionId,
                        label: "Peer",
                        access: activeCaller.access,
                        peerLink: activeCaller.peerLink,
                      }),
              }),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const bindingBody = {
          environmentId: hereEnvId,
          teamId: TeamId.make("hub-team"),
          binding: {
            environmentId: hereEnvId,
            teamId: TeamId.make("hub-team"),
            runnerSecret: "S".repeat(43),
            teamServerUrl: "https://hub.example.com",
          },
        };
        const postBinding = (body: unknown, extraHeaders?: Record<string, string>) =>
          Effect.promise(() =>
            handler(
              new Request("http://runner.local/api/team/runner/binding", {
                method: "POST",
                headers: { "content-type": "application/json", ...extraHeaders },
                body: JSON.stringify(body),
              }),
            ),
          );

        // Browser Origin CSRF rejected even for valid peerLink full-access caller.
        activeCaller = { sessionId: peerA.sessionId, peerLink: true, access: "full-access" };
        expect((yield* postBinding(bindingBody, { origin: "https://evil.example" })).status).toBe(
          403,
        );

        // Non-peerLink and read-only peerLink callers rejected.
        activeCaller = { sessionId: peerA.sessionId, peerLink: false, access: "full-access" };
        expect((yield* postBinding(bindingBody)).status).toBe(403);
        activeCaller = { sessionId: peerA.sessionId, peerLink: true, access: "read-only" };
        expect((yield* postBinding(bindingBody)).status).toBe(403);

        // Mismatched environmentId rejected.
        activeCaller = { sessionId: peerA.sessionId, peerLink: true, access: "full-access" };
        expect(
          (yield* postBinding({ ...bindingBody, environmentId: EnvironmentId.make("other-env") }))
            .status,
        ).toBe(403);

        // Valid binding by peerA succeeds (204).
        expect((yield* postBinding(bindingBody)).status).toBe(204);

        // Second peer session cannot hijack while peerA's session is active (previousActive === true).
        activeCaller = { sessionId: peerB.sessionId, peerLink: true, access: "full-access" };
        expect((yield* postBinding(bindingBody)).status).toBe(403);

        // Once peerA's session is revoked, peerB can rebind cleanly.
        yield* sessions.revoke(peerA.sessionId);
        expect((yield* postBinding(bindingBody)).status).toBe(204);
      }).pipe(Effect.scoped, Effect.provide(makeHttpTestLayer())),
  );

  it.effect(
    "enforces CSRF, peerLink/session binding, SHA-256 checkBinding, cross-team task isolation, and provider-team match on /api/team/runner/scheduled-tasks",
    () =>
      Effect.gen(function* () {
        const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const repo = yield* TeamRepository.TeamRepository;

        const teamA = TeamId.make("team-a");
        const teamB = TeamId.make("team-b");
        const envId = EnvironmentId.make("runner-env");
        const runnerSecret = "R".repeat(43);
        const runnerHash = NodeCrypto.createHash("sha256").update(runnerSecret).digest("hex");
        const peerSessionId = AuthSessionId.make("peer-session-a");

        expect(
          yield* RunnerBinding.writeRunnerBinding(
            secrets,
            {
              environmentId: envId,
              teamId: teamA,
              binding: {
                environmentId: envId,
                teamId: teamA,
                runnerSecret,
                teamServerUrl: "https://hub.example.com",
              },
            },
            peerSessionId,
          ),
        ).toBe(true);

        const taskAId = ScheduledTaskId.make("task-a");
        const taskBId = ScheduledTaskId.make("task-b");
        expect(yield* repo.registerRunnerTask(taskAId, teamA)).toBe(true);
        expect(yield* repo.registerRunnerTask(taskBId, teamB)).toBe(true);
        expect(yield* repo.getRunnerTaskTeam(taskAId)).toBe(teamA);

        const makeTask = (id: ScheduledTaskId): ScheduledTask => ({
          id,
          title: `Task ${id}`,
          prompt: "Run checks",
          enabled: true,
          schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
          projectId: ProjectId.make("proj-1"),
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: {
            instanceId: makeTeamProviderInstanceId(teamA, ProviderInstanceId.make("api")),
            model: "gpt-5",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          threadMode: "new_thread",
          threadId: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          nextRunAt: null,
          lastRunAt: null,
          lastRunStatus: "never",
          lastRunError: null,
          runCount: 0,
        });

        let activeCaller: {
          readonly sessionId: AuthSessionId;
          readonly peerLink: boolean;
          readonly access: "read-only" | "full-access";
        } = { sessionId: peerSessionId, peerLink: true, access: "full-access" };

        const savedTasks = new Map<ScheduledTaskId, ScheduledTask>([
          [taskAId, makeTask(taskAId)],
          [taskBId, makeTask(taskBId)],
        ]);
        const routerLayer = RunnerScheduledTaskHttp.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(TeamRepository.TeamRepository, repo),
              Layer.succeed(ServerSecretStore.ServerSecretStore, secrets),
              Layer.mock(TeamProviderManager.TeamProviderManager)({
                notifyTeamServerAssetsOrProvidersChanged: () => Effect.void,
                getVirtualProviderConfigs: Effect.succeed({
                  [makeTeamProviderInstanceId(teamA, ProviderInstanceId.make("api"))]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    displayName: "Team API",
                  },
                }),
              }),
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
                ...envAuth,
                authenticateMcpClient: () =>
                  Effect.succeed({
                    sessionId: activeCaller.sessionId,
                    label: "Peer",
                    access: activeCaller.access,
                    peerLink: activeCaller.peerLink,
                  }),
              }),
              Layer.mock(ScheduledTaskService)({
                list: () =>
                  Effect.succeed({
                    tasks: Array.from(savedTasks.values()),
                  }),
                upsert: (input) =>
                  Effect.sync(() => {
                    const id = input.id ?? ScheduledTaskId.make("generated");
                    const task = { ...makeTask(id), title: input.title };
                    savedTasks.set(id, task);
                    return { task };
                  }),
              }),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const postTask = (body: unknown, extraHeaders?: Record<string, string>) =>
          Effect.promise(() =>
            handler(
              new Request("http://runner.local/api/team/runner/scheduled-tasks", {
                method: "POST",
                headers: { "content-type": "application/json", ...extraHeaders },
                body: JSON.stringify(body),
              }),
            ),
          );

        // Origin CSRF, non-peerLink, read-only, and mismatched peerSessionId are all 403.
        expect(
          (yield* postTask(
            { teamId: teamA, environmentId: envId, command: { _tag: "checkBinding", runnerHash } },
            { origin: "https://evil.example" },
          )).status,
        ).toBe(403);
        activeCaller = { sessionId: peerSessionId, peerLink: false, access: "full-access" };
        expect(
          (yield* postTask({
            teamId: teamA,
            environmentId: envId,
            command: { _tag: "checkBinding", runnerHash },
          })).status,
        ).toBe(403);
        activeCaller = { sessionId: peerSessionId, peerLink: true, access: "read-only" };
        expect(
          (yield* postTask({
            teamId: teamA,
            environmentId: envId,
            command: { _tag: "checkBinding", runnerHash },
          })).status,
        ).toBe(403);
        activeCaller = {
          sessionId: AuthSessionId.make("wrong-peer"),
          peerLink: true,
          access: "full-access",
        };
        expect(
          (yield* postTask({
            teamId: teamA,
            environmentId: envId,
            command: { _tag: "checkBinding", runnerHash },
          })).status,
        ).toBe(403);

        // Restore valid peer caller: bad SHA-256 hash rejected, matching hash succeeds.
        activeCaller = { sessionId: peerSessionId, peerLink: true, access: "full-access" };
        expect(
          (yield* postTask({
            teamId: teamA,
            environmentId: envId,
            command: { _tag: "checkBinding", runnerHash: "0".repeat(64) },
          })).status,
        ).toBe(403);
        expect(
          (yield* postTask({
            teamId: teamA,
            environmentId: envId,
            command: { _tag: "checkBinding", runnerHash },
          })).status,
        ).toBe(200);

        // Cross-team task isolation: list filters out teamB's task, and mutating teamB's task fails.
        const listRes = yield* postTask({
          teamId: teamA,
          environmentId: envId,
          command: { _tag: "list", ids: [taskAId, taskBId] },
        });
        expect(listRes.status).toBe(200);
        expect(yield* Effect.promise(() => listRes.json())).toMatchObject({
          tasks: [{ id: taskAId }],
        });

        const crossTeamRes = yield* postTask({
          teamId: teamA,
          environmentId: envId,
          command: { _tag: "runNow", id: taskBId },
        });
        expect(crossTeamRes.status).toBe(400);
        expect(yield* Effect.promise(() => crossTeamRes.json())).toMatchObject({
          message: expect.stringContaining("does not belong to this team"),
        });

        // Upsert with mismatched provider teamId or instanceId fails closed; valid upsert succeeds.
        const newTaskId = ScheduledTaskId.make("task-new");
        const baseUpsertInput = {
          title: "Daily audit",
          prompt: "Audit repo",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60 * 60 * 1000 },
          projectId: ProjectId.make("proj-1"),
          workspaceStrategy: { type: "root" as const },
          modelSelection: {
            instanceId: makeTeamProviderInstanceId(teamA, ProviderInstanceId.make("api")),
            model: "gpt-5",
          },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          threadMode: "new_thread" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
        };
        const makeProviderBundle = (ownerTeamId: TeamId, providerInstanceId: string) => ({
          provider: {
            id: "prov-1",
            teamId: ownerTeamId,
            providerInstanceId: ProviderInstanceId.make(providerInstanceId),
            driver: ProviderDriverKind.make("codex"),
            displayName: "Team API",
            deliveryStrategy: "proxy" as const,
            upstreamBaseUrl: "https://api.openai.com/v1",
            apiKeyHeader: null,
            apiKeyPrefix: null,
            config: {},
            hasSecret: true,
            enabled: true,
            updatedByMemberId: TeamMemberId.make("owner-1"),
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          teamName: "Team A",
          skills: [],
          preprompts: [],
          assetsRevision: 0,
        });

        const wrongProviderTeam = yield* postTask({
          teamId: teamA,
          environmentId: envId,
          command: {
            _tag: "upsert",
            id: newTaskId,
            input: baseUpsertInput,
            provider: makeProviderBundle(teamB, "api"),
          },
        });
        expect(wrongProviderTeam.status).toBe(400);
        expect(yield* Effect.promise(() => wrongProviderTeam.json())).toMatchObject({
          message: expect.stringContaining("provider does not match"),
        });

        const wrongInstance = yield* postTask({
          teamId: teamA,
          environmentId: envId,
          command: {
            _tag: "upsert",
            id: newTaskId,
            input: baseUpsertInput,
            provider: makeProviderBundle(teamA, "other-api"),
          },
        });
        expect(wrongInstance.status).toBe(400);

        const validUpsert = yield* postTask({
          teamId: teamA,
          environmentId: envId,
          command: {
            _tag: "upsert",
            id: newTaskId,
            input: baseUpsertInput,
            provider: makeProviderBundle(teamA, "api"),
          },
        });
        expect(validUpsert.status).toBe(200);
        expect(yield* Effect.promise(() => validUpsert.json())).toMatchObject({
          task: { id: newTaskId, title: "Daily audit" },
        });
      }).pipe(Effect.scoped, Effect.provide(makeHttpTestLayer())),
  );
});
