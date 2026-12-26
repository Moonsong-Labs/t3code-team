// oxlint-disable effecttsgo/node-builtin-import -- Local loopback mock runner for scheduledTaskWsHandlers two-phase rollback verification.
import * as NodeHttp from "node:http";
import { seedAssignedPersonalThread } from "./personalTeam.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes, type AuthClientMetadata } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DeviceHostId, DeviceId, type DeviceServiceState } from "@t3tools/contracts/device";
import type {
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { PreviewTabId, type PreviewEvent } from "@t3tools/contracts/preview";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  ALL_TEAM_ROLES,
  TeamEnvironmentRecordId,
  makeTeamProviderInstanceId,
} from "@t3tools/contracts/team";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import * as TeamRepository from "./TeamRepository.ts";
import * as TeamService from "./TeamService.ts";
import { makeScheduledTaskMutationHandlers } from "./scheduledTaskWsHandlers.ts";
import {
  interceptTeamThreadSnooze,
  assertCanReadAssetResource,
  filterDeviceStateForSession,
  filterPreviewEventsStreamForSession,
  filterSearchThreadsResultForSession,
  filterShellSnapshotForSession,
  filterTerminalMetadataStreamForSession,
  filterThreadRecordByReadableIds,
  guardThreadExecutionStreamForSession,
  guardThreadScopedStreamForSession,
  prepareTeamDispatchAttribution,
  withTeamShellAccessUpdates,
} from "./wsHandlers.ts";

const testClient: AuthClientMetadata = {
  deviceType: "desktop",
  label: "Test App",
};

const makeTestLayer = (teamHubOnly = false) => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const base = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-team-ws-access-",
    teamHubOnly,
  }).pipe(Layer.provideMerge(platform));
  const persistence = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  const secrets = ServerSecretStore.layer.pipe(Layer.provide(base));
  const authDeps = Layer.mergeAll(
    persistence,
    secrets,
    AuthSessions.layer.pipe(Layer.provide(persistence)),
    ServerEnvironment.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(secrets),
      Layer.provide(base),
    ),
  );
  const sessions = SessionStore.layer.pipe(Layer.provideMerge(authDeps), Layer.provide(base));
  const teamRepo = TeamRepository.layer.pipe(Layer.provide(persistence));
  const assetsRepo = TeamAssetsRepository.layer.pipe(Layer.provide(persistence));
  const teamService = TeamService.layer.pipe(
    Layer.provideMerge(teamRepo),
    Layer.provideMerge(assetsRepo),
    Layer.provideMerge(sessions),
    Layer.provideMerge(secrets),
    Layer.provide(base),
  );
  return Layer.mergeAll(teamService, teamRepo, assetsRepo, sessions, persistence, base);
};

const makeThreadShell = (threadId: ThreadId, title: string): OrchestrationV2ThreadShell =>
  ({
    id: threadId,
    projectId: ProjectId.make("proj-1"),
    title,
  }) as unknown as OrchestrationV2ThreadShell;

describe("Team WS access enforcement helpers", () => {
  it.effect(
    "Personal colleague visits and unread changes stay out of the owner's event stream",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "host-creator" });
        yield* team.initializeTeam({
          sessionId: owner.sessionId,
          payload: { teamType: "personal", name: "Knowledge", ownerPseudo: "creator" },
        });
        const invite = yield* team.createInvite({
          sessionId: owner.sessionId,
          payload: { role: "regular", password: "personal-test-password" },
        });
        const joined = yield* team.redeemInvite({
          password: "personal-test-password",
          token: invite.token,
          pseudo: "colleague",
          client: testClient,
        });
        const colleague = yield* sessions.verify(joined.accessToken);
        const threadId = ThreadId.make("creator-shared");
        yield* seedAssignedPersonalThread(threadId);
        yield* team.recordThreadCreated({ sessionId: owner.sessionId, threadId });
        const fakeProjectionStore = {
          getThreadShell: () =>
            Effect.succeed({
              latestRunCompletedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
            }),
        } as never;
        const visitCommand = {
          type: "thread.visit" as const,
          commandId: CommandId.make("visit"),
          threadId,
          visitedAt: "2026-12-01T00:00:00.000Z",
          opened: true,
        };
        const markUnreadCommand = {
          type: "thread.mark-unread" as const,
          commandId: CommandId.make("unread"),
          threadId,
        };
        expect(yield* interceptTeamThreadSnooze(team, colleague.sessionId, visitCommand)).toBe(
          true,
        );
        expect(yield* interceptTeamThreadSnooze(team, owner.sessionId, visitCommand)).toBe(true);
        expect(
          yield* interceptTeamThreadSnooze(
            team,
            colleague.sessionId,
            markUnreadCommand,
            fakeProjectionStore,
          ),
        ).toBe(true);
        expect(
          yield* interceptTeamThreadSnooze(
            team,
            owner.sessionId,
            markUnreadCommand,
            fakeProjectionStore,
          ),
        ).toBe(true);
        // Colleague's visit/unread updates do not overwrite owner's per-member watermark.
        expect(
          yield* team.recordActorThreadVisit({
            actor: { kind: "session", sessionId: colleague.sessionId },
            threadId,
            visitedAt: "2026-12-02T00:00:00.000Z",
          }),
        ).toBe(true);
        expect(
          yield* team.listActorThreadVisits({ kind: "session", sessionId: colleague.sessionId }, [
            threadId,
          ]),
        ).toEqual([{ threadId, lastVisitedAt: "2026-12-02T00:00:00.000Z" }]);
        expect(
          yield* team.listActorThreadVisits({ kind: "session", sessionId: owner.sessionId }, [
            threadId,
          ]),
        ).toEqual([{ threadId, lastVisitedAt: "2026-11-30T23:59:59.999Z" }]);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
  it.effect(
    "filters shell snapshots, search results, thread records, assets, and revokes live shell & thread streams on view narrowing",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const sessions = yield* SessionStore.SessionStore;

        const aliceSession = yield* sessions.issue({ subject: "alice" });
        yield* team.initializeTeam({
          sessionId: aliceSession.sessionId,
          payload: {
            teamType: "professional" as const,
            name: "Access Team",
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
          client: testClient,
        });
        const bobSession = yield* sessions.verify(bobRedeemed.accessToken);

        const staffOnly = yield* team.createView({
          sessionId: aliceSession.sessionId,
          payload: {
            name: "Staff Only",
            readRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
            postRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
          },
        });

        const publicThreadId = ThreadId.make("thread-public-1");
        const secretThreadId = ThreadId.make("thread-secret-1");
        yield* team.prepareThreadAttribution({
          sessionId: aliceSession.sessionId,
          threadId: publicThreadId,
        });
        yield* team.prepareThreadAttribution({
          sessionId: aliceSession.sessionId,
          threadId: secretThreadId,
          viewId: staffOnly.id,
        });

        const fullSnapshot = {
          snapshotSequence: 10,
          projects: [],
          threads: [
            makeThreadShell(publicThreadId, "Public thread"),
            makeThreadShell(secretThreadId, "Secret thread"),
          ],
          archivedThreads: [],
        } as unknown as OrchestrationV2ShellSnapshot;

        // 1. Shell snapshot filtering hides Staff Only thread from Bob, keeps both for Alice.
        const bobSnapshot = yield* filterShellSnapshotForSession(
          team,
          bobSession.sessionId,
          fullSnapshot,
        );
        expect(bobSnapshot.threads.map((t) => t.id)).toEqual([publicThreadId]);

        const aliceSnapshot = yield* filterShellSnapshotForSession(
          team,
          aliceSession.sessionId,
          fullSnapshot,
        );
        expect(aliceSnapshot.threads.map((t) => t.id)).toEqual([publicThreadId, secretThreadId]);

        // 2. Search results and thread records exclude restricted threads for Bob.
        const searchResult = {
          matches: [
            { threadId: publicThreadId, title: "Public" },
            { threadId: secretThreadId, title: "Secret" },
          ],
          threads: fullSnapshot.threads,
          hasMore: false,
        } as unknown as OrchestrationV2SearchThreadsResult;
        const bobSearch = yield* filterSearchThreadsResultForSession(
          team,
          bobSession.sessionId,
          searchResult,
        );
        expect(bobSearch.matches.map((m) => m.threadId)).toEqual([publicThreadId]);
        expect(bobSearch.threads?.map((t) => t.id)).toEqual([publicThreadId]);

        const bobTitles = yield* filterThreadRecordByReadableIds(team, bobSession.sessionId, {
          [publicThreadId]: "Public thread",
          [secretThreadId]: "Secret thread",
        });
        expect(bobTitles).toEqual({ [publicThreadId]: "Public thread" });

        // 3. Asset resource check denies restricted thread files & attachments for Bob.
        yield* assertCanReadAssetResource(team, bobSession.sessionId, {
          _tag: "workspace-file",
          threadId: publicThreadId,
          path: "README.md",
        });
        const bobAssetDenied = yield* Effect.exit(
          assertCanReadAssetResource(team, bobSession.sessionId, {
            _tag: "workspace-file",
            threadId: secretThreadId,
            path: "SECRET.md",
          }),
        );
        expect(bobAssetDenied._tag).toBe("Failure");
        if (bobAssetDenied._tag === "Failure") {
          expect(Cause.squash(bobAssetDenied.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
        }

        // 4. Live shell stream and active thread stream immediately drop/fail when publicThreadId moves to Staff Only.
        const shellQueue = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadQueue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const shellReady = yield* Deferred.make<void>();
        const accessSubscribed = yield* Deferred.make<void>();
        const threadReady = yield* Deferred.make<void>();
        const watchedTeam: TeamService.TeamService["Service"] = {
          ...team,
          subscribeAccessChanges: () =>
            Stream.unwrap(
              team
                .openAccessChangeSubscription()
                .pipe(Effect.tap(() => Deferred.succeed(accessSubscribed, undefined))),
            ),
        };

        yield* Queue.offer(shellQueue, { kind: "snapshot", snapshot: fullSnapshot });
        yield* Queue.offer(threadQueue, { kind: "synchronized" });

        const bobShellFiber = yield* withTeamShellAccessUpdates(
          watchedTeam,
          bobSession.sessionId,
          () => filterShellSnapshotForSession(team, bobSession.sessionId, fullSnapshot),
          Stream.fromQueue(shellQueue),
        ).pipe(
          Stream.tap(() => Deferred.succeed(shellReady, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );

        const bobThreadFiber = yield* guardThreadScopedStreamForSession(
          team,
          bobSession.sessionId,
          publicThreadId,
          Stream.fromQueue(threadQueue),
        ).pipe(
          Stream.tap(() => Deferred.succeed(threadReady, undefined)),
          Stream.runDrain,
          Effect.exit,
          Effect.forkChild,
        );

        yield* Deferred.await(shellReady);
        yield* Deferred.await(accessSubscribed);
        yield* Deferred.await(threadReady);

        // Move publicThreadId to Staff Only -> Bob's shell stream receives fresh snapshot with 0 threads
        // and Bob's active thread stream immediately terminates with EnvironmentAuthorizationError.
        yield* team.setThreadView({
          sessionId: aliceSession.sessionId,
          payload: { threadId: publicThreadId, viewId: staffOnly.id },
        });

        const pushedShellItems = yield* Fiber.join(bobShellFiber);
        expect(pushedShellItems).toHaveLength(2);
        const initialShellItem = pushedShellItems[0]!;
        expect(initialShellItem.kind).toBe("snapshot");
        if (initialShellItem.kind === "snapshot") {
          expect(initialShellItem.snapshot.threads.map((t) => t.id)).toEqual([publicThreadId]);
        }
        const revokedShellItem = pushedShellItems[1]!;
        expect(revokedShellItem.kind).toBe("snapshot");
        if (revokedShellItem.kind === "snapshot") {
          expect(revokedShellItem.snapshot.threads).toEqual([]);
        }

        const threadExit = yield* Fiber.join(bobThreadFiber);
        expect(threadExit._tag).toBe("Failure");
        if (threadExit._tag === "Failure") {
          expect(Cause.squash(threadExit.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
        }

        // Re-widening Staff Only readRule to include regular restores Bob's read access.
        yield* team.updateView({
          sessionId: aliceSession.sessionId,
          payload: {
            viewId: staffOnly.id,
            readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
          },
        });
        expect(yield* team.canReadThread(bobSession.sessionId, publicThreadId)).toBe(true);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "inherits restricted view on thread.fork / delegated_task.request and filters terminal, preview, and device streams",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const sessions = yield* SessionStore.SessionStore;

        const aliceSession = yield* sessions.issue({
          subject: "owner-alice",
          method: "browser-session-cookie",
          scopes: AuthStandardClientScopes,
        });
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

        const staffOnly = yield* team.createView({
          sessionId: aliceSession.sessionId,
          payload: {
            name: "Staff Only",
            readRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
            postRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
          },
        });

        const threadId = ThreadId.make("thread-aux-stream");
        yield* team.recordThreadCreated({
          sessionId: aliceSession.sessionId,
          threadId,
          viewId: staffOnly.id,
        });

        // prepareTeamDispatchAttribution on thread.fork inherits restricted Staff Only view.
        const forkedThreadId = ThreadId.make("thread-aux-fork");
        const prepared = yield* prepareTeamDispatchAttribution(team, aliceSession.sessionId, {
          type: "thread.fork",
          commandId: CommandId.make("cmd-fork-1"),
          sourceThreadId: threadId,
          targetThreadId: forkedThreadId,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        });
        expect(prepared).toBe(forkedThreadId);
        expect(yield* team.canReadThread(bobSession.sessionId, forkedThreadId)).toBe(false);
        expect(yield* team.canReadThread(aliceSession.sessionId, forkedThreadId)).toBe(true);

        // prepareTeamDispatchAttribution on delegated_task.request inherits restricted Staff Only view.
        const delegatedChildId = yield* prepareTeamDispatchAttribution(
          team,
          aliceSession.sessionId,
          {
            type: "delegated_task.request",
            commandId: CommandId.make("cmd-delegate-1"),
            parentThreadId: threadId,
            parentRunId: RunId.make("run-parent-1"),
            parentNodeId: NodeId.make("node-parent-1"),
            task: "Investigate restricted issue",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "user",
            creationSource: "web",
          },
        );
        expect(delegatedChildId).not.toBeNull();
        expect(yield* team.canReadThread(bobSession.sessionId, delegatedChildId!)).toBe(false);
        expect(yield* team.canReadThread(aliceSession.sessionId, delegatedChildId!)).toBe(true);

        // Global terminal metadata and preview event streams filter out restricted threads for Bob.
        const visibleThreadId = ThreadId.make("thread-visible-meta");
        yield* team.recordThreadCreated({
          sessionId: aliceSession.sessionId,
          threadId: visibleThreadId,
        });
        const terminalEvents: ReadonlyArray<TerminalMetadataStreamEvent> = [
          {
            type: "snapshot",
            terminals: [
              {
                threadId,
                terminalId: "term-secret",
                cwd: "/secret/repo",
                worktreePath: null,
                status: "running",
                pid: 101,
                exitCode: null,
                exitSignal: null,
                hasRunningSubprocess: false,
                label: "secret shell",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              {
                threadId: visibleThreadId,
                terminalId: "term-public",
                cwd: "/public/repo",
                worktreePath: null,
                status: "running",
                pid: 102,
                exitCode: null,
                exitSignal: null,
                hasRunningSubprocess: false,
                label: "public shell",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
          { type: "remove", threadId, terminalId: "term-secret" },
          { type: "remove", threadId: visibleThreadId, terminalId: "term-public" },
        ];
        const bobTerminalEvents = yield* Stream.runCollect(
          filterTerminalMetadataStreamForSession(
            team,
            bobSession.sessionId,
            Stream.fromIterable(terminalEvents),
          ),
        );
        expect(bobTerminalEvents).toHaveLength(2);
        expect(bobTerminalEvents[0]).toMatchObject({
          type: "snapshot",
          terminals: [{ threadId: visibleThreadId, terminalId: "term-public" }],
        });
        expect(bobTerminalEvents[1]).toEqual({
          type: "remove",
          threadId: visibleThreadId,
          terminalId: "term-public",
        });

        const previewEvents: ReadonlyArray<PreviewEvent> = [
          {
            type: "closed",
            threadId,
            tabId: PreviewTabId.make("tab-secret"),
            createdAt: "2026-01-01T00:00:00.000Z",
            serverEpoch: "epoch-1",
            revision: 1,
          },
          {
            type: "closed",
            threadId: visibleThreadId,
            tabId: PreviewTabId.make("tab-public"),
            createdAt: "2026-01-01T00:00:00.000Z",
            serverEpoch: "epoch-1",
            revision: 2,
          },
        ];
        const bobPreviewEvents = yield* Stream.runCollect(
          filterPreviewEventsStreamForSession(
            team,
            bobSession.sessionId,
            Stream.fromIterable(previewEvents),
          ),
        );
        expect(bobPreviewEvents.map((event) => event.threadId)).toEqual([visibleThreadId]);

        // Device state sessions and bootingDevices filter out restricted thread IDs for Bob.
        const deviceState: DeviceServiceState = {
          hostStatus: "ready",
          hostStatuses: {},
          hosts: [],
          devices: [],
          sessions: [
            {
              threadId,
              hostId: DeviceHostId.make("local"),
              deviceId: DeviceId.make("sim-secret"),
              platform: "ios",
              openedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              threadId: visibleThreadId,
              hostId: DeviceHostId.make("local"),
              deviceId: DeviceId.make("sim-public"),
              platform: "ios",
              openedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          bootingDevices: [
            {
              threadId,
              hostId: DeviceHostId.make("local"),
              id: DeviceId.make("sim-secret"),
              name: "Secret Sim",
              platform: "ios",
              version: "18.0",
              booted: false,
              physical: false,
            },
            {
              threadId: visibleThreadId,
              hostId: DeviceHostId.make("local"),
              id: DeviceId.make("sim-public"),
              name: "Public Sim",
              platform: "ios",
              version: "18.0",
              booted: false,
              physical: false,
            },
          ],
          onboardingCompleted: true,
          agentAccessEnabled: true,
          hubBasePath: "/tmp/hub",
          revision: 1,
        };
        const bobDeviceState = yield* filterDeviceStateForSession(
          team,
          bobSession.sessionId,
          deviceState,
        );
        expect(bobDeviceState.sessions.map((s) => s.threadId)).toEqual([visibleThreadId]);
        expect((bobDeviceState.bootingDevices ?? []).map((d) => d.threadId)).toEqual([
          visibleThreadId,
        ]);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "guardThreadExecutionStreamForSession blocks Personal Team colleagues while permitting the creator",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const sessions = yield* SessionStore.SessionStore;
        const creator = yield* sessions.issue({ subject: "personal-creator-exec" });
        yield* team.initializeTeam({
          sessionId: creator.sessionId,
          payload: { teamType: "personal", name: "Personal Exec", ownerPseudo: "creator" },
        });
        const invite = yield* team.createInvite({
          sessionId: creator.sessionId,
          payload: { role: "regular", password: "personal-exec-password" },
        });
        const joined = yield* team.redeemInvite({
          token: invite.token,
          password: "personal-exec-password",
          pseudo: "colleague",
          client: testClient,
        });
        const colleague = yield* sessions.verify(joined.accessToken);
        const threadId = ThreadId.make("personal-exec-thread");
        yield* seedAssignedPersonalThread(threadId);
        yield* team.recordThreadCreated({ sessionId: creator.sessionId, threadId });

        // Creator receives execution stream events cleanly.
        const creatorItems = yield* Stream.runCollect(
          guardThreadExecutionStreamForSession(
            team,
            creator.sessionId,
            threadId,
            Stream.make("stdout-1", "stdout-2"),
          ),
        );
        expect(creatorItems).toEqual(["stdout-1", "stdout-2"]);

        // Personal Team colleague is blocked even though the thread's conversation text is readable.
        expect(yield* team.canReadThread(colleague.sessionId, threadId)).toBe(true);
        const colleagueExit = yield* Effect.exit(
          Stream.runCollect(
            guardThreadExecutionStreamForSession(
              team,
              colleague.sessionId,
              threadId,
              Stream.make("stdout-secret"),
            ),
          ),
        );
        expect(colleagueExit._tag).toBe("Failure");
        if (colleagueExit._tag === "Failure") {
          expect(Cause.squash(colleagueExit.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
        }
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect(
    "scheduledTaskWsHandlers blocks runner-managed local edits, prevents cross-env moves, redacts webhooks for modo, and enforces --team-hub-only on local runNow",
    () =>
      Effect.gen(function* () {
        const team = yield* TeamService.TeamService;
        const repo = yield* TeamRepository.TeamRepository;
        const sessions = yield* SessionStore.SessionStore;

        const owner = yield* sessions.issue({ subject: "sched-owner" });
        const init = yield* team.initializeTeam({
          sessionId: owner.sessionId,
          payload: { teamType: "professional", name: "Sched Team", ownerPseudo: "alice" },
        });
        const modoInvite = yield* team.createInvite({
          sessionId: owner.sessionId,
          payload: { role: "modo", prefilledPseudo: "modo" },
        });
        const modoJoined = yield* team.redeemInvite({
          token: modoInvite.token,
          pseudo: "modo",
          client: testClient,
        });
        const modo = yield* sessions.verify(modoJoined.accessToken);

        const localEnvId = (yield* team.getState(owner.sessionId)).environments![0]!.environmentId;
        const remoteEnvId = EnvironmentId.make("env-remote-runner");
        yield* repo.createEnvironment({
          id: TeamEnvironmentRecordId.make("te-remote-sched"),
          teamId: init.team.id,
          environmentId: remoteEnvId,
          name: "Runner",
          isDefault: false,
          peerLinkId: remoteEnvId,
          accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });
        yield* repo.setRunnerSecretHash({
          teamId: init.team.id,
          environmentId: remoteEnvId,
          hash: "a".repeat(64),
        });

        const runnerManagedId = ScheduledTaskId.make("task-runner-managed");
        yield* repo.registerRunnerTask(runnerManagedId, init.team.id);

        const localTaskId = ScheduledTaskId.make("task-local-1");
        const remoteTaskId = ScheduledTaskId.make("task-remote-1");
        yield* team.saveScheduledTaskMeta({
          taskId: localTaskId,
          teamId: init.team.id,
          environmentId: localEnvId,
          viewId: init.team.defaultViewId,
          ownerKind: "member",
          ownerMemberId: init.owner.id,
          actorMemberId: init.owner.id,
          locked: false,
          mcpAccessLevel: "minimal",
        });
        yield* team.saveScheduledTaskMeta({
          taskId: remoteTaskId,
          teamId: init.team.id,
          environmentId: remoteEnvId,
          viewId: init.team.defaultViewId,
          ownerKind: "team",
          ownerMemberId: null,
          actorMemberId: init.owner.id,
          locked: false,
          mcpAccessLevel: "minimal",
        });

        const localTaskWithWebhook: ScheduledTask = {
          id: localTaskId,
          title: "Webhook task",
          prompt: "Handle hook",
          enabled: true,
          schedule: { type: "webhook", signature: null },
          projectId: ProjectId.make("proj-1"),
          sendMode: "queue",
          workspaceStrategy: { type: "root" },
          modelSelection: {
            instanceId: makeTeamProviderInstanceId(init.team.id, ProviderInstanceId.make("api")),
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
          webhook: {
            path: "/api/webhooks/secret-token-123",
            url: "https://hub.example.com/api/webhooks/secret-token-123",
            hasSecret: false,
          },
        };

        const fakeScheduledTasks = {
          list: () => Effect.succeed({ tasks: [localTaskWithWebhook] }),
          setEnabled: (input: { readonly id: ScheduledTaskId; readonly enabled: boolean }) =>
            Effect.succeed({ task: { ...localTaskWithWebhook, enabled: input.enabled } }),
          runNow: () => Effect.succeed({ task: localTaskWithWebhook }),
          upsert: () => Effect.succeed({ task: localTaskWithWebhook }),
        } as unknown as ScheduledTaskService["Service"];

        const fakePeerLinks = {} as unknown as PeerLinks["Service"];

        const ownerHandlers = makeScheduledTaskMutationHandlers({
          teamService: team,
          scheduledTasks: fakeScheduledTasks,
          currentSessionId: owner.sessionId,
          repository: repo,
          peerLinks: fakePeerLinks,
          localEnvironmentId: Effect.succeed(localEnvId),
          assertTeamProviderAllowedForProject: () => Effect.void,
        });
        const modoHandlers = makeScheduledTaskMutationHandlers({
          teamService: team,
          scheduledTasks: fakeScheduledTasks,
          currentSessionId: modo.sessionId,
          repository: repo,
          peerLinks: fakePeerLinks,
          localEnvironmentId: Effect.succeed(localEnvId),
          assertTeamProviderAllowedForProject: () => Effect.void,
        });

        const baseUpsert = {
          title: "Updated",
          prompt: "Check",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60 * 60 * 1000 },
          projectId: ProjectId.make("proj-1"),
          workspaceStrategy: { type: "root" as const },
          modelSelection: {
            instanceId: makeTeamProviderInstanceId(init.team.id, ProviderInstanceId.make("api")),
            model: "gpt-5",
          },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
        };

        // 1. Local edits of runner-managed tasks are blocked.
        const runnerManagedErr = yield* Effect.flip(
          ownerHandlers[WS_METHODS.scheduledTasksUpsert]({ ...baseUpsert, id: runnerManagedId }),
        );
        expect(runnerManagedErr.message).toContain("Manage this task on its team hub");

        // 2. Cross-environment task moves (remote -> local and local -> remote) are rejected.
        const remoteToLocalErr = yield* Effect.flip(
          ownerHandlers[WS_METHODS.scheduledTasksUpsert]({
            ...baseUpsert,
            id: remoteTaskId,
            teamMeta: { environmentId: localEnvId },
          }),
        );
        expect(remoteToLocalErr.message).toContain("cannot move between team environments");

        const localToRemoteErr = yield* Effect.flip(
          ownerHandlers[WS_METHODS.scheduledTasksUpsert]({
            ...baseUpsert,
            id: localTaskId,
            teamMeta: { environmentId: remoteEnvId },
          }),
        );
        expect(localToRemoteErr.message).toContain("cannot move between team environments");

        // 3. Webhook URL redacted on setEnabled for modo (no webhook-read permission), preserved for owner.
        const modoPaused = yield* modoHandlers[WS_METHODS.scheduledTasksSetEnabled]({
          id: localTaskId,
          enabled: false,
        });
        expect(modoPaused.task.enabled).toBe(false);
        expect("webhook" in modoPaused.task ? modoPaused.task.webhook : undefined).toBeUndefined();

        const ownerPaused = yield* ownerHandlers[WS_METHODS.scheduledTasksSetEnabled]({
          id: localTaskId,
          enabled: false,
        });
        expect("webhook" in ownerPaused.task ? ownerPaused.task.webhook?.path : undefined).toBe(
          "/api/webhooks/secret-token-123",
        );

        // 4. --team-hub-only rejects local scheduledTasksRunNow.
        const hubOnlyErr = yield* Effect.flip(
          ownerHandlers[WS_METHODS.scheduledTasksRunNow]({ id: localTaskId }),
        );
        expect(hubOnlyErr).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer(true))),
  );

  it.live(
    "scheduledTaskWsHandlers disables runner task before upsert RPC and rolls back enabled flag on runner failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const team = yield* TeamService.TeamService;
          const repo = yield* TeamRepository.TeamRepository;
          const sessions = yield* SessionStore.SessionStore;

          const owner = yield* sessions.issue({ subject: "rollback-owner" });
          const init = yield* team.initializeTeam({
            sessionId: owner.sessionId,
            payload: { teamType: "professional", name: "Rollback Team", ownerPseudo: "alice" },
          });
          const localEnvId = EnvironmentId.make("env-hub");
          const remoteEnvId = EnvironmentId.make("env-runner");
          yield* repo.createEnvironment({
            id: TeamEnvironmentRecordId.make("te-runner-rb"),
            teamId: init.team.id,
            environmentId: remoteEnvId,
            name: "Runner",
            isDefault: false,
            peerLinkId: remoteEnvId,
            accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          });
          yield* repo.setRunnerSecretHash({
            teamId: init.team.id,
            environmentId: remoteEnvId,
            hash: "b".repeat(64),
          });
          yield* team.upsertProvider({
            sessionId: owner.sessionId,
            payload: {
              providerInstanceId: ProviderInstanceId.make("api"),
              driver: ProviderDriverKind.make("codex"),
              displayName: "API",
              deliveryStrategy: "proxy",
              upstreamBaseUrl: "https://api.openai.com/v1",
              apiKey: "secret-key",
            },
          });

          const taskId = ScheduledTaskId.make("task-rb-1");
          const providerInstanceId = makeTeamProviderInstanceId(
            init.team.id,
            ProviderInstanceId.make("api"),
          );
          yield* team.saveScheduledTaskMeta({
            taskId,
            teamId: init.team.id,
            environmentId: remoteEnvId,
            viewId: init.team.defaultViewId,
            ownerKind: "team",
            ownerMemberId: null,
            actorMemberId: init.owner.id,
            locked: false,
            mcpAccessLevel: "minimal",
          });
          yield* repo.setRunnerTaskEnabled(taskId, true);

          const existingRunnerTask: ScheduledTask = {
            id: taskId,
            title: "Original",
            prompt: "Run",
            enabled: true,
            schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
            projectId: ProjectId.make("proj-1"),
            sendMode: "queue",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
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
          };

          const enabledTransitions: Array<boolean> = [];
          const trackedRepo: TeamRepository.TeamRepository["Service"] = {
            ...repo,
            setRunnerTaskEnabled: (id, enabled) =>
              Effect.sync(() => {
                if (id === taskId) enabledTransitions.push(enabled);
              }).pipe(Effect.andThen(repo.setRunnerTaskEnabled(id, enabled))),
          };

          let seenDisabledDuringUpsert = false;
          const runner = yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly url: string; readonly close: () => Promise<void> }>(
                  (resolve, reject) => {
                    const server = NodeHttp.createServer((req, res) => {
                      const chunks: Array<Buffer> = [];
                      req.on("data", (c: Buffer) => chunks.push(c));
                      req.on("end", () => {
                        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                          readonly command: { readonly _tag: string };
                        };
                        if (parsed.command._tag === "list") {
                          res.writeHead(200, { "content-type": "application/json" });
                          res.end(JSON.stringify({ tasks: [existingRunnerTask] }));
                          return;
                        }
                        if (parsed.command._tag === "upsert") {
                          seenDisabledDuringUpsert = enabledTransitions.at(-1) === false;
                          res.writeHead(400, { "content-type": "application/json" });
                          res.end(JSON.stringify({ message: "Simulated runner upsert failure" }));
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

          const now = yield* DateTime.now;
          const fakePeerLinks = {
            resolve: (environmentId: EnvironmentId) =>
              Effect.succeed({
                url: runner.url,
                token: "peer-token",
                capabilities: { repositoryIdentity: false },
                link: {
                  environmentId,
                  label: "Runner",
                  urls: [runner.url],
                  access: "full-access" as const,
                  linkedAt: now,
                  expiresAt: DateTime.add(now, { hours: 1 }),
                  lastReachedAt: now,
                  lastError: null,
                },
              }),
          } as unknown as PeerLinks["Service"];

          const handlers = makeScheduledTaskMutationHandlers({
            teamService: team,
            scheduledTasks: {
              list: () => Effect.succeed({ tasks: [] }),
            } as unknown as ScheduledTaskService["Service"],
            currentSessionId: owner.sessionId,
            repository: trackedRepo,
            peerLinks: fakePeerLinks,
            localEnvironmentId: Effect.succeed(localEnvId),
            assertTeamProviderAllowedForProject: () => Effect.void,
          });

          const err = yield* Effect.flip(
            handlers[WS_METHODS.scheduledTasksUpsert]({
              id: taskId,
              title: "Edited",
              prompt: "Run updated",
              enabled: true,
              schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
              projectId: ProjectId.make("proj-1"),
              workspaceStrategy: { type: "root" },
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              teamMeta: { environmentId: remoteEnvId },
            }),
          );
          expect(err.message).toContain("Simulated runner upsert failure");
          expect(seenDisabledDuringUpsert).toBe(true);
          expect(enabledTransitions).toEqual([false, true]);
          expect(yield* repo.isRunnerTaskEnabled(taskId)).toBe(true);
        }),
      ).pipe(Effect.provide(makeTestLayer(false))),
  );
});
