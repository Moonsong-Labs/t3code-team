// oxlint-disable effecttsgo/node-builtin-import -- Local loopback HTTP mock hub for RunnerTurnStart claim & revocation verification.
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamId, TeamMemberId, TeamViewId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as RunnerBinding from "./RunnerBinding.ts";
import { claimScheduledRunnerTurn } from "./RunnerTurnStart.ts";
import type { TeamRepository } from "./TeamRepository.ts";

it.effect("keeps a runner binding scoped to the peer that installed it", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const environmentId = EnvironmentId.make("runner");
    const teamId = TeamId.make("hub-team");
    const request = {
      environmentId,
      teamId,
      binding: {
        environmentId,
        teamId,
        runnerSecret: "A".repeat(43),
        teamServerUrl: "https://hub.example.com",
      },
    };
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-a")).toBe(true);
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(false);
    yield* RunnerBinding.clearRunnerBindingForSession(store, "peer-b");
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(false);
    yield* RunnerBinding.clearRunnerBindingForSession(store, "peer-a");
    expect(yield* RunnerBinding.writeRunnerBinding(store, request, "peer-b")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.unwrap(
        Effect.sync(() => {
          const values = new Map<string, Uint8Array>();
          return Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
            set: (key, value) =>
              Effect.sync(() => {
                values.set(key, value);
              }),
            remove: (key) =>
              Effect.sync(() => {
                values.delete(key);
              }),
          });
        }),
      ),
    ),
  ),
);

it.live(
  "claimScheduledRunnerTurn verifies prepared tuple, re-validates with hub, and abandons leases on denial",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const teamId = TeamId.make("hub-team");
        const environmentId = EnvironmentId.make("runner-env");
        const taskId = ScheduledTaskId.make("task-1");
        const projectId = ProjectId.make("proj-1");
        const providerInstanceId = ProviderInstanceId.make("team:hub-team:api");
        const threadId = ThreadId.make("thread-1");
        const runId = RunId.make("run-1");
        const runnerSecret = "B".repeat(43);

        let validateStatus = 204;
        const completedPaths: Array<string> = [];
        const revokedPaths: Array<string> = [];
        const hub = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly url: string; readonly close: () => Promise<void> }>(
                (resolve, reject) => {
                  const server = NodeHttp.createServer((req, res) => {
                    const chunks: Array<Buffer> = [];
                    req.on("data", (c: Buffer) => chunks.push(c));
                    req.on("end", () => {
                      if (req.url === "/api/team/runner/scheduled-turn/prepare") {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(
                          JSON.stringify({
                            authorKind: "team_automation",
                            authorMemberId: null,
                            viewId: TeamViewId.make("view-1"),
                            mcpAccessLevel: "minimal",
                            leaseVersion: "v1",
                            providerProxyToken: "proxy-lease-1",
                            githubLease: {
                              hasCredential: true,
                              leaseId: "gh-lease-1",
                              leaseToken: "gh-token-1",
                              expiresAt: "2026-12-01T01:00:00.000Z",
                              identity: null,
                            },
                            provider: {
                              provider: {
                                id: "prov-1",
                                teamId,
                                providerInstanceId: ProviderInstanceId.make("api"),
                                driver: ProviderDriverKind.make("codex"),
                                displayName: "API",
                                deliveryStrategy: "proxy",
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
                              teamName: "Hub",
                              skills: [],
                              preprompts: [],
                              assetsRevision: 0,
                            },
                          }),
                        );
                        return;
                      }
                      if (req.url === "/api/team/runner/scheduled-turn/validate") {
                        res.writeHead(validateStatus);
                        res.end();
                        return;
                      }
                      if (req.url === "/api/team/runner/scheduled-turn/complete") {
                        completedPaths.push(req.headers.authorization ?? "");
                        res.writeHead(204);
                        res.end();
                        return;
                      }
                      if (req.url === "/api/team/github-lease/revoke") {
                        revokedPaths.push(Buffer.concat(chunks).toString("utf8"));
                        res.writeHead(204);
                        res.end();
                        return;
                      }
                      res.writeHead(404);
                      res.end();
                    });
                  });
                  server.on("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const port = (server.address() as { port: number }).port;
                    resolve({
                      url: `http://127.0.0.1:${port}`,
                      close: () =>
                        new Promise<void>((done) => {
                          server.closeAllConnections?.();
                          server.close(() => done());
                        }),
                    });
                  });
                },
              ),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const values = new Map<string, Uint8Array>();
        const store = ServerSecretStore.ServerSecretStore.of({
          get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
          set: (key, value) =>
            Effect.sync(() => {
              values.set(key, value);
            }),
          create: () => Effect.die("unused"),
          getOrCreateRandom: () => Effect.die("unused"),
          remove: (key) =>
            Effect.sync(() => {
              values.delete(key);
            }),
        });
        const binding = {
          environmentId,
          teamId,
          runnerSecret,
          teamServerUrl: hub.url,
        };
        expect(
          yield* RunnerBinding.writeRunnerBinding(
            store,
            { environmentId, teamId, binding },
            "peer-1",
          ),
        ).toBe(true);

        const httpClient = yield* HttpClient.HttpClient;
        const repo = {
          getRunnerTaskTeam: (id: ScheduledTaskId) => Effect.succeed(id === taskId ? teamId : null),
        } as unknown as TeamRepository["Service"];

        const prepare = (messageId: MessageId) =>
          RunnerBinding.prepareRunnerTurn(store, httpClient, binding, {
            taskId,
            environmentId,
            threadId,
            turnId: `msg:${messageId}`,
            projectId,
            providerInstanceId,
            isNewThread: true,
          });

        // 1. Mismatched tuple (wrong projectId / providerInstanceId / teamServerUrl) rejects & abandons leases.
        const msgMismatch = MessageId.make("m-mismatch");
        yield* prepare(msgMismatch);
        const mismatchErr = yield* Effect.flip(
          claimScheduledRunnerTurn({
            repository: repo,
            store,
            taskId,
            projectId: ProjectId.make("wrong-proj"),
            threadId,
            runId,
            messageId: msgMismatch,
            providerInstanceId,
          }),
        );
        expect(mismatchErr._tag).toBe("RunnerTurnAuthorizationError");
        expect(completedPaths).toEqual(["Bearer proxy-lease-1"]);
        expect(revokedPaths).toHaveLength(1);
        expect(
          yield* RunnerBinding.lookupPreparedRunnerTurn(store, threadId, `msg:${msgMismatch}`),
        ).toBeNull();

        // 2. Hub re-validation denial (403) rejects & abandons proxy + GitHub leases.
        const msgRevoked = MessageId.make("m-revoked");
        yield* prepare(msgRevoked);
        validateStatus = 403;
        const revokedErr = yield* Effect.flip(
          claimScheduledRunnerTurn({
            repository: repo,
            store,
            taskId,
            projectId,
            threadId,
            runId,
            messageId: msgRevoked,
            providerInstanceId,
          }),
        );
        expect(revokedErr.message).toContain("revoked authorization");
        expect(completedPaths).toHaveLength(2);
        expect(revokedPaths).toHaveLength(2);

        // 3. Valid claim activates runner turn and returns teamAutomation principal.
        const msgOk = MessageId.make("m-ok");
        yield* prepare(msgOk);
        validateStatus = 204;
        const claimed = yield* claimScheduledRunnerTurn({
          repository: repo,
          store,
          taskId,
          projectId,
          threadId,
          runId,
          messageId: msgOk,
          providerInstanceId,
        });
        expect(claimed).not.toBeNull();
        expect(claimed!.teamAutomation).toEqual({
          taskId,
          teamId,
          projectId,
          environmentId,
          viewId: TeamViewId.make("view-1"),
          mcpAccessLevel: "minimal",
        });
        expect(RunnerBinding.activeRunnerTurn(store, threadId)?.turnId).toBe(`msg:${msgOk}`);
        yield* claimed!.release;
        expect(RunnerBinding.activeRunnerTurn(store, threadId)).toBeUndefined();
      }),
    ).pipe(Effect.provide(FetchHttpClient.layer)),
);
