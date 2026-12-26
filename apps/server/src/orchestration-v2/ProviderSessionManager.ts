import * as NodeUtil from "node:util";
import { AgentScope, ProcessSandbox } from "@t3tools/shared/AgentScope";
import {
  ProviderSessionEnvironmentOverride,
  TEAM_GITHUB_SANITIZE_ENV,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  ProviderSessionId,
  ThreadId,
  type RunId,
  type ProviderThreadId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import {
  isTeamAntigravitySeatInstanceId,
  isTeamMemberCodexInstanceId,
  isTeamProviderInstanceId,
  type TeamGitHubIdentity,
  type TeamGitHubTurnAuthorKind,
  type TeamMemberId,
} from "@t3tools/contracts/team";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionConfig,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import { agentTools, resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import type { McpTeamAutomationPrincipal } from "../mcp/McpInvocationContext.ts";
import {
  isTeamHubOnlyServer,
  isPersonalTeamServer,
  TEAM_HUB_ONLY_AGENT_ERROR_MESSAGE,
  TeamHubOnlyExecutionRefusedError,
} from "../team/hubOnly.ts";
import { BwrapSandboxUnavailableError, isTeamBwrapSandboxEnabled } from "../team/bwrapSandbox.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as TeamGitHubBroker from "../team/TeamGitHubBroker.ts";
import * as TeamAntigravitySeatService from "../team/TeamAntigravitySeatService.ts";
import * as TeamMemberCodexService from "../team/TeamMemberCodexService.ts";
import * as TeamProviderManager from "../team/TeamProviderManager.ts";
import * as TeamService from "../team/TeamService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { pullRequestWatchWillWake } from "./pullRequestWatch.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// A runtime that cannot restore its session comes back as a summary of the thread, so it stays longer.
const NO_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
const EXTENSION_STATUS_PERSIST_INTERVAL_MS = 1_000;
const sameSessionExceptExtensionStatuses = (
  a: OrchestrationV2ProviderSession,
  b: OrchestrationV2ProviderSession,
) =>
  NodeUtil.isDeepStrictEqual(
    { ...a, extensionStatuses: undefined, updatedAt: b.updatedAt },
    { ...b, extensionStatuses: undefined },
  );
const WORKING_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

const ACTIVE_SUBAGENT_STATUSES = OrchestrationV2Subagent.fields.status.literals.filter(
  isOrchestrationV2WorkActive,
);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

/** An older watch still wakes the thread, but the current goal is not waiting for it. */
const watchRequestedSince = (watch: ThreadPullRequestWatch, since: number) =>
  Date.parse(watch.requestedAt ?? watch.startedAt) >= since;

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly expectedDriver?: ProviderDriverKind;
    readonly initialTurnAllowsPromptSuggestions?: boolean;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly requireExistingSession?: boolean;
    readonly initialProviderItemIdentityVersion?: 2;
    /** Team member whose turn is opening this session; author changes recycle warm sessions and rotate MCP tokens. */
    readonly actingMemberId?: TeamMemberId | null;
    readonly isolateThread?: boolean;
    /** Synthetic team-automation principal for scheduled-task turns; principal changes recycle warm sessions and rotate MCP tokens. */
    readonly teamAutomation?: McpTeamAutomationPrincipal | null;
    readonly runnerProviderProxyToken?: string;
    /** Attached remote environment GitHub forwarding context (used when running on a non-Team-Server runner bound to a Team Server). */
    readonly teamGitHubRemoteContext?: {
      readonly authorKind?: TeamGitHubTurnAuthorKind;
      readonly identityOverride:
        | (Pick<TeamGitHubIdentity, "githubLogin" | "githubName" | "githubEmail"> & {
            readonly apiBaseUrl?: string;
          })
        | null;
      readonly identityKey: string;
    };
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    ProviderSessionManagerV2Error,
    // Until it closes, another thread's open keeps this process, even after an outside update.
    Scope.Scope
  >;
  /** Refuses, before any workspace change, a session `open` would refuse for its driver. */
  readonly checkCompatible: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId?: ThreadId | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly expectedDriver: ProviderDriverKind;
  }) => Effect.Effect<void, ProviderSessionOpenError>;
  readonly get: (
    providerSessionId: ProviderSessionId,
    options?: { readonly threadId?: ThreadId; readonly touchActivity?: boolean },
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterSessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  /** Resolves the currently live effective session ID for `(providerSessionId, threadId, actingMemberId)`, or `null` when cold. */
  readonly resolveActiveSessionId: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly teamAutomation?: McpTeamAutomationPrincipal | null;
  }) => Effect.Effect<ProviderSessionId | null>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId?: ThreadId;
    readonly actingMemberId?: TeamMemberId | null;
    readonly teamAutomation?: McpTeamAutomationPrincipal | null;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
    readonly preserveTeamEphemeralTokens?: boolean;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
    readonly handoffProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Holds the session busy for the run's turn while `effect` runs, so a start still waiting on
   * its checkpoint baseline is not released as idle.
   */
  readonly holdForTurnStart: <A, E, R>(
    input: {
      readonly providerSessionId: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly runOrdinal: number;
    },
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId?: ThreadId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    /** Also ends a process the provider would keep for its next session. */
    readonly retireProcess?: boolean;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  /** Native copies superseded by private turns stay stale until this process exits. */
  readonly supersededByPrivateTurn?: ReadonlySet<ThreadId>;
  readonly openedCwd: string | null;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly lastDetachedThreadId?: ThreadId;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  /** Tracks the team member whose MCP token owns this live process so warm sessions never cross members. */
  readonly ownerActingMemberId: TeamMemberId | null;
  /** Tracks which team member's MCP token is bound to each attached thread so author switches recycle warm sessions. */
  readonly actingMemberIdByThread: ReadonlyMap<ThreadId, TeamMemberId | null>;
  /** Tracks the synthetic team-automation scope key owning this live process so automation principals never collide. */
  readonly ownerTeamAutomationKey: string | null;
  /** Tracks which team-automation scope key is bound to each attached thread. */
  readonly teamAutomationKeyByThread: ReadonlyMap<ThreadId, string | null>;
  /** Tracks remote team GitHub identity revision for warm-session recycle on attached remote runners. */
  readonly remoteGitHubIdentityKey: string | null;
  readonly teamProtected: boolean;
  /** Tracks per-principal Codex auth generation so disconnects and account switches never reuse warm processes. */
  readonly memberCodexAuthGeneration: number | null;
  /** Tracks per-principal Antigravity seat auth generation so disconnects and account switches never reuse warm processes. */
  readonly antigravitySeatAuthGeneration: number | null;
  /** True when this session's Codex or Antigravity home points to the team-wide shared/automation profile. */
  readonly usesSharedTeamSeatProfile: boolean;
  readonly supportsMultipleProviderThreads: boolean;
  readonly viewedIdlePolicy: ProviderAdapter.ViewedIdlePolicy | undefined;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly eventSubscribers: Ref.Ref<ReadonlyMap<number, SessionSubscriber>>;
  readonly preparingCompactions: Ref.Ref<number>;
  /** Native ids of prepared copies not yet applied or discarded. */
  readonly readyCompactions: Ref.Ref<ReadonlySet<string>>;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  /** Increases with every open, so a late release can tell a replacement took its session id. */
  readonly openGeneration: number;
  readonly revokeTeamCredentials: Effect.Effect<void>;
  readonly requestIdleRelease: Deferred.Deferred<void> | undefined;
  readonly superseded: Deferred.Deferred<void> | undefined;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<unknown, unknown> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<ProviderThreadId, IdleThreadUnload>;
  /** The machine's address each thread's connection was opened from, to notice that it is dead. */
  readonly internetAddressByThread: Map<ThreadId, string | undefined>;
  /** Scopes of the starts and rollbacks using this session, which do not count as busy turns. */
  readonly openScopes: Set<Scope.Scope>;
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

interface SessionSubscriber {
  readonly queue: Queue.Queue<ProviderSessionEventSignal, Cause.Done>;
  readonly accept: ((event: ProviderAdapter.ProviderAdapterEvent) => boolean) | undefined;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterEvent }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
    };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterEvent,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "subagent.updated":
      return event.sessionScoped === true ? event.subagent.threadId : undefined;
    case "turn_item.updated":
      if (event.sessionScoped === true) return event.turnItem.threadId;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function isLoadKeyFor(
  loadKey: string | undefined,
  providerThread: Parameters<typeof providerThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { providerThread: string }).providerThread ===
      providerThreadRuntimeKey(providerThread)
  );
}

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
    // Redacted values serialize as a placeholder, so a changed token needs its own digest.
    environment: ProviderAdapter.runtimePolicyEnvironmentKey(input.runtimePolicy),
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
  | ThreadCommandExecutor.ThreadCommandExecutor
  | AgentPullRequestEnds.AgentPullRequestEnds
  | ThreadViewers.ThreadViewers
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const prepareTextCache = yield* DocumentText.makeAttachmentTextPreparer();
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const agentPullRequestEnds = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const teamHubOnly = yield* isTeamHubOnlyServer;
      const teamBwrapSandbox = yield* isTeamBwrapSandboxEnabled;
      const processSandbox = yield* ProcessSandbox;
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
      const withEnvironmentReferences = Effect.fn(
        "ProviderSessionManagerV2.withEnvironmentReferences",
      )(function* (threadId: ThreadId, tools: McpProviderSessionTools, teamProtected: boolean) {
        const names = environmentReferenceNames(tools.servers);
        if (names.length === 0) return tools;
        // A member's MCP configuration must not resolve secrets from the host login shell.
        const environment: NodeJS.ProcessEnv = teamProtected ? {} : yield* HostProcess.Environment;
        // Read each time, so a token rotated in the shell profile reaches the next session.
        const unset = names.filter((name) => environment[name] === undefined);
        const shell: Partial<Record<string, string>> =
          teamProtected || unset.length === 0 || Option.isNone(spawner)
            ? {}
            : yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              );
        const expanded = expandEnvironmentReferences(
          tools.servers,
          (name) => environment[name] ?? shell[name],
        );
        if (expanded.missing.length > 0) {
          yield* Effect.logWarning("Left out MCP servers whose environment variables aren't set.", {
            threadId,
            missing: expanded.missing,
          });
        }
        return agentTools(expanded.servers, tools.disabledSkills, tools.disabledAgentMcpServers);
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const agentScope = yield* AgentScope;
      const internetAddress = yield* HostProcess.InternetAddress;
      const networkInterfaces = yield* HostProcess.NetworkInterfaces;
      const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
      const processThreadIds = (entry: LiveSessionEntry) =>
        entry.supersededByPrivateTurn === undefined
          ? entry.attachedThreadIds
          : new Set([...entry.attachedThreadIds, ...entry.supersededByPrivateTurn]);
      const hasListeningAgentServerFor = (threadIds: ReadonlySet<ThreadId>) =>
        Option.isNone(portDiscovery) || threadIds.size === 0
          ? Effect.succeed(false)
          : portDiscovery.value
              .hasAgentServerForThreads(threadIds)
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      // Read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Labs flag, read live: Codex picks it up when a thread loads, the others at once.
      const backgroundCompactionEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.backgroundCompactionEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Read per turn, so the feedback instruction follows the setting without a restart.
      const agentFeedbackMode = Option.isNone(serverSettings)
        ? Effect.succeed("off" as const)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.agentFeedback.mode),
            Effect.orElseSucceed(() => "off" as const),
          );
      const mcpProjectFor = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread) => ({
        id: thread.projectId,
        servers: new Set(
          Object.entries(
            settings.projectSettingsOverrides[thread.projectId]?.mcpServers ?? {},
          ).flatMap(([name, config]) => (config.transport ? [name] : [])),
        ),
      });
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings))
            return {
              mcpProject: undefined,
              browser: true,
              device: false,
              tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            };
          let settingsRead: ServerSettingsValue | undefined;
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            settingsRead = settings;
            const thread = yield* projectionStore.getThread(threadId);
            const mcp = {
              mcpProject: mcpProjectFor(settings, thread),
              tools: resolveAgentTools(settings, thread.projectId, thread.toolOverrides),
            };
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  // Tool settings are keyed by id, so they apply without the project.
                  ...mcp,
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              ...mcp,
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding browser, device and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills and the agent's own servers belong to the
                // provider: every one still known to be off stays off.
                const lastTools = (yield* mcpSessions.read(threadId))?.tools;
                const lastKnown = lastTools?.disabledSkills ?? [];
                // The agent's own servers turned off don't depend on the project or thread.
                const serversOff =
                  settingsRead === undefined
                    ? lastTools?.disabledAgentMcpServers
                    : resolveAgentTools(settingsRead, null).disabledAgentMcpServers;
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  mcpProject: undefined,
                  tools: agentTools([], [...lastKnown, ...threadOff], serversOff),
                };
              }),
            ),
          );
        },
      );
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const teamProviderManagerOption = yield* Effect.serviceOption(
        TeamProviderManager.TeamProviderManager,
      );
      const teamMemberCodexOption = yield* Effect.serviceOption(
        TeamMemberCodexService.TeamMemberCodexService,
      );
      const teamAntigravitySeatOption = yield* Effect.serviceOption(
        TeamAntigravitySeatService.TeamAntigravitySeatService,
      );
      const teamGitHubBrokerOption = yield* Effect.serviceOption(TeamGitHubBroker.TeamGitHubBroker);
      const teamServiceOption = yield* Effect.serviceOption(TeamService.TeamService);
      const activeSessionIdByThread = yield* Ref.make(new Map<ThreadId, ProviderSessionId>());
      const MEMBER_SESSION_SEPARATOR = "::member:";
      const SANDBOX_THREAD_SESSION_SEPARATOR = "::bwrap-thread:";
      const AUTOMATION_SESSION_SUFFIX = "::automation";
      const GHGEN_SESSION_SEPARATOR = "::ghgen:";
      const canonicalBaseSessionId = (id: ProviderSessionId): ProviderSessionId => {
        const raw = String(id);
        const candidates = [
          raw.indexOf(MEMBER_SESSION_SEPARATOR),
          raw.indexOf(SANDBOX_THREAD_SESSION_SEPARATOR),
          raw.indexOf(AUTOMATION_SESSION_SUFFIX),
          raw.indexOf(GHGEN_SESSION_SEPARATOR),
        ].filter((idx) => idx !== -1);
        if (candidates.length === 0) return id;
        return ProviderSessionId.make(raw.slice(0, Math.min(...candidates)));
      };
      const memberScopedSessionId = (
        base: ProviderSessionId,
        actingMemberId: TeamMemberId,
      ): ProviderSessionId =>
        ProviderSessionId.make(
          `${canonicalBaseSessionId(base)}${MEMBER_SESSION_SEPARATOR}${actingMemberId}`,
        );
      const sandboxThreadScopedSessionId = (
        base: ProviderSessionId,
        threadId: ThreadId,
      ): ProviderSessionId =>
        ProviderSessionId.make(`${base}${SANDBOX_THREAD_SESSION_SEPARATOR}${threadId}`);
      const teamAutomationPrincipalKey = (
        principal: McpTeamAutomationPrincipal | null | undefined,
      ): string | null =>
        principal === undefined || principal === null
          ? null
          : `${principal.teamId}:${principal.taskId}:${principal.projectId}:${principal.environmentId}:${principal.viewId}:${principal.mcpAccessLevel}`;
      const automationScopedSessionId = (
        base: ProviderSessionId,
        automationKey?: string | null,
      ): ProviderSessionId =>
        ProviderSessionId.make(
          automationKey !== undefined && automationKey !== null
            ? `${canonicalBaseSessionId(base)}${AUTOMATION_SESSION_SUFFIX}:${automationKey}`
            : `${canonicalBaseSessionId(base)}${AUTOMATION_SESSION_SUFFIX}`,
        );
      const isDerivedSessionId = (canonicalBase: ProviderSessionId, candidate: string): boolean => {
        const baseStr = String(canonicalBase);
        return (
          candidate === baseStr ||
          candidate.startsWith(`${baseStr}${MEMBER_SESSION_SEPARATOR}`) ||
          candidate.startsWith(`${baseStr}${SANDBOX_THREAD_SESSION_SEPARATOR}`) ||
          candidate === `${baseStr}${AUTOMATION_SESSION_SUFFIX}` ||
          candidate.startsWith(`${baseStr}${AUTOMATION_SESSION_SUFFIX}:`) ||
          candidate.startsWith(
            `${baseStr}${AUTOMATION_SESSION_SUFFIX}${GHGEN_SESSION_SEPARATOR}`,
          ) ||
          candidate.startsWith(`${baseStr}${GHGEN_SESSION_SEPARATOR}`)
        );
      };
      const resolveThreadSessionId = (
        byThread: ReadonlyMap<ThreadId, ProviderSessionId>,
        base: ProviderSessionId,
        threadId: ThreadId,
      ): ProviderSessionId => {
        const canonicalBase = canonicalBaseSessionId(base);
        const activeForThread = byThread.get(threadId);
        return activeForThread !== undefined &&
          isDerivedSessionId(canonicalBase, String(activeForThread))
          ? activeForThread
          : base;
      };
      const matchingSessionIds = (
        current: ReadonlyMap<string, LiveSessionEntry>,
        base: ProviderSessionId,
      ): ReadonlyArray<ProviderSessionId> => {
        const canonicalBase = canonicalBaseSessionId(base);
        const matched: Array<ProviderSessionId> = [];
        for (const [key, entry] of current) {
          if (isDerivedSessionId(canonicalBase, key)) {
            matched.push(entry.runtime.providerSessionId);
          }
        }
        return matched;
      };
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const releaseCleanups = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const openGenerations = yield* Ref.make(0);
      // A replacement may open under the same ID while the previous process is still draining.
      // Both paths await the same one-shot revocation before the ID can own new credentials.
      const credentialCleanup = new Map<string, Effect.Effect<void>>();
      const makeCredentialCleanup = (id: ProviderSessionId, instanceId: ProviderInstanceId) =>
        Effect.cached(
          Effect.gen(function* () {
            if (Option.isSome(teamGitHubBrokerOption)) {
              yield* teamGitHubBrokerOption.value.revokeSessionChannel(id).pipe(Effect.ignore);
            }
            if (Option.isSome(teamProviderManagerOption) && isTeamProviderInstanceId(instanceId)) {
              yield* teamProviderManagerOption.value
                .revokeInternalProxySessionToken(id)
                .pipe(Effect.ignore);
            }
            credentialCleanup.delete(sessionKey(id));
          }),
        ).pipe(Effect.map((cleanup) => Effect.uninterruptible(cleanup)));
      /** Kept until the latest open records its release, so an older release still sees it was replaced. */
      const latestOpenGeneration = new Map<string, number>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const isViewed = (entry: LiveSessionEntry, providerThreadId?: ProviderThreadId) => {
        if (providerThreadId === undefined) {
          return [...entry.loadedProviderThreadKeyByThread.keys()].some(threadViewers.isViewed);
        }
        const pending = entry.idleThreadUnloads.get(providerThreadId);
        if (pending === undefined || !threadViewers.isViewed(pending.threadId)) return false;
        // A fresh start can leave several native threads attached to the same app thread.
        const loaded = entry.loadedProviderThreadKeyByThread.get(pending.threadId);
        return loaded !== undefined && isLoadKeyFor(loaded, pending.providerThread);
      };
      const checkWhenIdle = Effect.fnUntraced(function* (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        check: Effect.Effect<void | "retry">,
        providerThreadId?: ProviderThreadId,
        requestIdleRelease?: Deferred.Deferred<void>,
      ) {
        const override = options.idleTimeoutMs ?? runtime.idleTimeoutMs;
        const canResume =
          runtime.canResumeAfterRestart ??
          runtime.providerSession.capabilities.turns.supportsNativeResume === true;
        const timeout = Math.max(
          1,
          override ?? (canResume ? DEFAULT_IDLE_TIMEOUT_MS : NO_RESUME_IDLE_TIMEOUT_MS),
        );
        const startedAt =
          override === undefined && canResume ? yield* Clock.currentTimeMillis : undefined;
        const wait = Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(timeout));
          while (true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
            if (entry?.runtime !== runtime) return false;
            const policy = entry.viewedIdlePolicy;
            if (startedAt === undefined || !policy || !isViewed(entry, providerThreadId)) break;
            // A requested update closes this process anyway, so a viewer no longer keeps it warm.
            if (requestIdleRelease && (yield* Deferred.isDone(requestIdleRelease))) break;
            const remaining = startedAt + policy.timeoutMs - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) break;
            const invalidated = yield* policy.invalidated.pipe(
              Effect.timeoutOption(Math.min(timeout, remaining)),
            );
            if (Option.isSome(invalidated)) break;
          }
          return true;
        });
        let update = requestIdleRelease;
        do {
          const ready =
            update === undefined
              ? yield* wait
              : yield* Effect.raceFirst(
                  wait,
                  Deferred.await(update).pipe(Effect.as("update" as const)),
                );
          if (!ready) return;
          // Keep listening across timer retries, but consume the update only once while pinned.
          if (ready === "update") update = undefined;
        } while ((yield* check) === "retry");
      });
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      const commandRelay = yield* Effect.serviceOption(CommandRelay.CommandRelay);
      const mcpGatewayEnabled =
        Option.isSome(serverSettings) &&
        managedCapabilityDenial(serverSettings.value.managedPolicy, "mcpGateway") === undefined;
      const routeThroughGateway = Effect.fn("ProviderSessionManagerV2.routeThroughGateway")(
        function* (credential: McpProviderSessionConfig, tools: McpProviderSessionTools) {
          if (Option.isNone(mcpGateway)) return tools;
          return yield* mcpGateway.value.route({
            enabled: mcpGatewayEnabled,
            providerInstanceId: credential.providerInstanceId,
            threadId: credential.threadId,
            credentialId: credential.providerSessionId,
            endpoint: credential.endpoint,
            authorizationHeader: credential.authorizationHeader,
            tools,
          });
        },
      );
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      const gatewayHooks = (
        { threadId, providerSessionId }: McpProviderSessionConfig,
        fingerprint: string | undefined,
        teamProtected: boolean,
      ) => {
        if (Option.isNone(mcpGateway)) return {};
        const refreshGatewayTools = Effect.fn("ProviderSessionManagerV2.refreshGatewayTools")(
          function* (
            thread: OrchestrationV2AppThread,
          ): Effect.fn.Return<McpProviderSessionConfig | undefined> {
            const session = yield* mcpSessions.read(threadId);
            // The thread may now be bound to a different member's credential.
            if (session?.providerSessionId !== providerSessionId) return undefined;
            if (Option.isNone(serverSettings)) return session;
            const settings = yield* serverSettings.value.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (!mcpGatewayEnabled || settings === undefined) return session;
            const configured = resolveAgentTools(settings, thread.projectId, thread.toolOverrides);
            // Compare before shell expansion and OAuth routing so unchanged turns do neither.
            if (configured.fingerprint === fingerprint) return session;
            const tools = yield* withEnvironmentReferences(threadId, configured, teamProtected);
            const updated = {
              ...session,
              mcpProject: mcpProjectFor(settings, thread),
              ...gatewayHooks(session, configured.fingerprint, teamProtected),
              tools: yield* routeThroughGateway(session, tools),
            };
            yield* mcpSessions.set(updated);
            return updated;
          },
          (effect) => mcpPrepareLock.withLock(threadId, effect),
        );
        return {
          gatewaySignInRequired: (server: string) =>
            mcpGateway.value.signInRequired(threadId, server),
          refreshGatewayTools,
          // The relay launches commands on the host. Protected providers must launch their own.
          ...(!teamProtected && mcpGatewayEnabled && Option.isSome(commandRelay)
            ? { relayCommands: commandRelay.value.relay }
            : {}),
        };
      };
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        teamProtected: boolean,
        actingMemberId?: TeamMemberId | null,
        teamAutomation?: McpTeamAutomationPrincipal | null,
      ): Effect.Effect<PreparedMcpCredential> =>
        mcpPrepareLock.withLock(
          threadId,
          Effect.gen(function* () {
            // Live providers build MCP clients once; reuse credentials across workspace handoffs.
            const {
              mcpProject,
              browser: browserToolsAvailable,
              device: deviceToolsAvailable,
              tools: configured,
            } = yield* agentAccessSettings(threadId);
            const routedFingerprint = mcpGatewayEnabled ? configured.fingerprint : undefined;
            const tools = yield* withEnvironmentReferences(threadId, configured, teamProtected);
            const capabilities = new Set<import("../mcp/McpInvocationContext.ts").McpCapability>([
              "orchestration",
              "worktree",
              "pull-requests",
              "issues",
            ]);
            if (browserToolsAvailable) capabilities.add("preview");
            if (deviceToolsAvailable) capabilities.add("device");
            const backgroundWait = yield* registry.get(providerInstanceId).pipe(
              Effect.flatMap((adapter) => adapter.getCapabilities()),
              Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
              Effect.option,
            );
            if (Option.getOrElse(backgroundWait, () => false)) {
              capabilities.add("background-wait");
            }
            const subagent = yield* projectionStore.getThread(threadId).pipe(
              Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
              Effect.orElseSucceed(() => false),
            );
            const existing = yield* mcpSessions.read(threadId);
            if (existing !== undefined) {
              // Reserve before async validation so release cannot revoke between validation and reservation.
              reserveMcpCredential(threadId, existing.providerSessionId);
              const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
              // Interrupted resolution must release the reservation before the caller learns of it.
              const resolved = yield* mcpSessionRegistry
                .resolve(rawToken)
                .pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() =>
                      dropMcpCredentialReservation(threadId, existing.providerSessionId),
                    ),
                  ),
                );
              if (
                resolved !== undefined &&
                resolved.thread.threadId === threadId &&
                resolved.thread.providerInstanceId === providerInstanceId &&
                (!teamProtected || existing.relayCommands === undefined) &&
                resolved.capabilities.has("preview") === browserToolsAvailable &&
                resolved.capabilities.has("device") === deviceToolsAvailable &&
                // A failed capability read cannot tell that the live credential is wrong.
                (Option.isNone(backgroundWait) ||
                  resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                // A credential issued while the lineage read failed is replaced once it works.
                (resolved.thread.subagent === true) === subagent &&
                // Rotate MCP credentials whenever the acting team member or automation principal changes between turns.
                (resolved.thread.actingMemberId ?? null) === (actingMemberId ?? null) &&
                teamAutomationPrincipalKey(resolved.thread.teamAutomation) ===
                  teamAutomationPrincipalKey(teamAutomation)
              ) {
                // The credential stays; the user's tools are re-read on
                // every prepare so a reopened process picks up an edit. Routing reads the
                // secret store, so an interruption before the caller gets the credential
                // releases the reservation, as during resolution.
                yield* Effect.gen(function* () {
                  yield* mcpSessions.set({
                    ...existing,
                    mcpProject,
                    ...gatewayHooks(existing, routedFingerprint, teamProtected),
                    tools: yield* routeThroughGateway(existing, tools),
                  });
                }).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() =>
                      dropMcpCredentialReservation(threadId, existing.providerSessionId),
                    ),
                  ),
                );
                return { mcpCredentialId: existing.providerSessionId, issued: false };
              }
              dropMcpCredentialReservation(threadId, existing.providerSessionId);
            }
            // The old bearer's gateway routes end with it, before routing the new one can be
            // interrupted, so its open relays don't outlive the revocation.
            yield* mcpSessionRegistry
              .revokeThread(threadId)
              .pipe(
                Effect.andThen(
                  Option.isSome(mcpGateway) ? mcpGateway.value.forgetThread(threadId) : Effect.void,
                ),
                Effect.uninterruptible,
              );
            const credential = yield* mcpSessionRegistry.issue({
              threadId,
              providerInstanceId,
              browserToolsAvailable,
              capabilities,
              subagent,
              ...(actingMemberId !== undefined && actingMemberId !== null
                ? { actingMemberId }
                : {}),
              ...(teamAutomation !== undefined && teamAutomation !== null
                ? { teamAutomation }
                : {}),
            });
            yield* mcpSessions.set({
              ...credential.config,
              subagent,
              mcpProject,
              ...gatewayHooks(credential.config, routedFingerprint, teamProtected),
              tools: yield* routeThroughGateway(credential.config, tools),
              hasPendingWake: Effect.gen(function* () {
                // Before the watches: a command gone from here has already ended its watch.
                const agentEnds = [
                  ...(agentPullRequestEnds.byThread.get(threadId)?.values() ?? []),
                ];
                const { thread, subagents } = yield* projectionStore.getThreadRecords(
                  threadId,
                  ["subagents"],
                  { subagentStatuses: ACTIVE_SUBAGENT_STATUSES },
                );
                const runIds = subagents.flatMap((task) =>
                  task.origin === "app_owned" && task.runId !== null ? [task.runId] : [],
                );
                if (runIds.length > 0) {
                  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                    runIds,
                  });
                  if (delegatedTaskWillWake({ thread, runs, subagents })) return true;
                }
                if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
                const watches = threadPullRequestsOf(thread).flatMap((link) =>
                  link.watch !== undefined &&
                  pullRequestWatchWillWake(link) &&
                  !agentEnds.some((end) => AgentPullRequestEnds.endsPullRequest(end, link.number))
                    ? [link.watch]
                    : [],
                );
                if (watches.length === 0) return false;
                const { runs, providerThreads } = yield* projectionStore.getThreadRecords(
                  threadId,
                  ["runs", "providerThreads"],
                  {
                    latestStartedRunOnly: true,
                    providerThreadIds:
                      thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId],
                  },
                );
                // A goal can span several runs, so its own start decides when the provider reports it.
                const goalStartedAt = providerThreads[0]?.goal?.startedAt;
                const runStartedAt = runs[0]?.startedAt;
                const since =
                  goalStartedAt !== undefined
                    ? Date.parse(goalStartedAt)
                    : runStartedAt == null
                      ? undefined
                      : DateTime.toEpochMillis(runStartedAt);
                return (
                  since !== undefined && watches.some((watch) => watchRequestedSince(watch, since))
                );
              }).pipe(Effect.orElseSucceed(() => false)),
            });
            reserveMcpCredential(threadId, credential.config.providerSessionId);
            return { mcpCredentialId: credential.config.providerSessionId, issued: true };
          }),
        );
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpSessionRegistry.revokeThread(threadId).pipe(
              Effect.tap(() => mcpSessions.clear(threadId)),
              Effect.tap(() =>
                Option.isSome(mcpGateway) ? mcpGateway.value.forgetThread(threadId) : Effect.void,
              ),
            )
          : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
              Effect.tap(() =>
                Option.isSome(mcpGateway)
                  ? mcpGateway.value.revokeCredential(mcpCredentialId)
                  : Effect.void,
              ),
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                    yield* mcpSessions.clear(threadId);
                  }
                }),
              ),
            );

      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();

      // Queued events can persist tool calls after the release-time scan, so sweep once the last subscriber drains.
      const shareAfterDrain = (afterDrain: Effect.Effect<void>, subscriberCount: number) => {
        let remaining = subscriberCount;
        return Effect.suspend(() => (--remaining === 0 ? afterDrain : Effect.void));
      };

      // The pump sees every text chunk. Reject unrelated snapshots before waking other runs.
      const publishToSubscribers = Effect.fnUntraced(function* (
        subscribers: LiveSessionEntry["eventSubscribers"],
        event: ProviderAdapter.ProviderAdapterEvent,
      ) {
        const signal = { type: "event", event } as const;
        for (const { queue, accept } of (yield* Ref.get(subscribers)).values()) {
          if (accept === undefined || accept(event)) yield* Queue.offer(queue, signal);
        }
      });

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            ({ queue }) => Queue.clear(queue).pipe(Effect.andThen(Queue.interrupt(queue))),
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a provider-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: LiveSessionEntry["idleFiber"]) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
        readonly onlyIf?: Effect.Effect<boolean>;
        readonly append?: ReadonlyArray<OrchestrationV2DomainEvent>;
        readonly replaceProviderSessionSequences?: ReadonlyArray<number>;
      }) {
        const now = yield* DateTime.now;
        const sessionEvents = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId: input.runtime.providerSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const events = [...sessionEvents, ...(input.append ?? [])];
        if (events.length === 0) return [];
        return yield* eventSink.write({
          events,
          ...(input.onlyIf === undefined ? {} : { onlyIf: input.onlyIf }),
          ...(input.replaceProviderSessionSequences?.length
            ? { replaceProviderSessionSequences: input.replaceProviderSessionSequences }
            : {}),
        });
      });

      const makeDetachEvent = Effect.fn("ProviderSessionManager.makeDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          readonly threadId: ThreadId;
          readonly reason?: string;
        }) {
          const now = yield* DateTime.now;
          return {
            id: yield* idAllocator.allocate.event({
              threadId: input.threadId,
              providerSessionId: input.runtime.providerSessionId,
            }),
            type: "provider-session.detached",
            threadId: input.threadId,
            driver: input.runtime.driver,
            providerInstanceId: input.runtime.instanceId,
            occurredAt: now,
            payload: {
              providerSessionId: input.runtime.providerSessionId,
              detachedAt: now,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            },
          } satisfies OrchestrationV2DomainEvent;
        },
      );

      const writeIdleDetachEvent = Effect.fn("ProviderSessionManager.writeIdleDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          readonly threadId: ThreadId;
        }) {
          yield* eventSink.write({
            events: [
              yield* makeDetachEvent({
                ...input,
                reason: "Idle thread unloaded from the shared provider session.",
              }),
            ],
          });
        },
      );

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const {
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...providerSession
        } = input.entry.runtime.providerSession;
        const payload: OrchestrationV2ProviderSession = {
          ...providerSession,
          status: releaseStatusFor(input.reason),
          ...(providerSession.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        // The scope close runs outside the open lock, so the id may have reopened meanwhile. The
        // projection keeps one status per session id: only the latest open records its release,
        // checked in the write transaction so a replacement's status cannot commit in between.
        const key = sessionKey(input.entry.runtime.providerSessionId);
        const isLatestOpen = Effect.sync(
          () => latestOpenGeneration.get(key) === input.entry.openGeneration,
        );
        const { attachedThreadIds, lastDetachedThreadId } = input.entry;
        // With every thread detached, the status still needs a thread to persist through;
        // detaching it again in the same write keeps live clients from re-adding the session.
        const viaDetached = attachedThreadIds.size === 0 && lastDetachedThreadId !== undefined;
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: viaDetached ? [lastDetachedThreadId] : attachedThreadIds,
          type: "provider-session.updated",
          payload,
          onlyIf: isLatestOpen,
          ...(viaDetached
            ? {
                append: [
                  yield* makeDetachEvent({
                    runtime: input.entry.runtime,
                    threadId: lastDetachedThreadId,
                  }),
                ],
              }
            : {}),
        });
        // Compare and clear in one step: a replacement may publish its generation if this fiber yields.
        yield* Effect.sync(() => {
          if (latestOpenGeneration.get(key) === input.entry.openGeneration) {
            latestOpenGeneration.delete(key);
          }
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            const sessionThreads = projection.providerThreads.filter(
              (providerThread) => providerThread.providerSessionId === providerSessionId,
            );
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of sessionThreads) {
              const noteLostWork =
                input.reason === "runtime_error" && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                driver: providerThread.driver,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        providerSessionId,
        providerThreadId,
        taskIds,
      }: ReleasedProviderThread) {
        if (taskIds.size === 0) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          );
          const tasks = providerThread?.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          if (providerThread === undefined || remaining.length === tasks.length) return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed) return;
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              (subagent.parked !== true && !isOrchestrationV2WorkActive(subagent.status)) ||
              DateTime.isGreaterThan(
                subagent.parked ? subagent.updatedAt : (subagent.startedAt ?? subagent.updatedAt),
                releasedAt,
              )
            ) {
              return false;
            }
            // Record and item are written together; a record without a live item lost its end.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.providerThreadId === providerThreadId;
          });
          if (cutOff.length === 0) return { subagents: [], turnItems, nodes: [] };
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: cutOff.map((subagent) => subagent.id),
          });
          // A parked worker's item is idle. Its parent-side node still identifies the owner.
          const owned = cutOff.filter(
            (subagent) =>
              !subagent.parked ||
              nodes.some(
                (node) => node.id === subagent.id && node.providerThreadId === providerThreadId,
              ),
          );
          return { subagents: owned, turnItems, nodes };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection: pending,
              subagentId: subagent.id,
              status: "interrupted",
              now,
              emitted: [],
              allocateEventId,
            });
            if (!subagent.parked && subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    projection: child,
                    status: "interrupted",
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedProviderThread,
            "threadId" | "providerSessionId" | "providerThreadId" | "lostTasks" | "lostItems"
          >,
        ) {
          const { threadId, providerSessionId, lostTasks, lostItems } = released;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              providerThreadId: released.providerThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const providerThreadId = awaitingProviderThreadId(item, runs);
              return work === undefined || providerThreadId == null
                ? []
                : [{ providerThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = latestStartedRun(runs, providerThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: run.id,
                cause: "provider_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) =>
        Effect.forEach(
          released,
          (providerThread) =>
            writeReleasedRosterEvents(providerThread).pipe(
              Effect.andThen(writeReleasedToolCallEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedSubagentEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedWorkNote(providerThread)),
            ),
          { discard: true },
        );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedProviderThreads, input.releasedAt),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(providerSessionId, writeReleaseRecords(input)),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          // oxlint-disable-next-line t3code/no-unbounded-retry -- release records must land or stale sessions and approvals stay; runs in the releaseRecordRetries fiber set until its scope closes
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown>;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  input.onlyIfIdleFiber !== undefined &&
                  (existing.busyTurns.size > 0 || existing.idleFiber !== input.onlyIfIdleFiber)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (own !== undefined &&
                    [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Set(
                      [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          if (outcome === "removed") {
            yield* Ref.update(activeSessionIdByThread, (current) => {
              let changed = false;
              const next = new Map(current);
              for (const [tid, sid] of current) {
                if (sid === candidate.runtime.providerSessionId) {
                  next.delete(tid);
                  changed = true;
                }
              }
              return changed ? next : current;
            });
          }
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown>;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly retireProcess?: boolean;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
        readonly preserveTeamEphemeralTokens?: boolean;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                Effect.gen(function* () {
                  // First, so a session opened while this one closes gets a new process.
                  if (input.retireProcess === true) {
                    yield* entry.runtime.retireProcess ?? Effect.void;
                  }
                  const detachedThread =
                    input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId };
                  const releasedProviderThreads = yield* readReleasedProviderThreads({
                    entry,
                    reason: input.reason,
                    ...detachedThread,
                  });
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  const afterDrain = Effect.forEach(
                    releasedProviderThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(logReleaseFailure(input.providerSessionId));
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const closeExit = yield* closeScopeWithin(entry.scope, {
                    providerSessionId: input.providerSessionId,
                    reason: input.reason,
                  });
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedProviderThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(writeReleaseRecords(records));
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }).pipe(
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: {
                      provider: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                // Revoke recorded credentials after process death, except those held by live replacements.
                Ref.get(sessions).pipe(
                  Effect.flatMap((current) =>
                    Effect.forEach(
                      entry.mcpCredentialIdByThread,
                      ([threadId, mcpCredentialId]) => {
                        // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                        const heldElsewhere =
                          isMcpCredentialReserved(threadId, mcpCredentialId) ||
                          Array.from(current.values()).some(
                            (other) =>
                              other !== entry &&
                              (other.attachedThreadIds.has(threadId) ||
                                other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                          );
                        return heldElsewhere
                          ? Effect.void
                          : clearMcpSession(threadId, mcpCredentialId);
                      },
                      { discard: true },
                    ).pipe(Effect.andThen(entry.revokeTeamCredentials)),
                  ),
                ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly idleFiber: Fiber.Fiber<unknown, unknown>;
        }): Effect.fn.Return<void | "retry"> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleFiber !== input.idleFiber
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingRuntimeWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          const runtimeProcessBound =
            hasPendingRuntimeWork && probedRuntime.backgroundTasksEndWithProcess === true;
          // Closing a session stops its agent scope and descendant tracker, which would kill a
          // dev server the agent started while its thread is still active.
          const hasListeningAgentServer = runtimeProcessBound
            ? false
            : yield* hasListeningAgentServerFor(processThreadIds(entry));
          const hasPendingWork =
            hasPendingRuntimeWork ||
            hasListeningAgentServer ||
            // Releasing the session drops its background copies, while preparing and once ready.
            (yield* Ref.get(entry.preparingCompactions)) > 0 ||
            (yield* Ref.get(entry.readyCompactions)).size > 0 ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            );
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            // Closing the process would kill work that ends with it, so only cap pins it would survive.
            const processBound = runtimeProcessBound || hasListeningAgentServer;
            if (processBound || now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleFiber !== input.idleFiber ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
                ...(hasListeningAgentServer ? { listeningAgentServer: true } : {}),
              });
              return "retry";
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([providerThreadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleFiber atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleFiber: input.idleFiber,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
            // The session has left the live map, so a Stop here would leave its process running.
            Effect.uninterruptible,
          );
        },
      );

      // An open connection dies when its network is gone, or when a tunnel (an interface without a
      // hardware address) takes over or ends. It usually lives on between two network cards.
      // A sandbox can forbid the list, and then no connection counts as dead.
      const areOnNetworkCards = (...addresses: ReadonlyArray<string | undefined>) =>
        Effect.sync(() => {
          const entries = Object.values(networkInterfaces()).flat();
          const cards = entries.filter((entry) => entry?.mac !== "00:00:00:00:00:00");
          return addresses.every((address) => cards.some((card) => card?.address === address));
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));

      // After a network change an agent waits minutes for an answer on its dead connection. This runs
      // the idle release now, with its guards for background work and dev servers. The timer it
      // overtakes may be releasing already, so it is left to find its work done.
      const dropIdleConnection = Effect.fn("ProviderSessionManager.dropIdleConnection")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
      ) {
        const { providerSessionId } = entry.runtime;
        if (!entry.supportsMultipleProviderThreads && entry.idleFiber !== null) {
          yield* releaseIfStillIdle({ providerSessionId, idleFiber: entry.idleFiber });
        }
        for (const [providerThreadId, { threadId: owner, generation }] of entry.idleThreadUnloads) {
          if (owner !== threadId) continue;
          yield* unloadIdleThread({ providerSessionId, threadId, providerThreadId, generation });
        }
      });

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress is never cut off; only work that outlives the process
      // and went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        // A pending update can skip the timer. Register the checking fiber before it can release.
        yield* Effect.gen(function* () {
          const idleFiber = yield* Effect.fiber;
          const previous = yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (latestEntry?.runtime !== entry.runtime || latestEntry.busyTurns.size > 0) {
              return [undefined, latest] as const;
            }
            const updated = new Map(latest);
            updated.set(key, {
              ...latestEntry,
              idleFiber,
              ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
            });
            return [latestEntry.idleFiber, updated] as const;
          });
          if (previous === undefined) return;
          yield* cancelIdleFiber(previous);
          yield* checkWhenIdle(
            entry.runtime,
            releaseIfStillIdle({ providerSessionId, idleFiber }),
            undefined,
            entry.requestIdleRelease,
          );
        }).pipe(Effect.forkIn(layerScope, { startImmediately: true }));
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            // Clearing the idle fiber keeps a pending idle release from removing the session
            // while the attach yields; ensureThreadAttached schedules a fresh one when done.
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
              idleFiber: null,
            });
            return [
              {
                runtime: entry.runtime,
                idleFiber: entry.idleFiber,
                teamProtected: entry.teamProtected,
              },
              updated,
            ] as const;
          }),
        );

      const detachBrokerThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        Option.isSome(teamGitHubBrokerOption)
          ? teamGitHubBrokerOption.value
              .detachThreadFromSessionChannel({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
              })
              .pipe(Effect.ignore)
          : Effect.void;

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly switchingToPrivate?: boolean;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return [false, current] as const;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const actingMemberIdByThread = new Map(entry.actingMemberIdByThread);
          actingMemberIdByThread.delete(input.threadId);
          const teamAutomationKeyByThread = new Map(entry.teamAutomationKeyByThread);
          teamAutomationKeyByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            ...(input.switchingToPrivate
              ? {
                  supersededByPrivateTurn: new Set([
                    ...(entry.supersededByPrivateTurn ?? []),
                    input.threadId,
                  ]),
                }
              : {}),
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
            actingMemberIdByThread,
            teamAutomationKeyByThread,
          });
          return [true, updated] as const;
        }).pipe(
          Effect.flatMap((removed) => (removed ? detachBrokerThread(input) : Effect.void)),
          Effect.uninterruptible,
        );

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const updated = new Map(current);
          updated.set(key, { ...entry, loadedProviderThreadKeyByThread });
          return updated;
        });

      const ensureThreadAttached = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        readonly actingMemberId?: TeamMemberId | null;
        readonly teamAutomation?: McpTeamAutomationPrincipal | null;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          let idleFiberCleared = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((result) =>
                Effect.sync(() => {
                  attachedTo = result?.runtime;
                  idleFiberCleared = result?.idleFiber != null;
                }),
              ),
              Effect.uninterruptible,
            );
            if (attached !== undefined) {
              yield* cancelIdleFiber(attached.idleFiber);
              if (Option.isSome(teamGitHubBrokerOption)) {
                yield* teamGitHubBrokerOption.value
                  .attachThreadToSessionChannel({
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                  })
                  .pipe(Effect.ignore);
              }
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.providerInstanceId,
                attached.teamProtected,
                input.actingMemberId,
                input.teamAutomation,
              );
              preparedForCleanup = prepared;
              const nextAutomationKey = teamAutomationPrincipalKey(input.teamAutomation);
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                const recorded = yield* Ref.modify(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                    return [false, current] as const;
                  }
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const actingMemberIdByThread = new Map(entry.actingMemberIdByThread);
                  actingMemberIdByThread.set(input.threadId, input.actingMemberId ?? null);
                  const teamAutomationKeyByThread = new Map(entry.teamAutomationKeyByThread);
                  teamAutomationKeyByThread.set(input.threadId, nextAutomationKey);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...entry,
                    mcpCredentialIdByThread,
                    actingMemberIdByThread,
                    teamAutomationKeyByThread,
                  });
                  return [true, updated] as const;
                });
                // Detached while preparing: its detach found no credential to end, so this does.
                if (!recorded && Option.isSome(mcpGateway)) {
                  yield* mcpGateway.value.revokeCredential(mcpCredentialId);
                }
              } else {
                yield* Ref.update(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined) return current;
                  const actingMemberIdByThread = new Map(entry.actingMemberIdByThread);
                  actingMemberIdByThread.set(input.threadId, input.actingMemberId ?? null);
                  const teamAutomationKeyByThread = new Map(entry.teamAutomationKeyByThread);
                  teamAutomationKeyByThread.set(input.threadId, nextAutomationKey);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...entry,
                    actingMemberIdByThread,
                    teamAutomationKeyByThread,
                  });
                  return updated;
                });
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry !== undefined) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        if (preparedForCleanup === undefined) return Effect.void;
                        const { issued, mcpCredentialId } = preparedForCleanup;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) => {
                            const heldElsewhere =
                              (mcpCredentialId !== undefined &&
                                isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                              Array.from(current.values()).some(
                                (other) =>
                                  other.runtime !== attachedRuntime &&
                                  (other.attachedThreadIds.has(input.threadId) ||
                                    (mcpCredentialId !== undefined &&
                                      other.mcpCredentialIdByThread.get(input.threadId) ===
                                        mcpCredentialId)),
                              );
                            if (heldElsewhere) return Effect.void;
                            if (issued) return clearMcpSession(input.threadId, mcpCredentialId);
                            // A reused credential stays for the processes holding it, but the
                            // gateway route this attempt restored ends: the provider kept running
                            // could otherwise reach upstream servers for a thread it no longer has.
                            return mcpCredentialId !== undefined && Option.isSome(mcpGateway)
                              ? mcpGateway.value.revokeCredential(mcpCredentialId)
                              : Effect.void;
                          }),
                        );
                      }),
                    ),
                  ),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                idleFiberCleared
                  ? scheduleIdleRelease(input.providerSessionId).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const matched = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [false, current] as const;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(busyTurnKey(providerThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return [true, updated] as const;
            });
            if (!matched) return;
            yield* scheduleIdleReleaseInternal(providerSessionId);
            yield* scheduleThreadUnload(providerSessionId, providerThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(providerThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(providerThreadId);
          else idleThreadUnloads.set(providerThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      // Never repeats, so a timer of an earlier load cannot unload a later one.
      let unloadGeneration = 0;

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.providerThread.id,
            () => ({
              threadId: input.threadId,
              providerThread: input.providerThread,
              generation: ++unloadGeneration,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const pending = entry.idleThreadUnloads.get(providerThreadId);
          if (pending === undefined) return;
          const generation = ++unloadGeneration;
          const fiber = yield* checkWhenIdle(
            entry.runtime,
            unloadIdleThread({
              providerSessionId,
              threadId: pending.threadId,
              providerThreadId,
              generation,
            }),
            providerThreadId,
          ).pipe(Effect.forkIn(entry.scope));
          const previous = yield* updateIdleThreadUnload(
            providerSessionId,
            providerThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // terminal one is archived once its delivery is settled or disposed.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            (task.status !== "completed" &&
              task.status !== "failed" &&
              task.status !== "cancelled" &&
              task.status !== "interrupted")
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" || delivery === "disposed"
            ? "ready"
            : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      // The projection includes native children owned by other app threads;
      // lock each owner so an attached child stays loaded and later attaches wait.
      const unloadUnattachedProviderThreads = Effect.fn(
        "ProviderSessionManager.unloadUnattachedProviderThreads",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly unloadThread: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
        readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
        /** Unloading kills background terminals, so a handoff keeps a busy child loaded. */
        readonly keepWithPendingWork: boolean;
      }) {
        const unloadThread = input.unloadThread;
        if (unloadThread === undefined) return;
        const key = sessionKey(input.providerSessionId);
        for (const providerThread of input.providerThreads) {
          if (providerThread.nativeThreadRef === null) continue;
          const ownerThreadId = providerThread.appThreadId ?? input.threadId;
          yield* threadAttachment.withLock(
            threadAttachmentKey({
              providerSessionId: input.providerSessionId,
              threadId: ownerThreadId,
            }),
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(key);
              if (entry?.runtime !== input.runtime || entry.attachedThreadIds.has(ownerThreadId)) {
                return;
              }
              if (
                input.keepWithPendingWork &&
                (providerThread.ownerNodeId !== null || ownerThreadId !== input.threadId) &&
                entry.runtime.hasPendingBackgroundWorkForThread !== undefined &&
                (yield* entry.runtime
                  .hasPendingBackgroundWorkForThread(providerThread)
                  .pipe(Effect.orElseSucceed(() => true)))
              ) {
                return;
              }
              // An unattached child has no idle unload of its own, so archive a delivered one here.
              const archive = (yield* delegatedChildArchive(ownerThreadId)) === "ready";
              // Every parent detach walks every child it ever had; an archived one is done.
              if (archive && entry.runtime.isThreadArchived?.(providerThread) === true) return;
              const unload = (archiveThread: boolean) =>
                unloadThread({ providerThread, archive: archiveThread }).pipe(
                  Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                );
              yield* unload(archive).pipe(
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.detach-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: ownerThreadId,
                        providerThreadId: providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
                ),
              );
            }),
          );
        }
      });

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
        }): Effect.fn.Return<void | "retry"> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work or a dev server loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (
                hasPendingWork ||
                (input.archiveOnly !== true &&
                  (yield* hasListeningAgentServerFor(new Set([input.threadId]))))
              ) {
                return "retry" as const;
              }
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return "retry" as const;
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.providerThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.providerThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedProviderThreadKeyByThread.get(input.threadId),
                    pending.providerThread,
                  );
                  const loadedProviderThreadKeyByThread = new Map(
                    latest.loadedProviderThreadKeyByThread,
                  );
                  if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedProviderThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.andThen(() =>
                  Ref.modify(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) {
                      return [false, current] as const;
                    }
                    // Session updates go to every attached thread, so a shared process that kept
                    // its finished threads attached wrote each update once per thread ever run.
                    const detach =
                      latest.supportsMultipleProviderThreads &&
                      !latest.loadedProviderThreadKeyByThread.has(input.threadId) &&
                      ![...latest.idleThreadUnloads.values()].some(
                        (other) => other.threadId === input.threadId,
                      );
                    const attachedThreadIds = new Set(latest.attachedThreadIds);
                    if (detach) attachedThreadIds.delete(input.threadId);
                    if (detach) latest.internetAddressByThread.delete(input.threadId);
                    return [
                      detach,
                      new Map(current).set(key, {
                        ...latest,
                        attachedThreadIds,
                        ...(detach ? { lastDetachedThreadId: input.threadId } : {}),
                      }),
                    ] as const;
                  }).pipe(
                    Effect.tap((detached) => (detached ? detachBrokerThread(input) : Effect.void)),
                    Effect.uninterruptible,
                  ),
                ),
                Effect.flatMap((detached) =>
                  detached
                    ? writeIdleDetachEvent({
                        runtime: entry.runtime,
                        threadId: input.threadId,
                      })
                    : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Native subagent threads hold their own MCP servers until unloaded; outside the
          // lock because each child's owner lock is taken in turn.
          if (outcome === "unloaded" && input.archiveOnly !== true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            const projection = yield* Effect.option(
              projectionStore.getThreadRecords(input.threadId, ["providerThreads"]),
            );
            if (entry?.supportsMultipleProviderThreads === true && Option.isSome(projection)) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: entry.runtime,
                unloadThread: entry.exposedRuntime.unloadThread,
                providerThreads: projection.value.providerThreads.filter(
                  (providerThread) =>
                    providerThread.providerSessionId === input.providerSessionId &&
                    (providerThread.appThreadId ?? input.threadId) !== input.threadId,
                ),
                keepWithPendingWork: true,
              });
            }
          }
          if (outcome === "retry") return "retry";
        },
      );

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: LiveSessionEntry["eventSubscribers"],
          accept?: SessionSubscriber["accept"],
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterEventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, { queue, accept });
            return updated;
          });
          const close = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
                : Effect.void,
            ),
            // Detached so the consumer's run failure is not ordered behind release cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined ? Effect.void : FiberSet.run(releaseCleanups, cleanup);
              }),
            ),
          );
          const events = Stream.fromQueue(queue).pipe(
            Stream.mapEffect((signal) =>
              signal.type === "event"
                ? Effect.succeed(signal.event)
                : Effect.failCause(signal.cause),
            ),
            Stream.ensuring(close),
          );
          return { events, close } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        eventSubscribers: LiveSessionEntry["eventSubscribers"],
        preparingCompactions: LiveSessionEntry["preparingCompactions"],
        readyCompactions: LiveSessionEntry["readyCompactions"],
      ): ProviderAdapter.ProviderAdapterSessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const prepareCompaction = runtime.prepareCompaction;
        const applyPreparedCompaction = runtime.applyPreparedCompaction;
        const discardPreparedCompaction = runtime.discardPreparedCompaction;
        const releaseReadyCompaction = (
          prepared: ProviderAdapter.ProviderAdapterPreparedCompaction,
        ) =>
          Ref.update(readyCompactions, (ready) => {
            const next = new Set(ready);
            next.delete(prepared.nativeThreadId);
            return next;
          });
        const subscribeEvents = (accept?: SessionSubscriber["accept"]) =>
          makeEventSubscription(eventSubscribers, accept);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // A start, continuation or compaction keeps the session busy until its turn.terminal.
        const busyTurn = <E>(
          input: Pick<
            ProviderAdapter.ProviderAdapterTurnInput,
            "threadId" | "providerThread" | "runOrdinal" | "runId"
          >,
          run: () => Effect.Effect<void, E>,
        ) =>
          observeActivity(
            providerSessionId,
            ensureThreadAttached({
              providerSessionId,
              threadId: input.threadId,
              providerInstanceId: runtime.instanceId,
            }),
          ).pipe(
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                      providerSessionId,
                      cause,
                    }).pipe(Effect.as(true)),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            cause: "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                run,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(
                          providerSessionId,
                          input.providerThread.id,
                          input.runOrdinal,
                          runtime,
                        ),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetProviderThreadLoaded({
                            providerSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
          );
        return {
          ...runtime,
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents().pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.ensureThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                }),
              ),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded ? Effect.succeed(input.providerThread) : runtime.resumeThread(input),
              ),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            );
          },
          forkThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.targetThreadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.forkThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            ),
          startTurn: (input) =>
            busyTurn(input, () =>
              prepareTextCache(input.message.attachments).pipe(
                Effect.andThen(agentFeedbackMode),
                Effect.flatMap((agentFeedback) => runtime.startTurn({ ...input, agentFeedback })),
                turnMetrics("send", input.modelSelection.model),
              ),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                  busyTurn(input, () =>
                    agentFeedbackMode.pipe(
                      Effect.flatMap((agentFeedback) =>
                        runtime.resumeTurn!({ ...input, agentFeedback }),
                      ),
                      turnMetrics("resume", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (input: ProviderAdapter.ProviderAdapterTurnInput) =>
                  busyTurn(input, () =>
                    agentFeedbackMode.pipe(
                      Effect.flatMap((agentFeedback) =>
                        runtime.compactThread!({ ...input, agentFeedback }),
                      ),
                      turnMetrics("compact", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: (input) =>
                  Effect.acquireUseRelease(
                    Ref.update(preparingCompactions, (count) => count + 1),
                    () =>
                      prepareCompaction(input).pipe(
                        // Only an applied or discarded copy says it is done. Pi's extension takes its copy unseen.
                        Effect.tap((prepared) =>
                          prepared === null || applyPreparedCompaction === undefined
                            ? Effect.void
                            : Ref.update(readyCompactions, (ready) =>
                                new Set(ready).add(prepared.nativeThreadId),
                              ),
                        ),
                      ),
                    () => Ref.update(preparingCompactions, (count) => count - 1),
                  ),
              }),
          ...(applyPreparedCompaction === undefined
            ? {}
            : {
                applyPreparedCompaction: (input) =>
                  applyPreparedCompaction(input).pipe(
                    Effect.ensuring(releaseReadyCompaction(input.prepared)),
                  ),
              }),
          ...(discardPreparedCompaction === undefined
            ? {}
            : {
                discardPreparedCompaction: (prepared) =>
                  discardPreparedCompaction(prepared).pipe(
                    Effect.ensuring(releaseReadyCompaction(prepared)),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(prepareTextCache(input.message.attachments)),
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_session.updated" }
          >,
          replaceByThread?: ReadonlyMap<ThreadId, number>,
        ) {
          const key = sessionKey(entry.runtime.providerSessionId);
          const current = (yield* Ref.get(sessions)).get(key);
          if (current?.runtime !== entry.runtime) return [];
          const replaceProviderSessionSequences = [...current.attachedThreadIds].flatMap((id) => {
            const seq = replaceByThread?.get(id);
            return seq === undefined ? [] : [seq];
          });
          return yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
            onlyIf: Ref.get(sessions).pipe(
              Effect.map((m) => m.get(key)?.runtime === entry.runtime),
            ),
            replaceProviderSessionSequences,
          });
        },
        (effect, entry) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterEvent) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ providerThread, providerTurnId: item.providerTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  ProviderAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-timed-out", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterEvent,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterEvent;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      // Reuse idle rescheduling only once pinned so high-rate foreground deltas never churn timers.
      const refreshPinnedIdle = (entry: LiveSessionEntry) =>
        Ref.get(sessions).pipe(
          Effect.flatMap((current) => {
            const currentEntry = current.get(sessionKey(entry.runtime.providerSessionId));
            if (currentEntry?.runtime !== entry.runtime || currentEntry.pinnedSinceMs === null) {
              return Effect.void;
            }
            return observeActivity(
              entry.runtime.providerSessionId,
              touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
            );
          }),
        );

      const makeSessionUpdatePersister = (
        entry: LiveSessionEntry,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        const lock = Semaphore.makeUnsafe(1);
        let lastPersisted = initialPersisted;
        let lastExtensionAt: number | null = null;
        let pendingExtension: Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "provider_session.updated" }
        > | null = null;
        let flushFiber: Fiber.Fiber<void> | null = null;
        const replacedSeqs = new Map<ThreadId, number>();
        const cancel = Effect.suspend(() => {
          const fiber = flushFiber;
          flushFiber = null;
          return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);
        });
        const commit = Effect.fnUntraced(function* (
          event: NonNullable<typeof pendingExtension>,
          extensionOnly: boolean,
        ) {
          const committed = yield* persistProviderSessionUpdate(entry, event, replacedSeqs);
          if (committed.length === 0) return;
          lastPersisted = event.providerSession;
          for (const stored of committed) {
            if (extensionOnly) replacedSeqs.set(stored.event.threadId, stored.sequence);
            else replacedSeqs.delete(stored.event.threadId);
          }
          if (extensionOnly) lastExtensionAt = yield* Clock.currentTimeMillis;
        });
        const flush = lock.withPermit(
          Effect.gen(function* () {
            flushFiber = null;
            const next = pendingExtension;
            pendingExtension = null;
            if (
              next &&
              !NodeUtil.isDeepStrictEqual(
                lastPersisted.extensionStatuses ?? [],
                next.providerSession.extensionStatuses ?? [],
              )
            )
              yield* commit(next, true);
          }),
        );
        const persist = (event: NonNullable<typeof pendingExtension>) =>
          lock.withPermit(
            Effect.gen(function* () {
              const extensionOnly = sameSessionExceptExtensionStatuses(
                lastPersisted,
                event.providerSession,
              );
              if (
                extensionOnly &&
                NodeUtil.isDeepStrictEqual(
                  lastPersisted.extensionStatuses ?? [],
                  event.providerSession.extensionStatuses ?? [],
                )
              ) {
                pendingExtension = null;
                return yield* cancel;
              }
              const nowMs = extensionOnly ? yield* Clock.currentTimeMillis : 0;
              const remaining =
                !extensionOnly || lastExtensionAt === null
                  ? 0
                  : EXTENSION_STATUS_PERSIST_INTERVAL_MS - (nowMs - lastExtensionAt);
              if (remaining <= 0) {
                pendingExtension = null;
                yield* cancel;
                return yield* commit(event, extensionOnly);
              }
              pendingExtension = event;
              if (flushFiber === null) {
                flushFiber = yield* Effect.sleep(Duration.millis(remaining)).pipe(
                  Effect.andThen(flush),
                  Effect.forkIn(layerScope),
                );
              }
            }),
          );
        return { persist, cancel };
      };

      const startEventPump = (
        entry: LiveSessionEntry,
        sessionClosed: Deferred.Deferred<void>,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        const sessionUpdates = makeSessionUpdatePersister(entry, initialPersisted);
        return entry.runtime.events.pipe(
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return refreshPinnedIdle(entry).pipe(
                Effect.andThen(commandOutput.append(nativeEvent)),
              );
            }
            // A query process can exit under a live session, after the run's last event.
            if (nativeEvent.type === "background_work.lost") {
              return writeReleasedWorkNote({
                threadId: nativeEvent.threadId,
                providerSessionId: entry.runtime.providerSessionId,
                providerThreadId: nativeEvent.providerThreadId,
                lostTasks: nativeEvent.tasks,
                lostItems: [],
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: entry.runtime.driver,
                      providerSessionId: entry.runtime.providerSessionId,
                      raisedByT3: true,
                      cause,
                    }),
                ),
              );
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                if (nativeEvent.text === "") return next;
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = tracked.event;
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput.finish({
                    threadId: event.turnItem.threadId,
                    itemId: event.turnItem.id,
                  })
                : Effect.void;
            // Metadata can change while idle without extending the runtime's lifetime.
            const metadataOnly =
              event.type === "provider_session.updated" &&
              event.providerSession.status === lastSessionStatus;
            if (event.type === "provider_session.updated") {
              lastSessionStatus = event.providerSession.status;
              if (lastSessionStatus === "stopped") stoppedByProvider = true;
            }
            return armRetryStall.pipe(
              Effect.andThen(
                event.type === "provider_session.updated"
                  ? sessionUpdates.persist(event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.status === "error"
                  ) {
                    const threadId = event.providerThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.providerSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedProviderThreadKeyByThread = new Map(
                        latest.loadedProviderThreadKeyByThread,
                      );
                      loadedProviderThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedProviderThreadKeyByThread,
                      });
                    });
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "provider_thread.updated" ||
                          event.type === "subagent.updated" ||
                          (event.type === "turn_item.updated" && event.sessionScoped === true)) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* providerEventIngestor
                        .ingestNormalized({
                          providerSessionId: entry.runtime.providerSessionId,
                          providerInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                providerSessionId: entry.runtime.providerSessionId,
                                raisedByT3: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                  } else {
                    yield* publishToSubscribers(entry.eventSubscribers, event);
                  }
                  yield* releaseLiveOutput;
                  if (nativeEvent.type === "turn_item.updated") {
                    entry.runtime.onTurnItemDelivered?.(nativeEvent.turnItem);
                  }
                }),
              ),
              // A waiting update can release the session immediately when activity reschedules it.
              Effect.andThen(
                observeActivity(
                  entry.runtime.providerSessionId,
                  event.type === "turn.terminal"
                    ? markIdle(
                        entry.runtime.providerSessionId,
                        event.providerThreadId,
                        event.runOrdinal,
                        entry.runtime,
                      )
                    : metadataOnly
                      ? Effect.void
                      : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
                ),
              ),
            );
          }),
          Effect.ensuring(sessionUpdates.cancel),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // A reconfigured instance stops its processes; a cached session on it would fail every turn.
      const releaseWhenRetired = Effect.fn("ProviderSessionManager.releaseWhenRetired")(function* (
        entry: LiveSessionEntry,
        retired: Effect.Effect<void>,
        sessionClosed: Deferred.Deferred<void>,
      ) {
        const providerSessionId = entry.runtime.providerSessionId;
        const key = sessionKey(providerSessionId);
        yield* Effect.raceFirst(
          retired.pipe(Effect.as(true)),
          Deferred.await(sessionClosed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((isRetired) =>
            !isRetired || shutdownSignal.received
              ? Effect.void
              : releaseEntry({
                  providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${entry.runtime.instanceId} was reconfigured.`,
                  // A replacement opened under the same id belongs to the new instance.
                  keepIf: Ref.get(sessions).pipe(
                    Effect.map((current) => current.get(key)?.runtime !== entry.runtime),
                  ),
                }).pipe(logReleaseFailure(providerSessionId)),
          ),
          Effect.forkIn(layerScope),
        );
      });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      const checkDriver = (
        input: {
          readonly providerSessionId: ProviderSessionId;
          readonly instanceId: ProviderInstanceId;
          readonly expectedDriver?: ProviderDriverKind | undefined;
        },
        driver: ProviderDriverKind,
      ) =>
        input.expectedDriver !== undefined && input.expectedDriver !== driver
          ? new ProviderSessionOpenError({
              instanceId: input.instanceId,
              providerSessionId: input.providerSessionId,
              cause:
                "This thread belongs to a different provider integration. Choose another provider to continue.",
            })
          : Effect.void;
      const lookupAdapter = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly instanceId: ProviderInstanceId;
      }) =>
        registry.get(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSessionOpenError({
                instanceId: input.instanceId,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );

      if (Option.isSome(teamMemberCodexOption)) {
        yield* teamMemberCodexOption.value.subscribeAuthInvalidations().pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              const snapshot = yield* Ref.get(sessions);
              const matchingIds: Array<ProviderSessionId> = [];
              for (const entry of snapshot.values()) {
                if (!isTeamMemberCodexInstanceId(entry.runtime.instanceId, event.teamId)) {
                  continue;
                }
                const matchesPrincipal =
                  event.memberId === "*" ||
                  (event.memberId === null && entry.usesSharedTeamSeatProfile) ||
                  (event.memberId !== null &&
                    (entry.ownerActingMemberId === event.memberId ||
                      [...entry.actingMemberIdByThread.values()].includes(event.memberId)));
                if (matchesPrincipal) {
                  matchingIds.push(entry.runtime.providerSessionId);
                }
              }
              for (const id of matchingIds) {
                yield* releaseEntry({
                  providerSessionId: id,
                  reason: "manual_shutdown",
                  detail:
                    "Codex credentials changed or were disconnected; terminating warm provider session.",
                }).pipe(logReleaseFailure(id));
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
        );
      }

      if (Option.isSome(teamAntigravitySeatOption)) {
        yield* teamAntigravitySeatOption.value.streamInvalidations.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              const snapshot = yield* Ref.get(sessions);
              const matchingIds: Array<ProviderSessionId> = [];
              for (const entry of snapshot.values()) {
                if (!isTeamAntigravitySeatInstanceId(entry.runtime.instanceId, event.teamId)) {
                  continue;
                }
                const matchesPrincipal =
                  event.memberId === "*" ||
                  (event.memberId === null && entry.usesSharedTeamSeatProfile) ||
                  (event.memberId !== null &&
                    (entry.ownerActingMemberId === event.memberId ||
                      [...entry.actingMemberIdByThread.values()].includes(event.memberId)));
                if (matchesPrincipal) {
                  matchingIds.push(entry.runtime.providerSessionId);
                }
              }
              for (const id of matchingIds) {
                yield* releaseEntry({
                  providerSessionId: id,
                  reason: "manual_shutdown",
                  detail:
                    "Antigravity seat credentials changed or were disconnected; terminating warm provider session.",
                }).pipe(logReleaseFailure(id));
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
        );
      }

      return ProviderSessionManagerV2.of({
        shutdown,
        checkCompatible: Effect.fn("ProviderSessionManagerV2.checkCompatible")(function* (input) {
          const effectiveSessionId =
            input.threadId === undefined
              ? input.providerSessionId
              : resolveThreadSessionId(
                  yield* Ref.get(activeSessionIdByThread),
                  input.providerSessionId,
                  input.threadId,
                );
          const live = (yield* Ref.get(sessions)).get(sessionKey(effectiveSessionId));
          yield* checkDriver(input, live?.runtime.driver ?? (yield* lookupAdapter(input)).driver);
        }),
        open: (input) => {
          const baseSessionId = canonicalBaseSessionId(input.providerSessionId);
          return sessionOpen.withLock(
            baseSessionId,
            Effect.gen(function* () {
              if (teamHubOnly || (yield* isTeamHubOnlyServer)) {
                return yield* new ProviderSessionOpenError({
                  instanceId: input.modelSelection.instanceId,
                  providerSessionId: input.providerSessionId,
                  cause: new TeamHubOnlyExecutionRefusedError({
                    operation: "agent",
                    message: TEAM_HUB_ONLY_AGENT_ERROR_MESSAGE,
                  }),
                });
              }
              if (teamBwrapSandbox && !processSandbox.enabled) {
                return yield* new ProviderSessionOpenError({
                  instanceId: input.modelSelection.instanceId,
                  providerSessionId: input.providerSessionId,
                  cause: new BwrapSandboxUnavailableError({
                    reason: "probe_failed",
                    hint: "--team-bwrap-sandbox is enabled but no active bwrap ProcessSandbox service is provided.",
                  }),
                });
              }
              if ((yield* isPersonalTeamServer) && Option.isSome(teamServiceOption))
                yield* teamServiceOption.value
                  .assertActorCanExecuteLocally({
                    kind: "member",
                    memberId: input.actingMemberId ?? null,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  );
              const openScope = yield* Effect.scope;
              const holdOpen = ({ openScopes }: LiveSessionEntry) =>
                Effect.acquireRelease(
                  Effect.sync(() => openScopes.add(openScope)),
                  () => Effect.sync(() => openScopes.delete(openScope)),
                );
              const cwd = input.runtimePolicy.cwd;
              if ((teamBwrapSandbox || processSandbox.enabled) && cwd === null) {
                return yield* new ProviderSessionOpenError({
                  instanceId: input.modelSelection.instanceId,
                  providerSessionId: input.providerSessionId,
                  cause: new BwrapSandboxUnavailableError({
                    reason: "probe_failed",
                    hint: "Sandboxed agent sessions under --team-bwrap-sandbox require an explicit workspace cwd.",
                  }),
                });
              }
              if (cwd !== null) {
                const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                );
                if (!workspaceIsDirectory) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId: input.threadId,
                    cwd,
                  });
                }
              }
              const previousSessionId =
                (yield* Ref.get(activeSessionIdByThread)).get(input.threadId) ??
                input.providerSessionId;
              // Recycle warm provider sessions whenever the acting team member changes between turns
              // so the child process restarts with a rotated MCP token bound to the new author.
              const liveAfterLinks = (yield* Ref.get(sessions)).get(sessionKey(previousSessionId));
              const teamConfiguredForSession =
                Option.isSome(teamServiceOption) &&
                (yield* teamServiceOption.value.isTeamConfigured());
              const teamProtected =
                teamConfiguredForSession ||
                input.runtimePolicy.teamProtected === true ||
                input.actingMemberId != null ||
                input.teamAutomation != null ||
                isTeamProviderInstanceId(input.modelSelection.instanceId) ||
                input.teamGitHubRemoteContext !== undefined ||
                input.runnerProviderProxyToken !== undefined ||
                teamBwrapSandbox ||
                processSandbox.enabled;
              const nextAuthor = input.actingMemberId ?? null;
              const nextAutomationKey = teamAutomationPrincipalKey(input.teamAutomation);
              const hasExplicitTeamPrincipal =
                input.actingMemberId !== undefined ||
                input.teamAutomation !== undefined ||
                teamConfiguredForSession;
              const nextRemoteIdentityKey = input.teamGitHubRemoteContext?.identityKey ?? null;
              const currentGitHubGen =
                teamConfiguredForSession && Option.isSome(teamGitHubBrokerOption)
                  ? yield* teamGitHubBrokerOption.value
                      .getCredentialGeneration({
                        authorKind: nextAuthor !== null ? "member" : "team_automation",
                        authorMemberId: nextAuthor,
                      })
                      .pipe(Effect.orElseSucceed(() => 0))
                  : 0;
              const isStaleGitHubSession = Effect.fn("ProviderSessionManager.isStaleGitHubSession")(
                function* (
                  candidateSessionId: ProviderSessionId,
                  candidateEntry: LiveSessionEntry,
                ) {
                  if (
                    candidateEntry.teamProtected !== teamProtected ||
                    candidateEntry.remoteGitHubIdentityKey !== nextRemoteIdentityKey
                  ) {
                    return true;
                  }
                  if (teamConfiguredForSession && Option.isSome(teamGitHubBrokerOption)) {
                    const sessionGen = yield* teamGitHubBrokerOption.value
                      .getSessionCredentialGeneration(candidateSessionId)
                      .pipe(Effect.orElseSucceed(() => null));
                    if (sessionGen !== null && sessionGen !== currentGitHubGen) {
                      return true;
                    }
                  }
                  return false;
                },
              );
              // Once a private turn has advanced the native thread, the shared runtime's
              // loaded copy is stale. Keep subsequent turns on the private runtime.
              const wasIsolated =
                liveAfterLinks?.attachedThreadIds.has(input.threadId) === true &&
                previousSessionId.includes(SANDBOX_THREAD_SESSION_SEPARATOR);
              const isolateThread =
                teamBwrapSandbox ||
                processSandbox.enabled ||
                input.isolateThread === true ||
                wasIsolated;
              if (liveAfterLinks !== undefined) {
                const previousAuthor = liveAfterLinks.actingMemberIdByThread.get(input.threadId);
                const previousAutomationKey = liveAfterLinks.teamAutomationKeyByThread.get(
                  input.threadId,
                );
                const authorSwitched =
                  hasExplicitTeamPrincipal &&
                  ((previousAuthor !== undefined && previousAuthor !== nextAuthor) ||
                    (previousAutomationKey !== undefined &&
                      previousAutomationKey !== nextAutomationKey));
                const githubCredentialRotated = yield* isStaleGitHubSession(
                  previousSessionId,
                  liveAfterLinks,
                );
                const switchingToPrivate =
                  isolateThread &&
                  !wasIsolated &&
                  liveAfterLinks.attachedThreadIds.has(input.threadId);
                if (authorSwitched || githubCredentialRotated || switchingToPrivate) {
                  if (
                    (authorSwitched || githubCredentialRotated) &&
                    (!liveAfterLinks.supportsMultipleProviderThreads ||
                      (liveAfterLinks.busyTurns.size === 0 &&
                        liveAfterLinks.attachedThreadIds.size <= 1))
                  ) {
                    yield* releaseEntry({
                      providerSessionId: previousSessionId,
                      reason: "manual_shutdown",
                      detail: authorSwitched
                        ? "Turn author changed; recycling warm provider session with rotated MCP and GitHub credentials."
                        : "GitHub credential updated; recycling warm provider session.",
                      preserveTeamEphemeralTokens: true,
                    }).pipe(logReleaseFailure(previousSessionId));
                  } else {
                    const previousCredentialId = liveAfterLinks.mcpCredentialIdByThread.get(
                      input.threadId,
                    );
                    yield* removeThreadAttachment({
                      providerSessionId: previousSessionId,
                      threadId: input.threadId,
                      runtime: liveAfterLinks.runtime,
                      switchingToPrivate,
                    });
                    yield* Ref.update(activeSessionIdByThread, (current) => {
                      if (current.get(input.threadId) !== previousSessionId) return current;
                      const next = new Map(current);
                      next.delete(input.threadId);
                      return next;
                    });
                    yield* clearMcpSession(input.threadId, previousCredentialId);
                    // A finished turn can still own background terminals. Let idle release
                    // check their lifetime instead of terminating the process on a paste.
                    if (switchingToPrivate) yield* scheduleIdleRelease(previousSessionId);
                  }
                }
              }
              const currentSessions = yield* Ref.get(sessions);
              const baseEntry = currentSessions.get(sessionKey(baseSessionId));
              const hasOtherMember = (
                entry: LiveSessionEntry,
                member: TeamMemberId | null,
                automationKey: string | null,
              ) =>
                entry.ownerActingMemberId !== member ||
                entry.ownerTeamAutomationKey !== automationKey ||
                [...entry.actingMemberIdByThread.values()].some(
                  (existingMember) => existingMember !== member,
                ) ||
                [...entry.teamAutomationKeyByThread.values()].some(
                  (existingKey) => existingKey !== automationKey,
                );
              const principalSessionId =
                nextAuthor !== null
                  ? memberScopedSessionId(baseSessionId, nextAuthor)
                  : teamConfiguredForSession || nextAutomationKey !== null
                    ? automationScopedSessionId(baseSessionId, nextAutomationKey)
                    : undefined;
              const existingPrincipalEntry =
                principalSessionId === undefined
                  ? undefined
                  : currentSessions.get(sessionKey(principalSessionId));
              const baseOccupiedByOtherMember =
                hasExplicitTeamPrincipal &&
                baseEntry !== undefined &&
                hasOtherMember(baseEntry, nextAuthor, nextAutomationKey);
              const isMemberCodexSession = isTeamMemberCodexInstanceId(
                input.modelSelection.instanceId,
              );
              const isAntigravitySeatSession = isTeamAntigravitySeatInstanceId(
                input.modelSelection.instanceId,
              );
              // Isolate multi-thread sessions per thread when bwrap sandboxing is active (each
              // sandbox mounts strictly one thread's worktree), or by canonical base + principal
              // (member or team_automation) so author switches never collide with another principal.
              // Per-member Codex and Antigravity seat sessions ALWAYS isolate by principal so two members never share a profile process.
              const sharedSessionId =
                principalSessionId !== undefined &&
                (isMemberCodexSession ||
                  isAntigravitySeatSession ||
                  existingPrincipalEntry !== undefined ||
                  baseOccupiedByOtherMember)
                  ? principalSessionId
                  : baseSessionId;
              const generationSessionId = (base: ProviderSessionId) =>
                ProviderSessionId.make(
                  `${base}${GHGEN_SESSION_SEPARATOR}${currentGitHubGen}:${nextRemoteIdentityKey ?? "local"}`,
                );
              const hasStaleThread = (id: ProviderSessionId) =>
                currentSessions
                  .get(sessionKey(id))
                  ?.supersededByPrivateTurn?.has(input.threadId) === true;
              // A busy shared process can redirect to a credential-generation fork below.
              const usePrivateSession =
                isolateThread ||
                hasStaleThread(sharedSessionId) ||
                hasStaleThread(generationSessionId(principalSessionId ?? sharedSessionId));
              let effectiveProviderSessionId = usePrivateSession
                ? sandboxThreadScopedSessionId(principalSessionId ?? baseSessionId, input.threadId)
                : sharedSessionId;
              // Never re-attach to a busy multi-thread session carrying a stale GitHub credential generation.
              const candidateEntry = currentSessions.get(sessionKey(effectiveProviderSessionId));
              if (
                candidateEntry !== undefined &&
                (yield* isStaleGitHubSession(effectiveProviderSessionId, candidateEntry))
              ) {
                if (
                  !candidateEntry.supportsMultipleProviderThreads ||
                  candidateEntry.busyTurns.size === 0
                ) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail: "GitHub credential updated; recycling warm provider session.",
                    preserveTeamEphemeralTokens: true,
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                } else {
                  const ghGenBase = usePrivateSession
                    ? effectiveProviderSessionId
                    : (principalSessionId ?? effectiveProviderSessionId);
                  effectiveProviderSessionId = generationSessionId(ghGenBase);
                }
              }
              const key = sessionKey(effectiveProviderSessionId);
              let existing = (yield* Ref.get(sessions)).get(key);
              const target = {
                providerSessionId: effectiveProviderSessionId,
                instanceId: input.modelSelection.instanceId,
                expectedDriver: input.expectedDriver,
              };
              if (
                existing !== undefined &&
                (teamBwrapSandbox || processSandbox.enabled) &&
                existing.openedCwd !== cwd
              ) {
                yield* releaseEntry({
                  providerSessionId: effectiveProviderSessionId,
                  reason: "manual_shutdown",
                  detail:
                    "Thread workspace cwd changed; recycling sandboxed provider session for new worktree.",
                  preserveTeamEphemeralTokens: true,
                }).pipe(logReleaseFailure(effectiveProviderSessionId));
              }
              const isTeamAutomationTurn =
                input.teamAutomation !== undefined && input.teamAutomation !== null;
              let existingAfterCwdCheck = (yield* Ref.get(sessions)).get(key);
              if (existingAfterCwdCheck !== undefined && isMemberCodexSession) {
                if (Option.isNone(teamProviderManagerOption)) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail: "Per-member Codex authorization service unavailable; closing session.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause: "Per-member Codex authorization service is unavailable on this server.",
                  });
                }
                const recheckResult = yield* Effect.result(
                  teamProviderManagerOption.value.resolveMemberCodexSessionEnvironment({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  }),
                );
                if (recheckResult._tag === "Failure") {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail: "Codex credentials revoked or disconnected; closing warm session.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause: recheckResult.failure,
                  });
                }
                const liveCodexGen =
                  yield* teamProviderManagerOption.value.getMemberCodexAuthGeneration({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  });
                if (liveCodexGen !== existingAfterCwdCheck.memberCodexAuthGeneration) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail: "Codex account changed; recycling warm provider session.",
                    preserveTeamEphemeralTokens: true,
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  existingAfterCwdCheck = undefined;
                }
              }
              if (existingAfterCwdCheck !== undefined && isAntigravitySeatSession) {
                if (Option.isNone(teamProviderManagerOption)) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail:
                      "Team Antigravity seat authorization service unavailable; closing session.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause:
                      "Team Antigravity seat authorization service is unavailable on this server.",
                  });
                }
                const recheckResult = yield* Effect.result(
                  teamProviderManagerOption.value.resolveAntigravitySeatSessionEnvironment({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  }),
                );
                if (recheckResult._tag === "Failure") {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail:
                      "Antigravity seat credentials revoked or disconnected; closing warm session.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause: recheckResult.failure,
                  });
                }
                const liveAntigravityGen =
                  yield* teamProviderManagerOption.value.getAntigravitySeatAuthGeneration({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  });
                if (liveAntigravityGen !== existingAfterCwdCheck.antigravitySeatAuthGeneration) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail: "Antigravity seat account changed; recycling warm provider session.",
                    preserveTeamEphemeralTokens: true,
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  existingAfterCwdCheck = undefined;
                }
              }
              existing = existingAfterCwdCheck;
              if (existing !== undefined) {
                yield* checkDriver(target, existing.runtime.driver);
                if (
                  hasExplicitTeamPrincipal &&
                  hasOtherMember(existing, nextAuthor, nextAutomationKey)
                ) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause: `Provider session ${effectiveProviderSessionId} is already bound to another team principal.`,
                  });
                }
              }
              if (existing?.runtime.releaseOnNetworkChange) {
                const now = yield* internetAddress;
                const last = existing.internetAddressByThread.get(input.threadId) ?? now;
                const dead = now && last !== now && !(yield* areOnNetworkCards(last, now));
                if (dead && (yield* existing.runtime.releaseOnNetworkChange)) {
                  yield* dropIdleConnection(existing, input.threadId);
                  existing = (yield* Ref.get(sessions)).get(key);
                }
                // A session that is kept waits this once, then has a new connection.
                existing?.internetAddressByThread.set(input.threadId, dead ? now : last);
              }
              if (existing?.runtime.programReplaced && (yield* existing.runtime.programReplaced)) {
                // Read again: a turn or activity can have changed the entry during the file check.
                const latest = (yield* Ref.get(sessions)).get(key);
                const openedElsewhere = [...(latest?.openScopes ?? [])].some(
                  (scope) => scope !== openScope,
                );
                if (latest && latest.idleFiber !== null && !openedElsewhere) {
                  yield* releaseIfStillIdle({
                    providerSessionId: effectiveProviderSessionId,
                    idleFiber: latest.idleFiber,
                  });
                }
                existing = (yield* Ref.get(sessions)).get(key);
              }
              // An exclusive runtime can capture its launch directory for later native restarts.
              // Shared sessions may legitimately serve threads in different directories.
              const workspaceChanged =
                existing !== undefined &&
                !existing.supportsMultipleProviderThreads &&
                existing.attachedThreadIds.has(input.threadId) &&
                existing.openedCwd !== cwd;
              if (
                existing &&
                (workspaceChanged ||
                  (existing.superseded && (yield* Deferred.isDone(existing.superseded))))
              ) {
                // Pins such as a listening dev server must not keep a new turn on a stale catalog or directory.
                yield* releaseEntry({
                  providerSessionId: effectiveProviderSessionId,
                  reason: "manual_shutdown",
                  detail: workspaceChanged
                    ? "The thread's working directory changed."
                    : `Provider instance ${existing.runtime.instanceId} was reconfigured.`,
                  keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: 0 },
                });
                existing = (yield* Ref.get(sessions)).get(key);
                if (workspaceChanged && existing !== undefined) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: target.instanceId,
                    providerSessionId: target.providerSessionId,
                    cause:
                      "The session is still busy in the previous working directory. Retry when the turn finishes.",
                  });
                }
              }
              if (existing !== undefined) {
                const attached = existing.attachedThreadIds.has(input.threadId);
                if (!attached && !existing.supportsMultipleProviderThreads) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                  });
                }
                if (!attached) yield* agentScope.clear(input.threadId);
                yield* ensureThreadAttached({
                  providerSessionId: effectiveProviderSessionId,
                  threadId: input.threadId,
                  providerInstanceId: existing.runtime.instanceId,
                  ...(input.actingMemberId === undefined
                    ? {}
                    : { actingMemberId: input.actingMemberId }),
                  ...(input.teamAutomation === undefined
                    ? {}
                    : { teamAutomation: input.teamAutomation }),
                });
                yield* touchActivity(effectiveProviderSessionId);
                const live = (yield* Ref.get(sessions)).get(key);
                if (live?.runtime === existing.runtime) {
                  yield* Ref.update(activeSessionIdByThread, (current) =>
                    new Map(current).set(input.threadId, effectiveProviderSessionId),
                  );
                  yield* holdOpen(live);
                  return existing.exposedRuntime;
                }
                // Released before the attach could hold it: open a fresh session instead.
              }

              const adapter = yield* lookupAdapter(target);
              yield* checkDriver(target, adapter.driver);
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.modelSelection.instanceId,
                teamProtected,
                input.actingMemberId,
                input.teamAutomation,
              );
              const mcpCredentialId = prepared.mcpCredentialId;
              let reservationDropped = mcpCredentialId === undefined;
              const dropReservation = Effect.sync(() => {
                if (!reservationDropped && mcpCredentialId !== undefined) {
                  reservationDropped = true;
                  dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                }
              });
              const sessionScope = yield* Scope.fork(sessionScopes);
              // Keep port discovery scanning while any provider session is open, including ACP/Muse.
              if (Option.isSome(portDiscovery)) {
                const releaseAgent = portDiscovery.value.trackAgent();
                yield* Scope.addFinalizer(sessionScope, Effect.sync(releaseAgent));
              }
              // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
              const sessionClosed = yield* Deferred.make<void>();
              yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
              yield* agentScope.clear(input.threadId);
              const memberCodexAuthGeneration =
                isMemberCodexSession && Option.isSome(teamProviderManagerOption)
                  ? yield* teamProviderManagerOption.value.getMemberCodexAuthGeneration({
                      virtualInstanceId: input.modelSelection.instanceId,
                      actingMemberId: input.actingMemberId ?? null,
                      ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                    })
                  : null;
              const memberCodexSessionEnv =
                isMemberCodexSession && Option.isSome(teamProviderManagerOption)
                  ? yield* teamProviderManagerOption.value
                      .resolveMemberCodexSessionEnvironment({
                        virtualInstanceId: input.modelSelection.instanceId,
                        actingMemberId: input.actingMemberId ?? null,
                        ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                      })
                      .pipe(
                        Effect.onError(() =>
                          dropReservation.pipe(
                            Effect.andThen(
                              prepared.issued
                                ? clearMcpSession(input.threadId, mcpCredentialId)
                                : Effect.void,
                            ),
                            Effect.ensuring(
                              closeScopeWithin(sessionScope, {
                                providerSessionId: effectiveProviderSessionId,
                                reason: "open_failed",
                              }),
                            ),
                          ),
                        ),
                        Effect.mapError(
                          (cause) =>
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: effectiveProviderSessionId,
                              cause,
                            }),
                        ),
                      )
                  : isMemberCodexSession
                    ? yield* dropReservation.pipe(
                        Effect.andThen(
                          prepared.issued
                            ? clearMcpSession(input.threadId, mcpCredentialId)
                            : Effect.void,
                        ),
                        Effect.ensuring(
                          closeScopeWithin(sessionScope, {
                            providerSessionId: effectiveProviderSessionId,
                            reason: "open_failed",
                          }),
                        ),
                        Effect.andThen(
                          Effect.fail(
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: effectiveProviderSessionId,
                              cause: "Per-member Codex requires TeamProviderManager.",
                            }),
                          ),
                        ),
                      )
                    : null;
              const antigravitySeatSessionEnv =
                isAntigravitySeatSession && Option.isSome(teamProviderManagerOption)
                  ? yield* teamProviderManagerOption.value
                      .resolveAntigravitySeatSessionEnvironment({
                        virtualInstanceId: input.modelSelection.instanceId,
                        actingMemberId: input.actingMemberId ?? null,
                        ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                      })
                      .pipe(
                        Effect.onError(() =>
                          dropReservation.pipe(
                            Effect.andThen(
                              prepared.issued
                                ? clearMcpSession(input.threadId, mcpCredentialId)
                                : Effect.void,
                            ),
                            Effect.ensuring(
                              closeScopeWithin(sessionScope, {
                                providerSessionId: effectiveProviderSessionId,
                                reason: "open_failed",
                              }),
                            ),
                          ),
                        ),
                        Effect.mapError(
                          (cause) =>
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: effectiveProviderSessionId,
                              cause,
                            }),
                        ),
                      )
                  : isAntigravitySeatSession
                    ? yield* dropReservation.pipe(
                        Effect.andThen(
                          prepared.issued
                            ? clearMcpSession(input.threadId, mcpCredentialId)
                            : Effect.void,
                        ),
                        Effect.ensuring(
                          closeScopeWithin(sessionScope, {
                            providerSessionId: effectiveProviderSessionId,
                            reason: "open_failed",
                          }),
                        ),
                        Effect.andThen(
                          Effect.fail(
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: effectiveProviderSessionId,
                              cause: new Error(
                                "Team Antigravity seat authorization service is unavailable on this server.",
                              ),
                            }),
                          ),
                        ),
                      )
                    : null;
              const antigravitySeatAuthGeneration =
                isAntigravitySeatSession && Option.isSome(teamProviderManagerOption)
                  ? yield* teamProviderManagerOption.value.getAntigravitySeatAuthGeneration({
                      virtualInstanceId: input.modelSelection.instanceId,
                      actingMemberId: input.actingMemberId ?? null,
                      ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                    })
                  : null;
              const usesSharedTeamSeatProfile =
                nextAutomationKey !== null ||
                (memberCodexSessionEnv?.CODEX_HOME?.includes("team-automation-profiles") ??
                  false) ||
                (antigravitySeatSessionEnv?.GEMINI_HOME?.includes("team-automation-profiles") ??
                  false);
              const previousCleanup = credentialCleanup.get(key);
              if (previousCleanup) yield* previousCleanup;
              const teamProxySessionEnv =
                input.runnerProviderProxyToken !== undefined
                  ? TeamProviderManager.teamProxySessionEnvironment(input.runnerProviderProxyToken)
                  : Option.isSome(teamProviderManagerOption) &&
                      isTeamProviderInstanceId(input.modelSelection.instanceId) &&
                      !isMemberCodexSession &&
                      !isAntigravitySeatSession
                    ? yield* teamProviderManagerOption.value
                        .issueInternalProxySessionToken({
                          virtualInstanceId: input.modelSelection.instanceId,
                          providerSessionId: effectiveProviderSessionId,
                          memberId: input.actingMemberId ?? null,
                        })
                        .pipe(Effect.orElseSucceed(() => null))
                    : null;
              const teamGitHubSessionEnv =
                (teamConfiguredForSession || input.teamGitHubRemoteContext !== undefined) &&
                Option.isSome(teamGitHubBrokerOption)
                  ? yield* teamGitHubBrokerOption.value
                      .prepareSessionEnvironment({
                        providerSessionId: effectiveProviderSessionId,
                        threadId: input.threadId,
                        authorKind:
                          input.teamGitHubRemoteContext !== undefined
                            ? (input.teamGitHubRemoteContext.authorKind ?? "member")
                            : input.actingMemberId !== undefined && input.actingMemberId !== null
                              ? "member"
                              : "team_automation",
                        authorMemberId: input.actingMemberId ?? null,
                        ...(input.teamGitHubRemoteContext === undefined
                          ? {}
                          : { identityOverride: input.teamGitHubRemoteContext.identityOverride }),
                      })
                      .pipe(
                        Effect.onError(() =>
                          dropReservation.pipe(
                            Effect.andThen(
                              Option.isSome(teamProviderManagerOption) &&
                                teamProxySessionEnv !== null
                                ? teamProviderManagerOption.value
                                    .revokeInternalProxySessionToken(effectiveProviderSessionId)
                                    .pipe(Effect.ignore)
                                : Effect.void,
                            ),
                            Effect.andThen(
                              prepared.issued
                                ? clearMcpSession(input.threadId, mcpCredentialId)
                                : Effect.void,
                            ),
                            Effect.ensuring(
                              closeScopeWithin(sessionScope, {
                                providerSessionId: effectiveProviderSessionId,
                                reason: "open_failed",
                              }),
                            ),
                          ),
                        ),
                        Effect.mapError(
                          (cause) =>
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: effectiveProviderSessionId,
                              cause,
                            }),
                        ),
                      )
                  : null;
              const mergedSessionEnvOverride: Readonly<Record<string, string>> | null =
                !teamProtected &&
                teamProxySessionEnv === null &&
                teamGitHubSessionEnv === null &&
                memberCodexSessionEnv === null &&
                antigravitySeatSessionEnv === null
                  ? null
                  : Object.assign(
                      teamProtected ? { [TEAM_GITHUB_SANITIZE_ENV]: "1" } : {},
                      teamProxySessionEnv,
                      memberCodexSessionEnv,
                      antigravitySeatSessionEnv,
                      teamGitHubSessionEnv,
                    );
              const viewedIdlePolicy = adapter.viewedIdlePolicy?.();
              const requestIdleRelease =
                adapter.requiresInstallationWhileRunning || adapter.superseded !== undefined
                  ? yield* Deferred.make<void>()
                  : undefined;
              const superseded =
                adapter.superseded === undefined ? undefined : yield* Deferred.make<void>();
              if (requestIdleRelease && adapter.superseded && superseded) {
                // A model-list edit lets the running turn finish, then reopens on the new catalog.
                yield* adapter.superseded.pipe(
                  Effect.andThen(Deferred.succeed(superseded, undefined)),
                  Effect.andThen(Deferred.succeed(requestIdleRelease, undefined)),
                  Effect.forkIn(sessionScope),
                );
              }
              const runtime = yield* installationGate
                .execute(
                  input.modelSelection.instanceId,
                  adapter
                    .openSession({
                      threadId: input.threadId,
                      providerSessionId: effectiveProviderSessionId,
                      modelSelection: input.modelSelection,
                      runtimePolicy: input.runtimePolicy,
                      initialTurnAllowsPromptSuggestions:
                        input.initialTurnAllowsPromptSuggestions === true,
                      ...(input.requireExistingSession === true
                        ? { requireExistingSession: true }
                        : {}),
                      promptSuggestions: promptSuggestionsEnabled,
                      backgroundCompaction: backgroundCompactionEnabled,
                      ...(input.resumeFromSession === undefined
                        ? {}
                        : { resumeFromSession: input.resumeFromSession }),
                      ...(input.initialNativeThreadId === undefined
                        ? {}
                        : { initialNativeThreadId: input.initialNativeThreadId }),
                      ...(input.initialProviderItemIdentityVersion === undefined
                        ? {}
                        : {
                            initialProviderItemIdentityVersion:
                              input.initialProviderItemIdentityVersion,
                          }),
                      ...(mergedSessionEnvOverride === null
                        ? {}
                        : { sessionEnvironmentOverride: mergedSessionEnvOverride }),
                    })
                    .pipe(
                      Effect.provideService(
                        ProviderSessionEnvironmentOverride,
                        mergedSessionEnvOverride ?? {},
                      ),
                    ),
                  requestIdleRelease && adapter.requiresInstallationWhileRunning
                    ? { scope: sessionScope, requestIdleRelease, closed: sessionClosed }
                    : undefined,
                )
                .pipe(
                  Effect.provideService(Scope.Scope, sessionScope),
                  // Bound scope close after cleanup; a wedged finalizer must not hold the open lock or interrupter.
                  Effect.onError(() =>
                    dropReservation.pipe(
                      Effect.andThen(
                        Option.isSome(teamProviderManagerOption) && teamProxySessionEnv !== null
                          ? teamProviderManagerOption.value
                              .revokeInternalProxySessionToken(effectiveProviderSessionId)
                              .pipe(Effect.ignore)
                          : Effect.void,
                      ),
                      Effect.andThen(
                        Option.isSome(teamGitHubBrokerOption) && teamGitHubSessionEnv !== null
                          ? teamGitHubBrokerOption.value
                              .revokeSessionChannel(effectiveProviderSessionId)
                              .pipe(Effect.ignore)
                          : Effect.void,
                      ),
                      Effect.andThen(
                        prepared.issued
                          ? clearMcpSession(input.threadId, mcpCredentialId)
                          : Effect.void,
                      ),
                      Effect.ensuring(
                        closeScopeWithin(sessionScope, {
                          providerSessionId: effectiveProviderSessionId,
                          reason: "open_failed",
                        }),
                      ),
                    ),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: effectiveProviderSessionId,
                        cause,
                      }),
                  ),
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: { provider: adapter.driver, operation: "open" },
                  }),
                );
              const eventSubscribers = yield* Ref.make<ReadonlyMap<number, SessionSubscriber>>(
                new Map(),
              );
              const preparingCompactions = yield* Ref.make(0);
              const readyCompactions = yield* Ref.make<ReadonlySet<string>>(new Set());
              const exposedRuntime = decorateRuntime(
                runtime,
                eventSubscribers,
                preparingCompactions,
                readyCompactions,
              );
              const shared =
                runtime.providerSession.capabilities.sessions
                  .supportsMultipleProviderThreadsPerSession;
              const entry: LiveSessionEntry = {
                openedCwd: cwd,
                attachedThreadIds: new Set([input.threadId]),
                loadedProviderThreadKeyByThread: new Map(),
                mcpCredentialIdByThread:
                  mcpCredentialId === undefined
                    ? new Map()
                    : new Map([[input.threadId, mcpCredentialId]]),
                ownerActingMemberId: input.actingMemberId ?? null,
                actingMemberIdByThread: new Map([[input.threadId, input.actingMemberId ?? null]]),
                ownerTeamAutomationKey: nextAutomationKey,
                teamAutomationKeyByThread: new Map([[input.threadId, nextAutomationKey]]),
                remoteGitHubIdentityKey: nextRemoteIdentityKey,
                teamProtected,
                memberCodexAuthGeneration,
                antigravitySeatAuthGeneration,
                usesSharedTeamSeatProfile,
                supportsMultipleProviderThreads: shared,
                viewedIdlePolicy,
                runtime,
                exposedRuntime,
                eventSubscribers,
                preparingCompactions,
                readyCompactions,
                requestEventPermit: yield* Semaphore.make(1),
                scope: sessionScope,
                openGeneration: yield* Ref.updateAndGet(openGenerations, (last) => last + 1),
                revokeTeamCredentials: yield* makeCredentialCleanup(
                  effectiveProviderSessionId,
                  runtime.providerSession.providerInstanceId,
                ),
                requestIdleRelease,
                superseded,
                busyTurns: new Set(),
                idleFiber: null,
                pinnedSinceMs: null,
                idleThreadUnloads: new Map(),
                internetAddressByThread: new Map(),
                openScopes: new Set(),
              };
              // Publish the entry and its generation in one step, so an interruption cannot leave a
              // live replacement whose release still looks stale.
              yield* Ref.update(sessions, (current) => {
                const updated = new Map(current);
                updated.set(key, entry);
                latestOpenGeneration.set(key, entry.openGeneration);
                credentialCleanup.set(key, entry.revokeTeamCredentials);
                return updated;
              });
              yield* Ref.update(activeSessionIdByThread, (current) =>
                new Map(current).set(input.threadId, effectiveProviderSessionId),
              );
              yield* dropReservation;
              // Post-registration recheck closes any TOCTOU window where Codex credentials were
              // disconnected or replaced while adapter.openSession was still spawning.
              if (isAntigravitySeatSession && Option.isSome(teamProviderManagerOption)) {
                const postOpenGen =
                  yield* teamProviderManagerOption.value.getAntigravitySeatAuthGeneration({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  });
                const postOpenAuth = yield* Effect.result(
                  teamProviderManagerOption.value.resolveAntigravitySeatSessionEnvironment({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  }),
                );
                if (
                  postOpenGen !== antigravitySeatAuthGeneration ||
                  postOpenAuth._tag === "Failure"
                ) {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail:
                      "Antigravity seat credentials changed or were disconnected while the session was opening.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause:
                      postOpenAuth._tag === "Failure"
                        ? postOpenAuth.failure
                        : new Error(
                            "Antigravity seat credentials changed while the session was opening.",
                          ),
                  });
                }
              }
              if (isMemberCodexSession && Option.isSome(teamProviderManagerOption)) {
                const postOpenGen =
                  yield* teamProviderManagerOption.value.getMemberCodexAuthGeneration({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  });
                const postOpenAuth = yield* Effect.result(
                  teamProviderManagerOption.value.resolveMemberCodexSessionEnvironment({
                    virtualInstanceId: input.modelSelection.instanceId,
                    actingMemberId: input.actingMemberId ?? null,
                    ...(isTeamAutomationTurn ? { isTeamAutomation: true } : {}),
                  }),
                );
                if (postOpenGen !== memberCodexAuthGeneration || postOpenAuth._tag === "Failure") {
                  yield* releaseEntry({
                    providerSessionId: effectiveProviderSessionId,
                    reason: "manual_shutdown",
                    detail:
                      "Codex credentials changed or were disconnected while the session was opening.",
                  }).pipe(logReleaseFailure(effectiveProviderSessionId));
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: effectiveProviderSessionId,
                    cause:
                      postOpenAuth._tag === "Failure"
                        ? postOpenAuth.failure
                        : "Codex credentials changed while the session was opening. Retry the turn.",
                  });
                }
              }
              // Deletion plans and commits under this lock: it either sees this attachment and
              // detaches it, or committed first and this open must not outlive the thread.
              const attachedSession = yield* withActivityError(
                effectiveProviderSessionId,
                threadCommands.withLock(
                  input.threadId,
                  Effect.gen(function* () {
                    const thread = yield* projectionStore.findThread(input.threadId);
                    if (thread !== null && thread.deletedAt !== null) {
                      return yield* new ProviderSessionOpenError({
                        instanceId: runtime.instanceId,
                        providerSessionId: effectiveProviderSessionId,
                        cause: `Thread ${input.threadId} was deleted while its session opened.`,
                      });
                    }
                    const snapshot = runtime.providerSession;
                    yield* writeProviderSessionEvents({
                      runtime,
                      threadIds: [input.threadId],
                      type: "provider-session.attached",
                      payload: snapshot,
                    });
                    return snapshot;
                  }),
                ),
              ).pipe(
                // Release on interruption too; no event pump or idle timer exists to clean up yet.
                Effect.onError((cause) =>
                  releaseEntry(
                    Cause.hasInterruptsOnly(cause)
                      ? {
                          providerSessionId: effectiveProviderSessionId,
                          reason: "manual_shutdown",
                          detail: "The provider session start was interrupted.",
                        }
                      : {
                          providerSessionId: effectiveProviderSessionId,
                          reason: "runtime_error",
                          detail: "Failed to persist the provider-session attachment.",
                        },
                  ).pipe(logReleaseFailure(effectiveProviderSessionId)),
                ),
              );
              yield* startEventPump(entry, sessionClosed, attachedSession);
              if (adapter.retired !== undefined) {
                yield* releaseWhenRetired(entry, adapter.retired, sessionClosed);
              }
              yield* scheduleIdleRelease(effectiveProviderSessionId);
              if (runtime.releaseOnNetworkChange)
                entry.internetAddressByThread.set(input.threadId, yield* internetAddress);
              yield* holdOpen(entry);
              return exposedRuntime;
            }),
          );
        },
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => matchingSessionIds(current, providerSessionId).length > 0),
          ),
        resolveActiveSessionId: Effect.fn("ProviderSessionManager.resolveActiveSessionId")(
          function* (input) {
            const current = yield* Ref.get(sessions);
            const byThread = yield* Ref.get(activeSessionIdByThread);
            const threadSessionId = resolveThreadSessionId(
              byThread,
              input.providerSessionId,
              input.threadId,
            );
            const threadEntry = current.get(sessionKey(threadSessionId));
            const targetAutomationKey = teamAutomationPrincipalKey(input.teamAutomation);
            if (threadEntry !== undefined) {
              if (
                (input.actingMemberId === undefined ||
                  threadEntry.ownerActingMemberId === (input.actingMemberId ?? null)) &&
                (input.teamAutomation === undefined ||
                  threadEntry.ownerTeamAutomationKey === targetAutomationKey)
              ) {
                return threadEntry.runtime.providerSessionId;
              }
            }
            const base = canonicalBaseSessionId(input.providerSessionId);
            if (input.actingMemberId !== undefined && input.actingMemberId !== null) {
              const memberEntry = current.get(
                sessionKey(memberScopedSessionId(base, input.actingMemberId)),
              );
              if (memberEntry !== undefined) {
                return memberEntry.runtime.providerSessionId;
              }
            } else {
              const autoEntry = current.get(
                sessionKey(automationScopedSessionId(base, targetAutomationKey)),
              );
              if (autoEntry !== undefined) {
                return autoEntry.runtime.providerSessionId;
              }
            }
            const baseEntry = current.get(sessionKey(base));
            if (
              baseEntry !== undefined &&
              (input.actingMemberId === undefined ||
                baseEntry.ownerActingMemberId === (input.actingMemberId ?? null)) &&
              (input.teamAutomation === undefined ||
                baseEntry.ownerTeamAutomationKey === targetAutomationKey)
            ) {
              return baseEntry.runtime.providerSessionId;
            }
            return null;
          },
        ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId, options) {
            const threadId = options?.threadId;
            const effectiveSessionId =
              threadId === undefined
                ? providerSessionId
                : resolveThreadSessionId(
                    yield* Ref.get(activeSessionIdByThread),
                    providerSessionId,
                    threadId,
                  );
            const entry = (yield* Ref.get(sessions)).get(sessionKey(effectiveSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterSessionRuntime>();
            }
            if (options?.touchActivity !== false) yield* touchActivity(effectiveSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: Effect.fn("ProviderSessionManager.close")(
          function* (providerSessionId) {
            const ids = matchingSessionIds(yield* Ref.get(sessions), providerSessionId);
            const targets = ids.length > 0 ? ids : [providerSessionId];
            yield* Effect.forEach(
              targets,
              (targetId) =>
                releaseEntry({ providerSessionId: targetId, reason: "manual_shutdown" }),
              { concurrency: "unbounded", discard: true },
            );
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        release: Effect.fn("ProviderSessionManager.release")(function* (input) {
          const current = yield* Ref.get(sessions);
          if (
            input.threadId !== undefined ||
            input.actingMemberId !== undefined ||
            input.teamAutomation !== undefined
          ) {
            const targetAutomationKey = teamAutomationPrincipalKey(input.teamAutomation);
            let targetId: ProviderSessionId | null = null;
            if (input.threadId !== undefined) {
              const byThread = yield* Ref.get(activeSessionIdByThread);
              const candidate = resolveThreadSessionId(
                byThread,
                input.providerSessionId,
                input.threadId,
              );
              const entry = current.get(sessionKey(candidate));
              if (
                entry !== undefined &&
                (input.actingMemberId === undefined ||
                  entry.ownerActingMemberId === (input.actingMemberId ?? null)) &&
                (input.teamAutomation === undefined ||
                  entry.ownerTeamAutomationKey === targetAutomationKey)
              ) {
                targetId = entry.runtime.providerSessionId;
              }
            }
            if (targetId === null) {
              const base = canonicalBaseSessionId(input.providerSessionId);
              if (input.actingMemberId !== undefined && input.actingMemberId !== null) {
                const memberEntry = current.get(
                  sessionKey(memberScopedSessionId(base, input.actingMemberId)),
                );
                if (memberEntry !== undefined) {
                  targetId = memberEntry.runtime.providerSessionId;
                }
              } else {
                const autoEntry = current.get(
                  sessionKey(automationScopedSessionId(base, targetAutomationKey)),
                );
                if (autoEntry !== undefined) {
                  targetId = autoEntry.runtime.providerSessionId;
                }
              }
              if (targetId === null) {
                const baseEntry = current.get(sessionKey(base));
                if (
                  baseEntry !== undefined &&
                  (input.actingMemberId === undefined ||
                    baseEntry.ownerActingMemberId === (input.actingMemberId ?? null)) &&
                  (input.teamAutomation === undefined ||
                    baseEntry.ownerTeamAutomationKey === targetAutomationKey)
                ) {
                  targetId = baseEntry.runtime.providerSessionId;
                }
              }
            }
            if (targetId !== null) {
              yield* releaseEntry({ ...input, providerSessionId: targetId });
            }
            return;
          }
          const ids = matchingSessionIds(current, input.providerSessionId);
          const targets = ids.length > 0 ? ids : [input.providerSessionId];
          yield* Effect.forEach(
            targets,
            (targetId) => releaseEntry({ ...input, providerSessionId: targetId }),
            { concurrency: "unbounded", discard: true },
          );
        }),
        holdForTurnStart: Effect.fn("ProviderSessionManager.holdForTurnStart")(function* <A, E, R>(
          input: {
            readonly providerSessionId: ProviderSessionId;
            readonly providerThreadId: ProviderThreadId;
            readonly runOrdinal: number;
          },
          effect: Effect.Effect<A, E, R>,
        ): Effect.fn.Return<A, E, R> {
          return yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry === undefined) return null;
              const marked = yield* markBusy(
                input.providerSessionId,
                busyTurnKey(input.providerThreadId, input.runOrdinal),
                entry.runtime,
              );
              return marked ? entry.runtime : null;
            }).pipe(Effect.orElseSucceed(() => null)),
            () => effect,
            (runtime) =>
              runtime !== null
                ? markIdle(
                    input.providerSessionId,
                    input.providerThreadId,
                    input.runOrdinal,
                    runtime,
                  ).pipe(Effect.ignore)
                : Effect.void,
          );
        }),
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const effectiveSessionId =
            input.threadId === undefined
              ? input.providerSessionId
              : resolveThreadSessionId(
                  yield* Ref.get(activeSessionIdByThread),
                  input.providerSessionId,
                  input.threadId,
                );
          const key = sessionKey(effectiveSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            providerSessionId: effectiveSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
            ...(input.retireProcess === undefined ? {} : { retireProcess: input.retireProcess }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(effectiveSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const effectiveSessionId = resolveThreadSessionId(
              yield* Ref.get(activeSessionIdByThread),
              input.providerSessionId,
              input.threadId,
            );
            const entry = (yield* Ref.get(sessions)).get(sessionKey(effectiveSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...processThreadIds(entry)].filter((threadId) => threadId !== input.threadId),
              (threadId) => {
                // A private turn moved the conversation, but its old process can still own commands.
                if (!entry.attachedThreadIds.has(threadId)) {
                  return Effect.gen(function* () {
                    const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
                      "providerThreads",
                    ]);
                    for (const thread of providerThreads) {
                      if (
                        thread.providerSessionId === effectiveSessionId &&
                        (thread.pendingBackgroundTasks?.length ?? 0) > 0
                      )
                        return true;
                      // The projection can already point at the replacement session.
                      if (
                        entry.runtime.hasPendingBackgroundWorkForThread &&
                        (yield* entry.runtime.hasPendingBackgroundWorkForThread(thread))
                      )
                        return true;
                    }
                    return yield* hasListeningAgentServerFor(new Set([threadId]));
                  }).pipe(Effect.orElseSucceed(() => true));
                }
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                return Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"], {
                    runStatuses: WORKING_RUN_STATUSES,
                  }),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.length > 0 || (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                );
              },
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const byThread = yield* Ref.get(activeSessionIdByThread);
            const activeForThread = byThread.get(input.threadId);
            const effectiveSessionId = resolveThreadSessionId(
              byThread,
              input.providerSessionId,
              input.threadId,
            );
            if (activeForThread === effectiveSessionId) {
              yield* Ref.update(activeSessionIdByThread, (current) => {
                if (current.get(input.threadId) !== effectiveSessionId) return current;
                const next = new Map(current);
                next.delete(input.threadId);
                return next;
              });
            }
            const key = sessionKey(effectiveSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(input.threadId, [
                  "providerThreads",
                  "providerTurns",
                ]),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads
                    .filter(
                      (thread) =>
                        thread.providerSessionId === effectiveSessionId ||
                        thread.providerSessionId === input.providerSessionId,
                    )
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const handoff = input.handoffProviderThread;
            // Keep the source attached until it confirms release so a retry can still find it.
            if (handoff?.nativeThreadRef != null) {
              yield* threadAttachment.withLock(
                threadAttachmentKey(input),
                Effect.gen(function* () {
                  const entry = (yield* Ref.get(sessions)).get(key);
                  if (!entry?.supportsMultipleProviderThreads) return;
                  const unloadThread = entry.exposedRuntime.unloadThread;
                  if (unloadThread !== undefined) {
                    yield* unloadThread({ providerThread: handoff, awaitClosed: true }).pipe(
                      Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                    );
                  }
                }),
              );
            }
            // Detaching ends the gateway routes this attachment's credential holds, even when a
            // shared provider keeps it. A detach of an attachment already gone touches nothing, so
            // a replacement keeps its route. It runs with the removal, uninterruptibly, because a
            // retry finds no attachment left to revoke.
            const revokeDetached = (
              result: Option.Option<{ readonly mcpCredentialId: string | undefined }>,
            ) => {
              const credential = Option.getOrUndefined(result)?.mcpCredentialId;
              return Option.isSome(mcpGateway) && credential !== undefined
                ? mcpGateway.value.revokeCredential(credential)
                : Effect.void;
            };
            const removeAttachment = Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                    readonly mcpCredentialId: string | undefined;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              entry.internetAddressByThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const actingMemberIdByThread = new Map(entry.actingMemberIdByThread);
              actingMemberIdByThread.delete(input.threadId);
              const teamAutomationKeyByThread = new Map(entry.teamAutomationKeyByThread);
              teamAutomationKeyByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
              for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
                if (pending.threadId !== input.threadId) continue;
                idleThreadUnloads.delete(providerThreadId);
                if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
              }
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                lastDetachedThreadId: input.threadId,
                loadedProviderThreadKeyByThread,
                actingMemberIdByThread,
                teamAutomationKeyByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              const detachedCredential = entry.mcpCredentialIdByThread.get(input.threadId);
              // A replacement sharing the credential keeps its routes, as in releaseEntry.
              const heldElsewhere =
                detachedCredential !== undefined &&
                (isMcpCredentialReserved(input.threadId, detachedCredential) ||
                  Array.from(updated.entries()).some(
                    ([otherKey, other]) =>
                      otherKey !== key &&
                      (other.attachedThreadIds.has(input.threadId) ||
                        other.mcpCredentialIdByThread.get(input.threadId) === detachedCredential),
                  ));
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFibers,
                  mcpCredentialId: heldElsewhere ? undefined : detachedCredential,
                }),
                updated,
              ] as const;
            });
            const detachResult = yield* Effect.acquireRelease(removeAttachment, (result) => {
              if (Option.isNone(result) || !result.value.entry.supportsMultipleProviderThreads)
                return Effect.void;
              const detached = result.value.entry;
              const attachment = {
                providerSessionId: effectiveSessionId,
                threadId: input.threadId,
              };
              return threadAttachment.withLock(
                threadAttachmentKey(attachment),
                Effect.gen(function* () {
                  const live = (yield* Ref.get(sessions)).get(key);
                  if (
                    live?.runtime === detached.runtime &&
                    !live.attachedThreadIds.has(input.threadId)
                  ) {
                    yield* detachBrokerThread(attachment);
                  }
                }),
              );
            }).pipe(Effect.tap(revokeDetached), Effect.uninterruptible);
            if (Option.isSome(detachResult)) {
              yield* Effect.forEach(detachResult.value.idleUnloadFibers, cancelIdleFiber, {
                discard: true,
              });
            }
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detachResult)) {
              return;
            }
            const detached = detachResult.value.entry;
            if (
              detached.attachedThreadIds.size === 0 &&
              !detached.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: effectiveSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            if (detached.supportsMultipleProviderThreads) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: effectiveSessionId,
                threadId: input.threadId,
                runtime: detached.runtime,
                unloadThread: detached.exposedRuntime.unloadThread,
                providerThreads: detachedProviderThreads.filter(
                  (providerThread) => providerThread.id !== handoff?.id,
                ),
                keepWithPendingWork: handoff !== undefined,
              });
            }
            yield* scheduleIdleRelease(effectiveSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.scoped,
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.get(activeSessionIdByThread).pipe(
            Effect.flatMap((byThread) => {
              const effectiveSessionId = resolveThreadSessionId(
                byThread,
                input.providerSessionId,
                input.threadId,
              );
              return Ref.update(sessions, (current) => {
                const key = sessionKey(effectiveSessionId);
                const entry = current.get(key);
                // Only the matching load: a different key belongs to a later load of this thread.
                if (
                  entry === undefined ||
                  entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                    providerThreadLoadKey({ ...input, runtime: entry.runtime })
                ) {
                  return current;
                }
                const loadedProviderThreadKeyByThread = new Map(
                  entry.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(input.threadId);
                return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
              });
            }),
          ),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
