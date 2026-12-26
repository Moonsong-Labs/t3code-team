import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProcessSandbox } from "@t3tools/shared/AgentScope";
import type { ThreadToolOverrides, McpServerProjectOverrides } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  ProviderSessionId,
  MessageId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  missingWorkspaceMessage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerSettingsError,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts/settings";
import { TeamId, TeamMemberId, TeamViewId } from "@t3tools/contracts/team";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";

import { applyOrchestrationV2ProjectionEvent } from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "./Adapters/CodexAdapterSupport.ts";
import { normalizeCodexThreadLoadModelSelection } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as TeamGitHubBroker from "../team/TeamGitHubBroker.ts";
import * as TeamProviderManager from "../team/TeamProviderManager.ts";
import * as TeamService from "../team/TeamService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
  readonly resume?: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              if (pause.resume === undefined) return yield* Effect.never;
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterRuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly cwd: string;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: input.cwd,
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly initialProviderItemIdentityVersion?: 2;
      readonly sessionEnvironmentOverride?: Readonly<Record<string, string>>;
    }) => Effect.Effect<void>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly feedbackModes?: Array<string | undefined>;
    readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
    readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  const adapterInstanceId = options.instanceId ?? ProviderInstanceId.make("codex");
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterInstanceId,
    driver: CODEX_DRIVER,
    viewedIdlePolicy: codexViewedIdlePolicy,
    requiresInstallationWhileRunning: true,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          providerInstanceId: adapterInstanceId,
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        const archivedNativeThreadIds = new Set<string | null | undefined>();
        return {
          instanceId: adapterInstanceId,
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "provider_session.updated") session = event.providerSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  archivedNativeThreadIds.delete(
                    threadInput.providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
              ),
              Effect.as(threadInput.providerThread),
            ),
          startTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          resumeTurn: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          compactThread: (input) =>
            Effect.sync(() => options.feedbackModes?.push(input.agentFeedback)).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          ...(options.prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: options.prepareCompaction,
                applyPreparedCompaction: () => Effect.succeed(null),
                discardPreparedCompaction: () => Effect.void,
              }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (archive === true) {
                    archivedNativeThreadIds.add(providerThread.nativeThreadRef?.nativeId);
                  }
                }),
              ),
            ),
          isThreadArchived: (providerThread) =>
            archivedNativeThreadIds.has(providerThread.nativeThreadRef?.nativeId),
          ...options.runtime,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          // Like Codex, forking an archived source unarchives it.
          forkThread: ({ sourceProviderThread, targetThreadId }) =>
            Effect.sync(() => {
              archivedNativeThreadIds.delete(sourceProviderThread.nativeThreadRef?.nativeId);
              return {
                ...sourceProviderThread,
                appThreadId: targetThreadId,
                nativeThreadRef: null,
              };
            }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly instanceId?: ProviderInstanceId;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly initialProviderItemIdentityVersion?: 2;
    readonly sessionEnvironmentOverride?: Readonly<Record<string, string>>;
  }) => Effect.Effect<void>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly feedbackModes?: Array<string | undefined>;
  readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly runtime?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly retired?: Deferred.Deferred<void>;
  readonly superseded?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly serverConfigLayer?: Layer.Layer<ServerConfig.ServerConfig>;
  readonly teamProviderManagerLayer?: Layer.Layer<TeamProviderManager.TeamProviderManager>;
  readonly teamServiceLayer?: Layer.Layer<TeamService.TeamService>;
  readonly teamGitHubBrokerLayer?: Layer.Layer<TeamGitHubBroker.TeamGitHubBroker>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly commandOutputLayer?: Layer.Layer<CommandOutputHub.CommandOutputHub>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      ...(input.instanceId === undefined ? {} : { instanceId: input.instanceId }),
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.feedbackModes === undefined ? {} : { feedbackModes: input.feedbackModes }),
      ...(input.prepareCompaction === undefined
        ? {}
        : { prepareCompaction: input.prepareCompaction }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
      ...(input.runtime && { runtime: input.runtime }),
    }).pipe(
      Effect.map((adapter) =>
        ProviderAdapterRegistry.layerSingle({
          ...adapter,
          ...(input.retired && { retired: Deferred.await(input.retired) }),
          ...(input.superseded && { superseded: Deferred.await(input.superseded) }),
        }),
      ),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const layerCommandOutputHub =
    input.commandOutputLayer ??
    CommandOutputHub.layer.pipe(
      Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
    );
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    AgentPullRequestEnds.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          AgentPullRequestEnds.layer,
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          layerCommandOutputHub,
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          input.projectServiceLayer ?? layerTestProjectService,
          ...(input.serverConfigLayer === undefined ? [] : [input.serverConfigLayer]),
          ...(input.teamProviderManagerLayer === undefined ? [] : [input.teamProviderManagerLayer]),
          ...(input.teamServiceLayer === undefined ? [] : [input.teamServiceLayer]),
          ...(input.teamGitHubBrokerLayer === undefined ? [] : [input.teamGitHubBrokerLayer]),
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
          ...(input.toolCallSweepGate === undefined
            ? []
            : [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const seedBrowserAccessProject = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Browser access project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
  });

// Settings reads fail after the first `readsBeforeFailure`, as when the secret store can't be read.
const unreadableSettings =
  (readsBeforeFailure: number) => (layer: ReturnType<typeof ServerSettings.layerTest>) =>
    Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        let reads = 0;
        return ServerSettings.ServerSettingsService.of({
          ...service,
          getSettings: Effect.suspend(() =>
            reads++ < readsBeforeFailure
              ? service.getSettings
              : Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-secret",
                  }),
                ),
          ),
        });
      }),
    ).pipe(Layer.provide(layer));

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly teamProtected?: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly settingsReadsBeforeFailure?: number;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      if (input.projectExists !== false) {
        yield* seedBrowserAccessProject(projectId);
      }
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      yield* manager
        .open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, teamProtected: input.teamProtected === true },
        })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          serverSettingsLayer: (input.settingsUnreadable === true ||
            input.settingsReadsBeforeFailure !== undefined
            ? unreadableSettings(input.settingsReadsBeforeFailure ?? 0)
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.disabledAgentMcpServers === undefined
                ? {}
                : { disabledAgentMcpServers: input.disabledAgentMcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("otherWorkingThreads reads only the unfinished runs of threads sharing the process", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const [stopped, finished, working] = ["stopped", "finished", "working"].map((name) =>
        ThreadId.make(`thread-shared-process-${name}`),
      ) as [ThreadId, ThreadId, ThreadId];
      for (const threadId of [stopped, finished, working]) {
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      }
      const runId = idAllocator.derive.run({ threadId: working, ordinal: 1 });
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: working }),
            type: "run.created",
            threadId: working,
            runId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(working, runId, now, { status: "running" }),
          },
        ],
      });
      // Reading this finished run fails, and an unreadable thread counts as working.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('obsolete-run', ${finished}, 1, 'codex', 'completed',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      assert.deepEqual(
        yield* manager.otherWorkingThreads({ providerSessionId, threadId: stopped }),
        [working],
      );
    }).pipe(Effect.provide(Layer.merge(layerTest({ state }), layerTestDatabase)));
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("an update waits for a busy shared runtime to close before replacing its tools", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const backgroundWork = yield* Ref.make(false);
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-update");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
      const runtime = yield* manager.open(input);
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* runtime.resumeThread({ providerThread });
      const updated = yield* Deferred.make<number>();
      const update = yield* manager.holdForTurnStart(
        {
          providerSessionId,
          providerThreadId: providerThread.id,
          runOrdinal: 1,
        },
        Effect.gen(function* () {
          const fiber = yield* gate
            .update(
              [modelSelection.instanceId],
              Effect.gen(function* () {
                yield* Deferred.succeed(updated, (yield* Ref.get(state)).closeCount);
              }),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(updated));
          assert.isTrue(yield* manager.isLive(providerSessionId));
          return fiber;
        }),
      );
      yield* Fiber.join(update);
      assert.equal(yield* Deferred.await(updated), 1);
      const replacement = yield* manager.open(input);
      assert.notStrictEqual(replacement, runtime);
      yield* replacement.resumeThread({ providerThread });
      assert.equal((yield* Ref.get(state)).resumeCount, 2);
      assert.equal((yield* Ref.get(state)).openCount, 2);

      // A timer that found background work must still wake for a later update.
      yield* Ref.set(backgroundWork, true);
      yield* TestClock.adjust("1 minute");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      yield* Ref.set(backgroundWork, false);
      yield* gate.update([modelSelection.instanceId], Effect.void);
      assert.equal((yield* Ref.get(state)).closeCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWork: Ref.get(backgroundWork),
          installationGateLayer: Layer.succeed(
            ProviderInstallationGate.ProviderInstallationGate,
            gate,
          ),
        }),
      ),
    );
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect(
  "an update waiting on background work closes a viewed runtime at the next idle check",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(true);
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-update-after-background-work");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
        yield* runtime.resumeThread({
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
        });
        const updated = yield* Deferred.make<void>();
        yield* gate
          .update([modelSelection.instanceId], Deferred.succeed(updated, undefined))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // Work that ends without a provider event leaves the next idle check to notice.
        yield* Ref.set(backgroundWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* Deferred.isDone(updated));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
            installationGateLayer: Layer.succeed(
              ProviderInstallationGate.ProviderInstallationGate,
              gate,
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("ProviderSessionManagerV2 releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retired");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* Deferred.succeed(retired, undefined);

      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded, retired })),
    );
  }),
);

it.effect.each([false, true])(
  "a superseded adapter's session finishes its turn, then the next turn reopens (dev server listening: %s)",
  (listening) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const superseded = yield* Deferred.make<void>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-superseded");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
        const runtime = yield* manager.open(input);
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* runtime.resumeThread({ providerThread });
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
          Effect.gen(function* () {
            yield* Deferred.succeed(superseded, undefined);
            assert.isTrue(yield* manager.isLive(providerSessionId));
          }),
        );
        if (!listening) {
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
        }
        // A listening dev server pins the session, but the next turn still opens on the new catalog.
        assert.notStrictEqual(yield* manager.open(input), runtime);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventStreamsEnded,
            superseded,
            ...(listening && {
              portDiscoveryLayer: PortScanner.layerTestWith({
                hasAgentServerForThreads: () => Effect.succeed(true),
              }),
            }),
          }),
        ),
      );
    }),
);

const NO_MAC = "00:00:00:00:00:00";
it.effect.each<{
  readonly outcome: string;
  readonly address: string | undefined;
  /** Hardware address by IP address of the interfaces that are up after the change. */
  readonly up?: Readonly<Record<string, string>>;
  readonly reopens?: boolean;
  readonly shared?: boolean;
  readonly listening?: boolean;
  readonly unmarked?: boolean;
  readonly wakingUp?: boolean;
  readonly working?: boolean;
  readonly hidden?: boolean;
}>([
  { outcome: "reopens an idle session", address: "192.168.7.5", reopens: true },
  {
    outcome: "reopens an idle session behind a new VPN",
    address: "10.9.0.2",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.9.0.2": NO_MAC },
    reopens: true,
  },
  {
    outcome: "keeps a session whose network is still up",
    address: "10.0.1.3",
    up: { "10.0.1.2": "aa:00:00:00:00:01", "10.0.1.3": "aa:00:00:00:00:02" },
  },
  { outcome: "keeps a session with a dev server", address: "192.168.7.5", listening: true },
  { outcome: "keeps a session not marked for this", address: "192.168.7.5", unmarked: true },
  { outcome: "keeps a session while offline", address: undefined },
  { outcome: "keeps a session in a sandbox", address: "192.168.7.5", hidden: true },
  { outcome: "keeps a session that just woke up", address: "192.168.7.5", wakingUp: true },
  {
    outcome: "keeps a shared thread that still works",
    address: "192.168.7.5",
    shared: true,
    working: true,
  },
  { outcome: "unloads its own thread from a shared one", address: "192.168.7.5", shared: true },
])("after a network change the next turn $outcome", (row) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const address = yield* Ref.make<string | undefined>("10.0.1.2");
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      const start = Effect.fnUntraced(function* (nativeThreadId: string) {
        const threadId = ThreadId.make(`thread-provider-session-manager-${nativeThreadId}`);
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const runtime = yield* open;
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId,
        });
        yield* runtime.resumeThread({ providerThread });
        return { open, runtime, providerThread };
      });
      const idle = yield* start("idle");
      const nextTurns = Effect.gen(function* () {
        if (!row.reopens) assert.strictEqual(yield* idle.open, idle.runtime);
        yield* Ref.set(address, row.address);
        assert.equal((yield* idle.open) !== idle.runtime, row.reopens === true);
      });
      if (row.shared) {
        const busy = yield* start("busy");
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: busy.providerThread.id, runOrdinal: 1 },
          nextTurns,
        );
      } else {
        yield* nextTurns;
      }
      const { unloadedNativeThreadIds } = yield* Ref.get(state);
      assert.deepEqual(unloadedNativeThreadIds, row.shared && !row.working ? ["idle"] : []);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          ...(!row.shared && { capabilities: ExclusiveCapabilities }),
          runtime: {
            ...(!row.unmarked && { releaseOnNetworkChange: Effect.succeed(!row.wakingUp) }),
            ...(row.working && { hasPendingBackgroundWorkForThread: () => Effect.succeed(true) }),
          },
          portDiscoveryLayer: PortScanner.layerTestWith({
            hasAgentServerForThreads: () => Effect.succeed(row.listening === true),
          }),
        }),
      ),
      Effect.provideService(HostProcess.InternetAddress, Ref.get(address)),
      Effect.provideService(HostProcess.NetworkInterfaces, () => {
        if (row.hidden) throw new Error("Unknown system error 97");
        return {
          up: Object.entries(row.up ?? { [row.address ?? ""]: "aa:00:00:00:00:03" }).map(
            ([ip, mac]) => ({
              address: ip,
              mac,
              netmask: "255.255.255.0",
              family: "IPv4" as const,
              internal: false,
              cidr: null,
            }),
          ),
        };
      }),
    );
  }),
);

it.effect(
  "a replaced program reopens a shared session unless another thread is starting on it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const replaced = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const open = Effect.fnUntraced(function* (name: string) {
          const threadId = ThreadId.make(`thread-provider-session-manager-${name}`);
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          return manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        });
        const openFirst = Effect.scoped(yield* open("first"));
        const openSecond = yield* open("second");
        const original = yield* openFirst;
        yield* Ref.set(replaced, true);
        const reopened = yield* openFirst;
        assert.notStrictEqual(reopened, original);
        yield* Ref.set(replaced, false);
        yield* Effect.gen(function* () {
          assert.strictEqual(yield* openSecond, reopened);
          yield* Ref.set(replaced, true);
          assert.strictEqual(yield* openFirst, reopened);
        }).pipe(Effect.scoped);
        // The second thread's start ended without a turn.
        assert.notStrictEqual(yield* openFirst, reopened);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            runtime: { programReplaced: Ref.get(replaced) },
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("a late close cannot revoke the replacement's Team channel", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const scopeCloseReached = yield* Deferred.make<void>();
    const scopeCloseGate = yield* Deferred.make<void>();
    let channelOpen = false;
    const teamServiceLayer = Layer.mock(TeamService.TeamService)({
      isTeamConfigured: () => Effect.succeed(true),
    });
    const teamGitHubBrokerLayer = Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
      getCredentialGeneration: () => Effect.succeed(0),
      getSessionCredentialGeneration: () => Effect.succeed(0),
      prepareSessionEnvironment: () =>
        Effect.sync(() => {
          channelOpen = true;
          return { T3_TEAM_GH_SANITIZE: "1" };
        }),
      revokeSessionChannel: () =>
        Effect.sync(() => {
          channelOpen = false;
        }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("team-reopen");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        actingMemberId: TeamMemberId.make("alice"),
      });
      yield* open;
      const closing = yield* manager.close(providerSessionId).pipe(Effect.forkScoped);
      yield* Deferred.await(scopeCloseReached);
      yield* open.pipe(Effect.ensuring(Deferred.succeed(scopeCloseGate, undefined)));
      yield* Fiber.join(closing);
      assert.isTrue(channelOpen);
      yield* manager.close(providerSessionId);
      assert.isFalse(channelOpen);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          teamServiceLayer,
          teamGitHubBrokerLayer,
          hangSessionScopeClose: true,
          scopeCloseReached,
          scopeCloseGate,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 keeps a shared session a sibling is busy on when releasing",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const stopping = ThreadId.make("thread-provider-session-manager-release-stopping");
        const sibling = ThreadId.make("thread-provider-session-manager-release-sibling");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: stopping, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: stopping,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const runId = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadOf(sibling),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: sibling, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleasedRuntime = Effect.gen(function* () {
          const lateRunId = idAllocator.derive.run({ threadId: stopping, ordinal: 1 });
          return yield* Effect.flip(
            runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(stopping)).thread,
              threadId: stopping,
              runId: lateRunId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId: lateRunId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId: lateRunId }),
              providerThread: providerThreadOf(stopping),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId: stopping, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            }),
          );
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");
        assert.isTrue(yield* release(sibling));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
    }),
);

it.effect.each([
  { startMs: 500, expiresDuringAttach: false },
  { startMs: 900, expiresDuringAttach: true },
])(
  "ProviderSessionManagerV2 keeps a shared session live while a second thread attaches at $startMs ms",
  ({ startMs }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const first = ThreadId.make("thread-provider-session-manager-attach-idle-a");
        const second = ThreadId.make("thread-provider-session-manager-attach-idle-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: first, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: second, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: first,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust(startMs);
        yield* Ref.set(armed, true);
        const opening = yield* manager
          .open({ threadId: second, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        yield* TestClock.adjust(200);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* Deferred.succeed(resume, undefined);
        assert.strictEqual(yield* Fiber.join(opening), runtime);
        assert.isTrue(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1_000, pauseAttachWrite: { armed, paused, resume } }),
        ),
      );
    }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "native resume and a viewer", supportsNativeResume: true, viewed: true, minutes: 8 },
  {
    resume: "native resume, its own process and a viewer",
    supportsNativeResume: true,
    shared: false,
    viewed: true,
    minutes: 8,
  },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({
    supportsNativeResume,
    canResumeAfterRestart,
    runtimeIdleTimeoutMs,
    shared = true,
    viewed,
    minutes,
  }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const capabilities = {
        ...CodexCapabilities,
        sessions: {
          ...CodexCapabilities.sessions,
          supportsMultipleProviderThreadsPerSession: shared,
        },
        turns: { ...CodexCapabilities.turns, supportsNativeResume },
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-default-idle-timeout");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        if (viewed) {
          yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
          const thread = { idAllocator, threadId, providerSessionId, now: yield* DateTime.now };
          const previous = makeProviderThread({ ...thread, nativeThreadId: "before-clear" });
          yield* runtime.resumeThread({ providerThread: previous });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: previous.id, runOrdinal: 1 },
            Effect.void,
          );
          yield* runtime.resumeThread({ providerThread: makeProviderThread(thread) });
        }
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        // A settlement sweep must not renew the session's idle timer.
        assert.isTrue(
          Option.isSome(yield* manager.get(providerSessionId, { touchActivity: false })),
        );
        if (viewed) {
          assert.deepEqual(
            (yield* Ref.get(state)).unloadedNativeThreadIds,
            shared ? ["before-clear"] : [],
          );
        }
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities,
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "stalled"] as const)(
  "ProviderSessionManagerV2 defers idle release for a background compaction up to the pin limit (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-background-compaction");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const preparing = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection,
        }).pipe(Effect.scoped, Effect.forkChild);

        yield* Deferred.await(started);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        if (outcome === "completed") {
          yield* Deferred.succeed(finish, undefined);
          const prepared = yield* Fiber.join(preparing);
          // A ready copy is lost with its session, so the pin holds until the copy is discarded.
          yield* TestClock.adjust("2 minutes");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* runtime.discardPreparedCompaction!(prepared!);
        }
        yield* TestClock.adjust(outcome === "stalled" ? "4 minutes" : "2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            maxIdlePinMs: 4 * 60_000,
            prepareCompaction: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({
                  nativeThreadId: "copy",
                  sourceNativeThreadId: "native-thread",
                  cutPoint: "cut",
                }),
              ),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const baselineDone = yield* Deferred.make<void>();
        const baselineStarted = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!();
      const activeSubscription = yield* runtime.subscribeEvents!();
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!();
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* Deferred.make<void>(),
      };
      const subscriberCount = 4;
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-release-sweep");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const consumers = yield* Effect.forEach(Array.from({ length: subscriberCount }), () =>
          runtime.subscribeEvents!().pipe(
            Effect.flatMap((subscription) =>
              subscription.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped),
            ),
          ),
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterQueue);
        yield* Queue.offer(adapterQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        });
        yield* Queue.end(adapterQueue!);
        yield* Effect.forEach(consumers, Fiber.join, { discard: true });
        // Every subscriber has closed, so each post-drain sweep has been started.
        yield* Effect.yieldNow;

        // One sweep for the release records and one post-drain sweep for the single thread.
        const sweepsStarted = yield* Queue.size(sweeps.arrivals);
        yield* Deferred.succeed(sweeps.gate, undefined);
        assert.isAtMost(sweepsStarted, 2);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
      );
    }),
);

it.effect("a pull request watch started by the current run counts as a pending wake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-watch-wake");
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const threadCreated = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });

      yield* eventSink.write({
        events: [
          threadCreated,
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "run.created",
            threadId,
            runId,
            nodeId: idAllocator.derive.rootNode({ runId }),
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: makeRun(threadId, runId, now, { status: "running" }),
          },
        ],
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const captured = (yield* Ref.get(mcpConfigs))[0];
      assert.isDefined(captured);

      const later = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      const watch: ThreadPullRequestWatch = {
        startedAt: later,
        headSha: "abc123",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        remarksThrough: later,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const hasPendingWakeWith = Effect.fnUntraced(function* (
        fields: Pick<ThreadPullRequestLink, "watch" | "endedWatch">,
      ) {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.pull-request-synced",
              threadId,
              occurredAt: now,
              payload: {
                ...threadCreated.payload,
                pullRequests: [
                  {
                    host: "github.com",
                    repository: "pingdotgg/t3code",
                    number: 1,
                    url: "https://github.com/pingdotgg/t3code/pull/1",
                    source: "agent",
                    linkedAt: later,
                    snapshot: null,
                    stack: null,
                    ...fields,
                  },
                ],
              },
            },
          ],
        });
        return yield* captured!.hasPendingWake!;
      });

      assert.isFalse(yield* hasPendingWakeWith({}));
      assert.isFalse(yield* hasPendingWakeWith({ endedWatch: watch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch }));
      // These can all stop waiting without news, which would leave a paused goal stuck.
      const { checksPending: _unread, ...unreadWatch } = watch;
      for (const silent of [
        { ...watch, checksPending: false },
        unreadWatch,
        { ...watch, checksAwaitedSince: later },
        { ...watch, passed: true, passedChecks: ["test"] },
      ]) {
        assert.isFalse(yield* hasPendingWakeWith({ watch: silent }));
      }
      const untilMerged = { watch: { ...unreadWatch, until: "merged" as const } };
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));

      // The agent merged it itself: the read under way ends the watch without a wake.
      const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      const merged = (number: number) =>
        new Map([["merge", { named: new Set([number]), succeeded: true }]]);
      byThread.set(threadId, merged(1));
      assert.isFalse(yield* hasPendingWakeWith(untilMerged));
      byThread.set(threadId, merged(2));
      assert.isTrue(yield* hasPendingWakeWith(untilMerged));
      byThread.delete(threadId);

      const earlier = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
      const olderWatch = { ...watch, startedAt: earlier };
      assert.isFalse(yield* hasPendingWakeWith({ watch: olderWatch }));
      assert.isTrue(yield* hasPendingWakeWith({ watch: { ...olderWatch, requestedAt: later } }));

      // A goal woken by its own watch waits for it again in the next run.
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            driver: CODEX_DRIVER,
            occurredAt: now,
            payload: {
              ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              goal: { objective: "Land the PR", status: "active", startedAt: earlier },
            },
          },
        ],
      });
      assert.isTrue(yield* hasPendingWakeWith({ watch: olderWatch }));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const nodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRun(threadId, runId, now, { status: "completed" }),
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "subagent.updated",
              threadId,
              nodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId,
                parentNodeId: nodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        assert.isTrue(yield* captured!.hasPendingWake!);

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "issues"]),
        );

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listening = yield* Ref.make(true);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread-second",
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* secondRuntime.startTurn({
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: secondProviderThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!();
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: secondProviderThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        // The viewer returns while a dev server is still keeping both idle timers alive.
        yield* TestClock.adjust("3 minutes");
        yield* (yield* ThreadViewers.ThreadViewers).view(secondThreadId);
        yield* Ref.set(listening, false);
        yield* TestClock.adjust("3 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, resumeCount);
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe();
        const secondSubscription = yield* subscribe();
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        const reloadCases = [
          {
            name: "other model options",
            providerThread: secondProviderThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
          },
          {
            name: "runtime policy",
            providerThread: secondProviderThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
          },
        ] satisfies ReadonlyArray<{
          name: string;
          providerThread: OrchestrationV2ProviderThread;
          selection: ModelSelection;
          policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
        }>;
        for (const { name, providerThread, selection, policy } of reloadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            providerThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + 1, `${name} did not reload`);
        }

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            ...(normalizeThreadLoadModelSelection === undefined
              ? {}
              : { normalizeThreadLoadModelSelection }),
            portDiscoveryLayer: PortScanner.layerTestWith({
              hasAgentServerForThreads: () => Ref.get(listening),
            }),
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect.each([
  { kind: "exclusive", capabilities: ExclusiveCapabilities, reopen: true },
  { kind: "shared", capabilities: CodexCapabilities, reopen: false },
])("handles a workspace change for $kind sessions", ({ capabilities, reopen }) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped();
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadId = ThreadId.make("thread-relocated-workspace");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
      const original = yield* manager.open(input);
      const moved = { ...input, runtimePolicy: { ...runtimePolicy, cwd } };
      const error = yield* manager
        .open({ ...moved, expectedDriver: ProviderDriverKind.make("antigravity") })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderSessionOpenError");
      assert.strictEqual(yield* manager.open(input), original);
      if (reopen) {
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now: yield* DateTime.now,
        });
        const busy = yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
          manager.open(moved).pipe(Effect.flip),
        );
        assert.instanceOf(busy, ProviderSessionManager.ProviderSessionOpenError);
        assert.include(String(busy.cause), "busy in the previous working directory");
        assert.strictEqual(yield* manager.open(input), original);
      }
      const replacement = yield* manager.open(moved);
      assert.equal(replacement !== original, reopen);
      assert.equal(replacement.providerSession.cwd, reopen ? cwd : runtimePolicy.cwd);
      assert.strictEqual(yield* manager.open(moved), replacement);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, capabilities })));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal(error.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("protected MCP commands cannot read the host's environment", () =>
  Effect.gen(function* () {
    for (const teamProtected of [true, false]) {
      const session = yield* runBrowserAccessScenario({
        teamProtected,
        enableAgentBrowserAccess: false,
        projectOverride: false,
        mcpServers: {
          files: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "files",
              args: ["${HOST_TOKEN:-fallback}"],
              env: [],
            },
          },
        },
      }).pipe(Effect.provideService(HostProcess.Environment, { HOST_TOKEN: "private" }));
      const transport = session?.tools?.servers[0]?.transport;
      assert.deepEqual(transport?.type === "stdio" && transport.args, [
        teamProtected ? "fallback" : "private",
      ]);
    }
  }),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

// regression: #49432 the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "ProviderSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const portDiscoveryLayer = PortScanner.layerTestWith({
        hasAgentServerForThreads: (threadIds) =>
          Ref.get(listeningThreads).pipe(
            Effect.map((active) => [...threadIds].some((id) => active.has(id))),
            Effect.tap((found) => Queue.offer(probes, found)),
          ),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-dev-server-pin",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-dev-server-pin",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );

        // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
        for (let minute = 0; minute < 5; minute += 1) {
          assert.equal(yield* nextIdleCheck, "probed");
        }
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the dev server stops, the next idle check releases the session.
        yield* Ref.set(listeningThreads, new Set());
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Explicit detach (settle/archive) still releases immediately even while a server listens.
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded,
            portDiscoveryLayer,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 recycles warm sessions and rotates MCP tokens when actingMemberId changes between turns",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const aliceId = TeamMemberId.make("member-alice");
      const bobId = TeamMemberId.make("member-bob");
      const threadId = ThreadId.make("thread-author-switch");

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });

        // Turn 1: Alice opens the session -> spawns process 1 with MCP token bound to Alice.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        const afterAlice1 = yield* Ref.get(state);
        assert.strictEqual(afterAlice1.openCount, 1);
        assert.strictEqual(afterAlice1.closeCount, 0);
        const configs1 = yield* Ref.get(mcpConfigs);
        const aliceToken = configs1[0]?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(aliceToken);
        const aliceResolved = yield* mcpRegistry.resolve(aliceToken!);
        assert.strictEqual(aliceResolved?.thread.actingMemberId, aliceId);

        // Turn 2: Alice again -> reuses warm session and keeps the same token.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        const afterAlice2 = yield* Ref.get(state);
        assert.strictEqual(afterAlice2.openCount, 1);
        assert.strictEqual(afterAlice2.closeCount, 0);

        // Turn 3: Bob takes a turn on the same thread -> recycles warm session, revokes Alice's token,
        // and injects a fresh MCP token bound to Bob.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        const afterBob = yield* Ref.get(state);
        assert.strictEqual(afterBob.closeCount, 1);
        assert.strictEqual(afterBob.openCount, 2);
        const configs2 = yield* Ref.get(mcpConfigs);
        const bobToken = configs2[1]?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(bobToken);
        assert.notStrictEqual(bobToken, aliceToken);
        // Alice's previous token must be revoked; Bob's new token resolves to Bob.
        assert.isUndefined(yield* mcpRegistry.resolve(aliceToken!));
        const bobResolved = yield* mcpRegistry.resolve(bobToken!);
        assert.strictEqual(bobResolved?.thread.actingMemberId, bobId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            mcpConfigs,
            capabilities: ExclusiveCapabilities,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 isolates multi-thread provider sessions by actingMemberId when sibling threads remain attached and busy",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const aliceId = TeamMemberId.make("member-alice-multi");
      const bobId = TeamMemberId.make("member-bob-multi");
      const thread1 = ThreadId.make("thread-multi-1");
      const thread2 = ThreadId.make("thread-multi-2");
      const turnHold = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread1, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread2, now }),
          ],
        });

        // Alice attaches T1 and T2 to the shared multi-thread provider session and starts a busy turn on T2.
        const aliceRuntime1 = yield* manager.open({
          threadId: thread1,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        const aliceRuntime2 = yield* manager.open({
          threadId: thread2,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        assert.strictEqual(aliceRuntime2, aliceRuntime1);
        assert.strictEqual((yield* Ref.get(state)).openCount, 1);
        const configsBefore = yield* Ref.get(mcpConfigs);
        const aliceT1Token = configsBefore[0]?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(aliceT1Token);
        assert.strictEqual(
          (yield* mcpRegistry.resolve(aliceT1Token!))?.thread.actingMemberId,
          aliceId,
        );

        const busyRunId = idAllocator.derive.run({ threadId: thread2, ordinal: 1 });
        const busyTurnFiber = yield* Effect.forkChild(
          aliceRuntime2.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(thread2)).thread,
            threadId: thread2,
            runId: busyRunId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId: busyRunId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId: busyRunId }),
            providerThread: makeProviderThread({
              idAllocator,
              threadId: thread2,
              providerSessionId,
              now,
            }),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-alice-busy-t2"),
              text: "Keep T2 busy",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          }),
        );
        yield* Effect.yieldNow;

        // Bob switches onto T1 while Alice's T2 is still attached and busy -> MUST spawn a separate
        // process for Bob, revoke T1's Alice MCP token, and leave Alice's T2 process untouched!
        const bobRuntime = yield* manager.open({
          threadId: thread1,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        const afterSwitch = yield* Ref.get(state);
        assert.strictEqual(afterSwitch.openCount, 2);
        assert.strictEqual(afterSwitch.closeCount, 0);
        assert.notStrictEqual(bobRuntime, aliceRuntime1);
        assert.isUndefined(yield* mcpRegistry.resolve(aliceT1Token!));
        const configsAfter = yield* Ref.get(mcpConfigs);
        const bobToken = configsAfter.at(-1)?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(bobToken);
        assert.strictEqual((yield* mcpRegistry.resolve(bobToken!))?.thread.actingMemberId, bobId);

        // Post-switch turn controls (get, otherWorkingThreads, releaseUnlessBusy) must target Bob's
        // isolated session without touching Alice's busy sibling session.
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(bobRuntime.providerSessionId)),
          bobRuntime,
        );
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(providerSessionId, { threadId: thread1 })),
          bobRuntime,
        );
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(providerSessionId, { threadId: thread2 })),
          aliceRuntime1,
        );
        assert.deepStrictEqual(
          yield* manager.otherWorkingThreads({ providerSessionId, threadId: thread1 }),
          [],
        );
        const releasedBob = yield* manager.releaseUnlessBusy({
          providerSessionId,
          threadId: thread1,
          ownProviderThreadIds: [],
          throughRunOrdinal: 1,
          reason: "manual_shutdown",
        });
        assert.isTrue(releasedBob);
        assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
        assert.isTrue(Option.isNone(yield* manager.get(bobRuntime.providerSessionId)));
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(providerSessionId, { threadId: thread2 })),
          aliceRuntime1,
        );

        yield* Deferred.succeed(turnHold, undefined);
        yield* Fiber.join(busyTurnFiber);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            mcpConfigs,
            capabilities: CodexCapabilities,
            startTurn: Deferred.await(turnHold),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 canonicalizes member-scoped providerSessionId across successive author switches without nesting or cross-member reuse",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const aliceId = TeamMemberId.make("member-alice-canon");
      const bobId = TeamMemberId.make("member-bob-canon");
      const charlieId = TeamMemberId.make("member-charlie-canon");
      const thread1 = ThreadId.make("thread-canon-1");
      const thread2 = ThreadId.make("thread-canon-2");
      const thread3 = ThreadId.make("thread-canon-3");
      const thread4 = ThreadId.make("thread-canon-4");
      const turnHold = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread1, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread2, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread3, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: thread4, now }),
          ],
        });

        // 1. Alice holds T1 and busy T2 on the canonical base session.
        const aliceRuntime = yield* manager.open({
          threadId: thread1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        yield* manager.open({
          threadId: thread2,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        const aliceBusyRunId = idAllocator.derive.run({ threadId: thread2, ordinal: 1 });
        const aliceBusyFiber = yield* Effect.forkChild(
          aliceRuntime.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(thread2)).thread,
            threadId: thread2,
            runId: aliceBusyRunId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId: aliceBusyRunId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId: aliceBusyRunId }),
            providerThread: makeProviderThread({
              idAllocator,
              threadId: thread2,
              providerSessionId: baseSessionId,
              now,
            }),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-canon-alice-t2"),
              text: "Keep Alice busy on T2",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          }),
        );
        yield* Effect.yieldNow;

        // 2. Bob switches onto T1 -> spawns base::member:bob (persisted onto T1's provider thread).
        const bobRuntime1 = yield* manager.open({
          threadId: thread1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.strictEqual(
          String(bobRuntime1.providerSessionId),
          `${baseSessionId}::member:${bobId}`,
        );

        // 3. Charlie switches onto T1 passing the persisted member-scoped ID (base::member:bob).
        // Must recycle Bob's idle session and spawn base::member:charlie (NOT under base::member:bob
        // and NOT nested as base::member:bob::member:charlie).
        const charlieRuntime = yield* manager.open({
          threadId: thread1,
          providerSessionId: bobRuntime1.providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: charlieId,
        });
        assert.strictEqual(
          String(charlieRuntime.providerSessionId),
          `${baseSessionId}::member:${charlieId}`,
        );
        assert.notStrictEqual(charlieRuntime, bobRuntime1);
        assert.notStrictEqual(charlieRuntime, aliceRuntime);
        assert.strictEqual((yield* Ref.get(state)).closeCount, 1);

        // 4. Bob opens T3 passing the base session ID -> must spawn a brand-new base::member:bob
        // and NEVER attach to Charlie's live process.
        const bobRuntime3 = yield* manager.open({
          threadId: thread3,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.strictEqual(
          String(bobRuntime3.providerSessionId),
          `${baseSessionId}::member:${bobId}`,
        );
        assert.notStrictEqual(bobRuntime3, charlieRuntime);
        assert.notStrictEqual(bobRuntime3, aliceRuntime);
        const bobToken3 = (yield* Ref.get(mcpConfigs))
          .at(-1)
          ?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(bobToken3);
        assert.strictEqual((yield* mcpRegistry.resolve(bobToken3!))?.thread.actingMemberId, bobId);

        // 5. Bob attaches T4 to his live base::member:bob while T3 is busy, then Charlie switches
        // onto T4 passing bobRuntime3.providerSessionId -> reuses Charlie's base::member:charlie
        // without nesting or disturbing Alice's T2 or Bob's T3.
        const bobRuntime4 = yield* manager.open({
          threadId: thread4,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.strictEqual(bobRuntime4, bobRuntime3);
        const bobBusyRunId = idAllocator.derive.run({ threadId: thread3, ordinal: 1 });
        const bobBusyFiber = yield* Effect.forkChild(
          bobRuntime3.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(thread3)).thread,
            threadId: thread3,
            runId: bobBusyRunId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId: bobBusyRunId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId: bobBusyRunId }),
            providerThread: makeProviderThread({
              idAllocator,
              threadId: thread3,
              providerSessionId: bobRuntime3.providerSessionId,
              now,
            }),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-canon-bob-t3"),
              text: "Keep Bob busy on T3",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          }),
        );
        yield* Effect.yieldNow;

        const charlieRuntime4 = yield* manager.open({
          threadId: thread4,
          providerSessionId: bobRuntime3.providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: charlieId,
        });
        assert.strictEqual(charlieRuntime4, charlieRuntime);
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(baseSessionId, { threadId: thread4 })),
          charlieRuntime,
        );
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(baseSessionId, { threadId: thread3 })),
          bobRuntime3,
        );
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(baseSessionId, { threadId: thread2 })),
          aliceRuntime,
        );

        yield* Deferred.succeed(turnHold, undefined);
        yield* Fiber.join(aliceBusyFiber);
        yield* Fiber.join(bobBusyFiber);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            mcpConfigs,
            capabilities: CodexCapabilities,
            startTurn: Deferred.await(turnHold),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 refuses attaching a different member to an empty warm multi-thread session after detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const aliceId = TeamMemberId.make("member-alice-detach");
      const bobId = TeamMemberId.make("member-bob-detach");
      const thread1 = ThreadId.make("thread-detach-1");

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: thread1, now })],
        });

        const aliceRuntime = yield* manager.open({
          threadId: thread1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        // Multi-thread session stays warm after detach until idle release.
        yield* manager.detach({ providerSessionId: baseSessionId, threadId: thread1 });
        assert.isTrue(yield* manager.isLive(baseSessionId));

        // Bob opens T1 while Alice's empty warm process is still live -> must isolate to Bob.
        const bobRuntime = yield* manager.open({
          threadId: thread1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.notStrictEqual(bobRuntime, aliceRuntime);
        assert.strictEqual(
          String(bobRuntime.providerSessionId),
          `${baseSessionId}::member:${bobId}`,
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 refuses opening local agent sessions in --team-hub-only mode",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const hubConfigLayer = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;
          return { ...cfg, teamHubOnly: true };
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-psm-hub-only-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.orDie,
      );

      const exit = yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-hub-refused");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        return yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
      }).pipe(Effect.provide(layerTest({ state, serverConfigLayer: hubConfigLayer })), Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual((yield* Ref.get(state)).openCount, 0);
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause) as { readonly cause?: unknown };
        assert.include(String(error.cause ?? error), "--team-hub-only");
      }
    }),
);

it.effect(
  "ProviderSessionManagerV2 injects per-session proxy overrides on open, isolates member-targeted release, refreshes proxy tokens on author-switch recycle",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const teamInstanceId = ProviderInstanceId.make("team:team-psm-1:company-codex");
      const teamModelSelection = {
        instanceId: teamInstanceId,
        model: "gpt-5.4",
      } satisfies ModelSelection;
      const aliceId = TeamMemberId.make("member-alice-proxy");
      const bobId = TeamMemberId.make("member-bob-proxy");
      const threadAlice = ThreadId.make("thread-team-proxy-alice");
      const threadBob = ThreadId.make("thread-team-proxy-bob");
      const observedOpens: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly override: Readonly<Record<string, string>> | undefined;
      }> = [];
      const revokedSessions: Array<ProviderSessionId> = [];
      let tokenSeq = 0;

      const teamProviderManagerLayer = Layer.mock(TeamProviderManager.TeamProviderManager)({
        issueInternalProxySessionToken: (input) =>
          Effect.sync(() => {
            tokenSeq += 1;
            const token = `t3teamint_session_${tokenSeq}_${input.memberId ?? "auto"}`;
            return {
              T3_TEAM_PROXY_TOKEN: token,
              OPENAI_API_KEY: token,
              ANTHROPIC_API_KEY: token,
              GEMINI_API_KEY: token,
              GOOGLE_API_KEY: token,
            };
          }),
        revokeInternalProxySessionToken: (providerSessionId) =>
          Effect.sync(() => {
            revokedSessions.push(providerSessionId);
          }),
      });

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: teamInstanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadAlice, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadBob, now }),
          ],
        });

        // Open concurrent Alice & Bob sessions on the same base session ID.
        const aliceRuntime = yield* manager.open({
          threadId: threadAlice,
          providerSessionId: baseSessionId,
          modelSelection: teamModelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        const bobRuntime = yield* manager.open({
          threadId: threadBob,
          providerSessionId: baseSessionId,
          modelSelection: teamModelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });

        assert.strictEqual(observedOpens.length, 2);
        assert.include(observedOpens[0]?.override?.OPENAI_API_KEY ?? "", "t3teamint_session_1_");
        assert.include(observedOpens[1]?.override?.OPENAI_API_KEY ?? "", "t3teamint_session_2_");
        assert.notStrictEqual(
          observedOpens[0]?.override?.OPENAI_API_KEY,
          observedOpens[1]?.override?.OPENAI_API_KEY,
        );

        // Member-targeted release MUST release ONLY Bob's warm session while leaving Alice's live
        // and preserving team ephemeral token files!
        yield* manager.release({
          providerSessionId: baseSessionId,
          threadId: threadBob,
          actingMemberId: bobId,
          reason: "manual_shutdown",
          preserveTeamEphemeralTokens: true,
        });
        assert.isTrue(yield* manager.isLive(aliceRuntime.providerSessionId));
        assert.strictEqual(
          yield* manager.resolveActiveSessionId({
            providerSessionId: baseSessionId,
            threadId: threadAlice,
            actingMemberId: aliceId,
          }),
          aliceRuntime.providerSessionId,
        );
        assert.isNull(
          yield* manager.resolveActiveSessionId({
            providerSessionId: baseSessionId,
            threadId: threadBob,
            actingMemberId: bobId,
          }),
        );
        assert.deepStrictEqual(revokedSessions, [bobRuntime.providerSessionId]);
        yield* manager.open({
          threadId: threadAlice,
          providerSessionId: baseSessionId,
          modelSelection: teamModelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.strictEqual(observedOpens.length, 3);
        assert.include(observedOpens[2]?.override?.OPENAI_API_KEY ?? "", "t3teamint_session_3_");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            instanceId: teamInstanceId,
            capabilities: CodexCapabilities,
            teamProviderManagerLayer,
            beforeOpen: (openInput) =>
              Effect.sync(() => {
                observedOpens.push({
                  providerSessionId: openInput.providerSessionId,
                  override: openInput.sessionEnvironmentOverride,
                });
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 enforces --team-bwrap-sandbox fail-closed checks and per-thread session isolation",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const bwrapConfigLayer = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;
          return { ...cfg, teamBwrapSandbox: true };
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-psm-bwrap-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.orDie,
      );

      // 1. Fails closed when teamBwrapSandbox=true without an active ProcessSandbox service.
      const missingSandboxExit = yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        return yield* manager.open({
          threadId: ThreadId.make("thread-bwrap-missing"),
          providerSessionId: idAllocator.derive.providerSession({
            providerInstanceId: modelSelection.instanceId,
          }),
          modelSelection,
          runtimePolicy,
        });
      }).pipe(
        Effect.provide(layerTest({ state, serverConfigLayer: bwrapConfigLayer })),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(missingSandboxExit));
      assert.strictEqual((yield* Ref.get(state)).openCount, 0);

      // 2. With an active ProcessSandbox: rejects cwd=null and isolates multi-thread sessions per thread.
      const activeSandbox = {
        enabled: true,
        wrap: ({
          command,
          args,
        }: {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        }) => Effect.succeed({ command, args }),
      };
      const openedSessionIds: Array<string> = [];
      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        const nullCwdExit = yield* manager
          .open({
            threadId: ThreadId.make("thread-bwrap-null-cwd"),
            providerSessionId: baseSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd: null },
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(nullCwdExit));

        const first = yield* manager.open({
          threadId: ThreadId.make("thread-bwrap-1"),
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        const second = yield* manager.open({
          threadId: ThreadId.make("thread-bwrap-2"),
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.notStrictEqual(first.providerSessionId, second.providerSessionId);
        assert.strictEqual(openedSessionIds.length, 2);

        // Changing a thread's cwd under bwrap recycles the warm session instead of reusing the old mount namespace.
        yield* manager.open({
          threadId: ThreadId.make("thread-bwrap-1"),
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: "/tmp" },
        });
        assert.strictEqual(openedSessionIds.length, 3);
        // Re-opening with the same cwd reuses the warm sandboxed session.
        yield* manager.open({
          threadId: ThreadId.make("thread-bwrap-1"),
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: "/tmp" },
        });
        assert.strictEqual(openedSessionIds.length, 3);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            serverConfigLayer: bwrapConfigLayer,
            beforeOpen: (openInput) =>
              Effect.sync(() => {
                openedSessionIds.push(openInput.providerSessionId);
              }),
          }),
        ),
        Effect.provideService(ProcessSandbox, activeSandbox),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 recycles warm sessions on member -> team_automation switch and remote GitHub identity rotation",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const aliceId = TeamMemberId.make("member-alice-gh-recycle");
      const threadId = ThreadId.make("thread-gh-recycle-1");
      const preparedCalls: Array<{
        readonly authorKind: string;
        readonly authorMemberId: TeamMemberId | null;
        readonly login: string | null;
      }> = [];
      let memberGen = 1;
      const genBySession = new Map<ProviderSessionId, number>();

      const teamServiceLayer = Layer.mock(TeamService.TeamService)({
        isTeamConfigured: () => Effect.succeed(true),
      });
      const teamGitHubBrokerLayer = Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
        getCredentialGeneration: (input) =>
          Effect.succeed(input.authorKind === "member" ? memberGen : 0),
        getSessionCredentialGeneration: (providerSessionId) =>
          Effect.succeed(genBySession.get(providerSessionId) ?? null),
        prepareSessionEnvironment: (input) =>
          Effect.sync(() => {
            preparedCalls.push({
              authorKind: input.authorKind,
              authorMemberId: input.authorMemberId,
              login: input.identityOverride?.githubLogin ?? null,
            });
            genBySession.set(
              input.providerSessionId,
              input.authorKind === "member" ? memberGen : 0,
            );
            return {
              T3_TEAM_GH_SANITIZE: "1",
              T3_TEAM_GH_BROKER_TOKEN: `tok_${preparedCalls.length}`,
            };
          }),
        attachThreadToSessionChannel: () => Effect.void,
        detachThreadFromSessionChannel: () => Effect.void,
        revokeSessionChannel: (providerSessionId) =>
          Effect.sync(() => {
            genBySession.delete(providerSessionId);
          }),
      });

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });

        // Turn 1: Alice (human member)
        yield* manager.open({
          threadId,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        assert.strictEqual(preparedCalls.length, 1);
        assert.strictEqual(preparedCalls[0]?.authorKind, "member");

        // Turn 2: Scheduled automation turn (actingMemberId omitted) MUST recycle warm session!
        yield* manager.open({
          threadId,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.strictEqual(preparedCalls.length, 2);
        assert.strictEqual(preparedCalls[1]?.authorKind, "team_automation");
        assert.isNull(preparedCalls[1]?.authorMemberId);

        // Turn 3: Remote runner GitHub identity change MUST also recycle warm session!
        yield* manager.open({
          threadId,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          teamGitHubRemoteContext: {
            identityOverride: {
              githubLogin: "alice-remote-v1",
              githubName: "Alice",
              githubEmail: "alice@acme.dev",
            },
            identityKey: "alice-remote-v1:t1",
          },
        });
        assert.strictEqual(preparedCalls.length, 3);
        assert.strictEqual(preparedCalls[2]?.login, "alice-remote-v1");

        yield* manager.open({
          threadId,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          teamGitHubRemoteContext: {
            identityOverride: {
              githubLogin: "alice-remote-v2",
              githubName: "Alice",
              githubEmail: "alice@acme.dev",
            },
            identityKey: "alice-remote-v2:t2",
          },
        });
        assert.strictEqual(preparedCalls.length, 4);
        assert.strictEqual(preparedCalls[3]?.login, "alice-remote-v2");
        // Turn 5: Personal non-team thread (teamGitHubRemoteContext: undefined) MUST NOT attach
        // to the warm team-brokered session; it recycles/opens without team remote context!
        yield* manager.open({
          threadId,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.strictEqual(preparedCalls.length, 5);
        assert.isNull(preparedCalls[4]?.login);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            teamServiceLayer,
            teamGitHubBrokerLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "switching a lone thread to private delivery preserves background commands until idle",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("private-background");
        const now = yield* DateTime.now;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const input = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: TeamMemberId.make("alice"),
        };
        const original = yield* manager.open(input);
        const isolated = yield* manager.open({ ...input, isolateThread: true });
        assert.notStrictEqual(original, isolated);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        yield* Ref.set(backgroundWork, false);
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            idleTimeoutMs: 60_000,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 isolates team_automation from a busy human member's multi-thread session and fails closed when GitHub broker startup fails",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const aliceId = TeamMemberId.make("member-alice-busy");
      const threadAlice = ThreadId.make("thread-busy-alice");
      const threadAuto = ThreadId.make("thread-busy-auto");
      const sibling = ThreadId.make("thread-busy-sibling");
      const detached: ThreadId[] = [];
      const preparedPrincipals: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly authorKind: string;
        readonly authorMemberId: TeamMemberId | null;
      }> = [];
      let failBrokerPrepare = false;

      const teamServiceLayer = Layer.mock(TeamService.TeamService)({
        isTeamConfigured: () => Effect.succeed(true),
      });
      const teamGitHubBrokerLayer = Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
        // Equal credential generation (0) for both Alice and automation!
        getCredentialGeneration: () => Effect.succeed(0),
        getSessionCredentialGeneration: () => Effect.succeed(0),
        prepareSessionEnvironment: (input) =>
          failBrokerPrepare
            ? Effect.fail(
                new TeamGitHubBroker.TeamGitHubBrokerStartError({
                  cause: new Error("Simulated broker listener startup failure"),
                }),
              )
            : Effect.sync(() => {
                preparedPrincipals.push({
                  providerSessionId: input.providerSessionId,
                  authorKind: input.authorKind,
                  authorMemberId: input.authorMemberId,
                });
                return {
                  T3_TEAM_GH_SANITIZE: "1",
                  T3_TEAM_GH_BROKER_TOKEN: `tok_${preparedPrincipals.length}`,
                };
              }),
        attachThreadToSessionChannel: () => Effect.void,
        detachThreadFromSessionChannel: ({ threadId }) =>
          Effect.sync(() => {
            detached.push(threadId);
          }),
        revokeSessionChannel: () => Effect.void,
      });

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadAlice, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadAuto, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });

        // Alice opens a multi-thread (Codex) session on baseSessionId
        const aliceRuntime = yield* manager.open({
          threadId: threadAlice,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });

        // team_automation opens on threadAuto while Alice's session is live on baseSessionId
        // with EQUAL credential generation (0) -> MUST get its own ::automation session, NEVER join Alice's!
        const autoRuntime = yield* manager.open({
          threadId: threadAuto,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.notStrictEqual(autoRuntime.providerSessionId, aliceRuntime.providerSessionId);
        assert.include(String(autoRuntime.providerSessionId), "::automation");
        assert.strictEqual(preparedPrincipals.length, 2);
        assert.strictEqual(preparedPrincipals[0]?.authorKind, "member");
        assert.strictEqual(preparedPrincipals[1]?.authorKind, "team_automation");
        assert.isNull(preparedPrincipals[1]?.authorMemberId);

        // Ordinary turns follow the private session once it advances the native thread.
        const openPrivate = (actingMemberId: TeamMemberId, isolateThread: boolean) =>
          manager.open({
            threadId: threadAlice,
            providerSessionId: baseSessionId,
            modelSelection,
            runtimePolicy,
            actingMemberId,
            isolateThread,
          });
        const shared = yield* manager.open({
          threadId: sibling,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        assert.strictEqual(shared, aliceRuntime);
        const alicePrivate = yield* openPrivate(aliceId, true);
        const ordinary = yield* openPrivate(aliceId, false);
        assert.notStrictEqual(aliceRuntime.providerSessionId, alicePrivate.providerSessionId);
        assert.strictEqual(ordinary.providerSessionId, alicePrivate.providerSessionId);
        assert.include(detached, threadAlice);
        const previous = makeProviderThread({
          idAllocator,
          threadId: threadAlice,
          providerSessionId: baseSessionId,
          now,
        });
        for (const running of [true, false]) {
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: threadAlice }),
                type: "provider-thread.updated",
                threadId: threadAlice,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: {
                  ...previous,
                  pendingBackgroundTasks: running
                    ? [{ taskId: "retained", kind: "command", description: "build" }]
                    : [],
                },
              },
            ],
          });
          assert.deepStrictEqual(
            yield* manager.otherWorkingThreads({
              providerSessionId: baseSessionId,
              threadId: sibling,
            }),
            running ? [threadAlice] : [],
          );
        }
        yield* manager.release({
          providerSessionId: alicePrivate.providerSessionId,
          threadId: threadAlice,
          actingMemberId: aliceId,
          reason: "manual_shutdown",
        });
        assert.strictEqual(
          Option.getOrUndefined(yield* manager.get(baseSessionId, { threadId: sibling })),
          shared,
        );
        const reopened = yield* openPrivate(aliceId, false);
        assert.notStrictEqual(reopened, alicePrivate);
        assert.strictEqual(reopened.providerSessionId, alicePrivate.providerSessionId);
        yield* manager.detach({ providerSessionId: baseSessionId, threadId: sibling });
        assert.include(detached, sibling);
        const bobId = TeamMemberId.make("member-bob-private");
        const bobPrivate = yield* openPrivate(bobId, true);
        assert.notStrictEqual(bobPrivate.providerSessionId, alicePrivate.providerSessionId);
        assert.strictEqual(preparedPrincipals.at(-1)?.authorMemberId, bobId);

        // If the GitHub broker fails to initialize, team session open MUST fail closed!
        failBrokerPrepare = true;
        const threadFail = ThreadId.make("thread-broker-fail");
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: threadFail, now })],
        });
        const failExit = yield* Effect.result(
          manager.open({
            threadId: threadFail,
            providerSessionId: baseSessionId,
            modelSelection,
            runtimePolicy,
            actingMemberId: TeamMemberId.make("member-bob-fail"),
          }),
        );
        assert.strictEqual(failExit._tag, "Failure");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            teamServiceLayer,
            teamGitHubBrokerLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 scopes busy ::ghgen forks by principal and isolates remote non-team threads from team-brokered sessions",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const aliceId = TeamMemberId.make("member-alice-ghgen");
      const bobId = TeamMemberId.make("member-bob-ghgen");
      const currentGenByMember = new Map<TeamMemberId, number>([
        [aliceId, 0],
        [bobId, 0],
      ]);
      const sessionGenById = new Map<ProviderSessionId, number>();

      const teamServiceLayer = Layer.mock(TeamService.TeamService)({
        isTeamConfigured: () => Effect.succeed(true),
      });
      const teamGitHubBrokerLayer = Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
        getCredentialGeneration: (input) =>
          Effect.succeed(
            input.authorMemberId !== null ? (currentGenByMember.get(input.authorMemberId) ?? 0) : 0,
          ),
        getSessionCredentialGeneration: (id) => Effect.succeed(sessionGenById.get(id) ?? null),
        prepareSessionEnvironment: (input) =>
          Effect.sync(() => {
            const gen =
              input.authorMemberId !== null
                ? (currentGenByMember.get(input.authorMemberId) ?? 0)
                : 0;
            sessionGenById.set(input.providerSessionId, gen);
            return {
              T3_TEAM_GH_SANITIZE: "1",
              T3_TEAM_GH_BROKER_TOKEN: `tok_${String(input.providerSessionId)}`,
            };
          }),
        attachThreadToSessionChannel: () => Effect.void,
        detachThreadFromSessionChannel: () => Effect.void,
        revokeSessionChannel: () => Effect.void,
      });

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const tAlice1 = ThreadId.make("thread-ghgen-alice-1");
        const tAlice2 = ThreadId.make("thread-ghgen-alice-2");
        const tBob1 = ThreadId.make("thread-ghgen-bob-1");
        const tBob2 = ThreadId.make("thread-ghgen-bob-2");
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tAlice1, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tAlice2, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tBob1, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tBob2, now }),
          ],
        });
        const startBusyTurn = (
          runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
          threadId: ThreadId,
        ) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: makeProviderThread({
                idAllocator,
                threadId,
                providerSessionId: runtime.providerSessionId,
                now,
              }),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "busy turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        // Alice occupies baseSessionId at gen 0, starts a busy turn, then rotates PAT to gen 1
        const aliceBase = yield* manager.open({
          threadId: tAlice1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        yield* startBusyTurn(aliceBase, tAlice1);
        currentGenByMember.set(aliceId, 1);
        const aliceFork = yield* manager.open({
          threadId: tAlice2,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        assert.include(String(aliceFork.providerSessionId), `::member:${aliceId}::ghgen:1:`);

        // A busy base can redirect back to the generation fork after private eviction.
        const openAlice = (isolateThread: boolean) =>
          manager.open({
            threadId: tAlice2,
            providerSessionId: baseSessionId,
            modelSelection,
            runtimePolicy,
            actingMemberId: aliceId,
            isolateThread,
          });
        const isolated = yield* openAlice(true);
        assert.notStrictEqual(isolated, aliceFork);
        yield* manager.release({
          providerSessionId: isolated.providerSessionId,
          threadId: tAlice2,
          actingMemberId: aliceId,
          reason: "manual_shutdown",
        });
        const resumed = yield* openAlice(false);
        assert.strictEqual(resumed.providerSessionId, isolated.providerSessionId);
        assert.notStrictEqual(resumed, isolated);

        // Close Alice's old baseSessionId while Alice's ::ghgen:1 session stays live
        yield* manager.release({
          providerSessionId: aliceBase.providerSessionId,
          reason: "manual_shutdown",
        });

        // Bob now occupies baseSessionId at gen 0, starts a busy turn, rotates PAT to gen 1,
        // and opens a second thread -> MUST fork under ::member:bob::ghgen:1 without colliding!
        const bobBase = yield* manager.open({
          threadId: tBob1,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        yield* startBusyTurn(bobBase, tBob1);
        currentGenByMember.set(bobId, 1);
        const bobFork = yield* manager.open({
          threadId: tBob2,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: bobId,
        });
        assert.include(String(bobFork.providerSessionId), `::member:${bobId}::ghgen:1:`);
        assert.notStrictEqual(bobFork.providerSessionId, aliceFork.providerSessionId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            teamServiceLayer,
            teamGitHubBrokerLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 isolates personal non-team threads from warm and busy remote-team sessions on attached runners (isTeamConfigured: false)",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let prepareCalls = 0;
      const teamServiceLayer = Layer.mock(TeamService.TeamService)({
        isTeamConfigured: () => Effect.succeed(false),
      });
      const teamGitHubBrokerLayer = Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
        getCredentialGeneration: () => Effect.succeed(0),
        getSessionCredentialGeneration: () => Effect.succeed(0),
        prepareSessionEnvironment: (input) =>
          Effect.sync(() => {
            prepareCalls += 1;
            return {
              T3_TEAM_GH_SANITIZE: "1",
              T3_TEAM_GH_BROKER_TOKEN: `tok_remote_${prepareCalls}_${String(input.providerSessionId)}`,
            };
          }),
        attachThreadToSessionChannel: () => Effect.void,
        detachThreadFromSessionChannel: () => Effect.void,
        revokeSessionChannel: () => Effect.void,
      });

      yield* Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const baseSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const tTeam = ThreadId.make("thread-remote-runner-team");
        const tPersonalIdle = ThreadId.make("thread-remote-runner-personal-idle");
        const tPersonalBusy = ThreadId.make("thread-remote-runner-personal-busy");
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tTeam, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tPersonalIdle, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: tPersonalBusy, now }),
          ],
        });

        // 1. Remote team thread opens with teamGitHubRemoteContext -> calls prepareSessionEnvironment
        yield* manager.open({
          threadId: tTeam,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          teamGitHubRemoteContext: {
            identityOverride: {
              githubLogin: "alice-remote",
              githubName: "Alice",
              githubEmail: "alice@acme.dev",
            },
            identityKey: "alice-remote:t1",
          },
        });
        assert.strictEqual(prepareCalls, 1);

        // 2. Personal non-team thread opens while team session is idle -> recycles without calling broker
        yield* manager.open({
          threadId: tPersonalIdle,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.strictEqual(prepareCalls, 1);

        // 3. Remote team thread opens again and becomes busy; personal thread opens concurrently
        // -> personal thread MUST fork its own clean session without attaching or calling broker!
        const busyTeamRuntime = yield* manager.open({
          threadId: tTeam,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
          teamGitHubRemoteContext: {
            identityOverride: null,
            identityKey: "none",
          },
        });
        assert.strictEqual(prepareCalls, 2);
        const runId = idAllocator.derive.run({ threadId: tTeam, ordinal: 1 });
        yield* busyTeamRuntime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(tTeam)).thread,
          threadId: tTeam,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: makeProviderThread({
            idAllocator,
            threadId: tTeam,
            providerSessionId: busyTeamRuntime.providerSessionId,
            now,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: tTeam, ordinal: 1 }),
            text: "busy remote team turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const personalBusyRuntime = yield* manager.open({
          threadId: tPersonalBusy,
          providerSessionId: baseSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.notStrictEqual(
          personalBusyRuntime.providerSessionId,
          busyTeamRuntime.providerSessionId,
        );
        assert.strictEqual(prepareCalls, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: CodexCapabilities,
            teamServiceLayer,
            teamGitHubBrokerLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 recycles warm sessions and rotates MCP tokens on team_automation <-> human member and minimal <-> elevated transitions",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const aliceId = TeamMemberId.make("member-alice-m8");
      const threadId = ThreadId.make("thread-m8-recycle");
      const minAutomation = {
        taskId: ScheduledTaskId.make("task-m8-recycle-min"),
        teamId: TeamId.make("team-m8-recycle"),
        projectId: ProjectId.make("proj-m8-recycle"),
        environmentId: EnvironmentId.make("env-m8-recycle"),
        viewId: TeamViewId.make("view-m8-recycle"),
        mcpAccessLevel: "minimal" as const,
      };
      const elevAutomation = {
        ...minAutomation,
        mcpAccessLevel: "elevated" as const,
      };

      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
        const providerSessionId = ProviderSessionId.make("session-m8-recycle");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        };
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: null,
        };

        // Turn 1: Minimal team-automation opens session & issues teamAutomation-bound token.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          teamAutomation: minAutomation,
        });
        assert.strictEqual((yield* Ref.get(state)).openCount, 1);
        const token1 = (yield* Ref.get(mcpConfigs))[0]?.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        assert.isDefined(token1);
        const resolved1 = yield* mcpRegistry.resolve(token1!);
        assert.deepStrictEqual(resolved1?.thread.teamAutomation, minAutomation);
        assert.isUndefined(resolved1?.thread.actingMemberId);

        // Turn 2: Same minimal team-automation reuses warm session.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          teamAutomation: minAutomation,
        });
        assert.strictEqual((yield* Ref.get(state)).openCount, 1);
        assert.strictEqual((yield* Ref.get(state)).closeCount, 0);

        // Turn 3: Human follow-up (Alice) recycles warm session, revokes automation token, issues Alice token.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          actingMemberId: aliceId,
        });
        assert.strictEqual((yield* Ref.get(state)).closeCount, 1);
        assert.strictEqual((yield* Ref.get(state)).openCount, 2);
        assert.isUndefined(yield* mcpRegistry.resolve(token1!));
        const token2 = (yield* Ref.get(mcpConfigs))[1]?.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        const resolved2 = yield* mcpRegistry.resolve(token2!);
        assert.strictEqual(resolved2?.thread.actingMemberId, aliceId);
        assert.isUndefined(resolved2?.thread.teamAutomation);

        // Turn 4: Elevated team-automation recycles warm session again and issues elevated automation token.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          teamAutomation: elevAutomation,
        });
        assert.strictEqual((yield* Ref.get(state)).closeCount, 2);
        assert.strictEqual((yield* Ref.get(state)).openCount, 3);
        assert.isUndefined(yield* mcpRegistry.resolve(token2!));
        const token3 = (yield* Ref.get(mcpConfigs))[2]?.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        const resolved3 = yield* mcpRegistry.resolve(token3!);
        assert.deepStrictEqual(resolved3?.thread.teamAutomation, elevAutomation);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            mcpConfigs,
            capabilities: ExclusiveCapabilities,
          }),
        ),
      );
    }),
);
it.effect("ProviderSessionManagerV2 refreshes a pinned idle session on command_output.delta", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const probes = yield* Queue.unbounded<boolean>();
    const appended = yield* Queue.unbounded<string>();
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const hasPendingBackgroundWork = Queue.offer(probes, true).pipe(Effect.as(true));
    const commandOutputLayer = Layer.succeed(CommandOutputHub.CommandOutputHub, {
      append: ({ chunk }) => Queue.offer(appended, chunk).pipe(Effect.asVoid),
      finish: () => Effect.void,
      subscribe: () => Stream.empty,
      withLiveOutput: Effect.succeed,
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-delta-pin",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-delta-pin",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const itemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_DRIVER,
        nativeItemId: "sh_long",
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const events = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
      const emitDelta = (chunk: string) =>
        Queue.offer(events, {
          type: "command_output.delta",
          driver: CODEX_DRIVER,
          threadId,
          itemId,
          chunk,
        }).pipe(Effect.andThen(Queue.take(appended)));
      const nextIdleCheck = TestClock.adjust("1 minute").pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(probes).pipe(Effect.as("probed" as const)),
            Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
          ),
        ),
      );

      // Delta output refreshes a pinned idle session so active background shells stay live past maxIdlePinMs.
      for (const chunk of ["step 1\n", "step 2\n", "step 3\n"]) {
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* emitDelta(chunk), chunk);
      }
      assert.isTrue(yield* manager.isLive(providerSessionId));

      // Once silent for maxIdlePinMs, the pin expires and releases the session.
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          capabilities: ExclusiveCapabilities,
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 2 * 60_000,
          backgroundTasksEndWithProcess: false,
          hasPendingBackgroundWork,
          eventStreamsEnded,
          commandOutputLayer,
        }),
      ),
      Effect.scoped,
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 archives a delivered delegated child only once across parent detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread-provider-session-manager-archive-once-parent");
        const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const childThreadId = ThreadId.make("thread-provider-session-manager-archive-once-child");
        const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 1 });
        const taskId = idAllocator.derive.rootNode({ runId: childRunId });
        const forkThreadId = ThreadId.make("thread-provider-session-manager-archive-once-fork");
        const childProviderThread = makeProviderThread({
          idAllocator,
          threadId: childThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-archive-once-child",
        });
        const childCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId: childThreadId,
          now,
          delegatedBy: parentThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
            {
              ...childCreated,
              payload: { ...childCreated.payload, forkedFrom: { type: "node", nodeId: taskId } },
            },
            yield* makeThreadCreatedEvent({ idAllocator, threadId: forkThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "provider-thread.updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: childProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: taskId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: childProviderThread.id,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                completionDelivery: { state: "delivered", observedByRunId: null },
                status: "completed",
                result: "Done.",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });

        // Each parent detach (settle, release, handoff) walks the parent's delegated children.
        const archivesOfChild = Effect.gen(function* () {
          yield* manager.open({
            threadId: parentThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.detach({ providerSessionId, threadId: parentThreadId });
          return (yield* Queue.clear(unloads)).filter(
            (unload) => unload === "archive:native-archive-once-child",
          ).length;
        });
        assert.equal(yield* archivesOfChild, 1);
        // Codex already moved the rollout to archived_sessions; a second
        // thread/archive fails with "no rollout found for thread id".
        assert.equal(yield* archivesOfChild, 0);

        // A native fork of the archived child unarchives it; the next detach archives it again.
        const session = yield* manager.open({
          threadId: forkThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.forkThread({
          sourceProviderThread: childProviderThread,
          targetThreadId: forkThreadId,
        });
        assert.equal(yield* archivesOfChild, 1);
        assert.equal(yield* archivesOfChild, 0);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);

it.effect(
  "ProviderSessionManagerV2 marks a shared session stopped after its last thread idle-unloads",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      const deferOnce = yield* Ref.make(true);
      const releaseRecorded = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-shared-idle-stop");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: "native-shared-idle-stop",
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.resumeThread({ providerThread });
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
          Effect.void,
        );
        const liveStart = yield* projectionStore.getThreadProjection(threadId);
        const liveStartSequence = yield* eventStore.latestSequence({ threadId });
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "unload:native-shared-idle-stop");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), [threadId]);
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "close");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        yield* Deferred.await(releaseRecorded);
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
        const liveEvents = yield* eventStore
          .read({ threadId, afterSequence: liveStartSequence })
          .pipe(Stream.runCollect);
        const live = liveEvents.reduce<typeof liveStart | null>(
          (projection, stored) => applyOrchestrationV2ProjectionEvent(projection, stored.event),
          liveStart,
        );
        assert.deepEqual(
          live?.providerSessions,
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
        );
        assert.deepEqual(live?.providerSessions, []);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            unloads,
            hasPendingBackgroundWork: Ref.getAndSet(deferOnce, false),
            releaseRecorded,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 marks a shared session stopped after its last thread detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-shared-detach-stop");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.resumeThread({
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-shared-detach-stop",
          }),
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-session.detached",
              threadId,
              driver: runtime.driver,
              providerInstanceId: runtime.instanceId,
              occurredAt: now,
              payload: { providerSessionId, detachedAt: now, reason: "client-requested" },
            },
          ],
        });
        yield* manager.detach({ providerSessionId, threadId });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.deepEqual(yield* projectionStore.getRecoveryThreadIds("runtime"), []);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
        const events = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.notInclude(
          events.flatMap(({ event }) =>
            event.type === "provider-session.detached" ? [event.payload.reason] : [],
          ),
          "Idle thread unloaded from the shared provider session.",
        );
      }).pipe(Effect.provide(layerTest({ state })), Effect.scoped);
    }),
);

it.effect("ProviderSessionManagerV2 sends the feedback mode with every turn it submits", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const feedbackModes: Array<string | undefined> = [];
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-feedback-mode");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      const messageId = yield* idAllocator.allocate.message({ threadId, ordinal: 1 });
      const turn = {
        appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
        rootNodeId: idAllocator.derive.rootNode({ runId }),
        providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
        modelSelection,
        runtimePolicy,
      };
      const message = {
        createdBy: "user",
        creationSource: "web",
        messageId,
        text: "start",
        attachments: [],
      } as const;
      yield* runtime.startTurn({ ...turn, message });
      yield* runtime.resumeTurn!({ ...turn, messageId });
      yield* runtime.compactThread!({ ...turn, message });
      assert.deepEqual(feedbackModes, ["auto", "auto", "auto"]);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          feedbackModes,
          serverSettingsLayer: ServerSettings.layerTest({ agentFeedback: { mode: "auto" } }),
        }),
      ),
      Effect.scoped,
    );
  }),
);
