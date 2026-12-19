import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
  isThreadWokeUnseen,
  threadWokeAt,
  type ThreadSnoozeShell,
} from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadUnreadLatestEventInput = ThreadSnoozeShell &
  ThreadUnseenCompletionInput &
  Pick<EnvironmentThreadShell, "latestRun" | "updatedAt" | "settledOverride"> & {
    readonly providerInstanceId?: string | undefined;
    readonly lastVisitedAt?: string | null | undefined;
    readonly pendingSubagentRequestAt?: string | null | undefined;
  };

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.latestRunQuiet === true) return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/**
 * Whether the thread's latest event is unread by the user: an unseen run completion
 * or failure, an unseen snooze wake, an unseen approval/input/guest request, or an
 * unseen user message newer than `lastVisitedAt`. Actively snoozed threads stay muted.
 */
export function hasUnreadLatestEvent(
  thread: ThreadUnreadLatestEventInput,
  options?: {
    readonly now?: string | undefined;
    readonly supportsSnooze?: boolean | undefined;
  },
): boolean {
  const supportsSnooze = options?.supportsSnooze ?? true;
  if (
    supportsSnooze &&
    options?.now !== undefined &&
    effectiveSnoozed(thread, { now: options.now })
  ) {
    return false;
  }
  if (hasUnseenCompletion(thread) || hasUnseenRunFailure(thread)) {
    return true;
  }
  if (supportsSnooze && options?.now !== undefined) {
    const wokeAt = threadWokeAt(thread, { now: options.now });
    if (
      isThreadWokeUnseen({
        wokeAt,
        settled: thread.settledOverride === "settled",
        lastVisitedAt: thread.lastVisitedAt,
        latestRunCompletedAt: thread.latestRun?.completedAt ?? null,
      })
    ) {
      return true;
    }
  }
  const hasPendingOtherAttention =
    thread.hasPendingApprovals || (thread.pendingGuestMessageCount ?? 0) > 0;
  if (
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    hasPendingOtherAttention
  ) {
    if (!thread.lastVisitedAt) return true;
    const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
    if (Number.isNaN(lastVisitedAtMs)) return true;
    if (thread.hasPendingUserInput) {
      const questionAtMs = Date.parse(thread.pendingUserInputAt ?? thread.updatedAt);
      if (!Number.isNaN(questionAtMs) && questionAtMs > lastVisitedAtMs) {
        return true;
      }
    }
    if (thread.pendingSubagentRequest != null) {
      const subagentRequestAtMs = Date.parse(thread.pendingSubagentRequestAt ?? thread.updatedAt);
      if (!Number.isNaN(subagentRequestAtMs) && subagentRequestAtMs > lastVisitedAtMs) {
        return true;
      }
    }
    if (hasPendingOtherAttention) {
      const updatedAtMs = Date.parse(thread.updatedAt);
      if (!Number.isNaN(updatedAtMs) && updatedAtMs > lastVisitedAtMs) {
        return true;
      }
    }
  }
  if (thread.latestUserMessageAt && thread.lastVisitedAt) {
    const latestUserMessageAtMs = Date.parse(thread.latestUserMessageAt);
    const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
    if (
      !Number.isNaN(latestUserMessageAtMs) &&
      !Number.isNaN(lastVisitedAtMs) &&
      latestUserMessageAtMs > lastVisitedAtMs
    ) {
      return true;
    }
  }
  // Personal Team text-only shared threads strip run/message timestamps and expose `updatedAt`.
  if (
    thread.providerInstanceId === "shared-context" &&
    thread.latestRun === null &&
    thread.latestUserMessageAt == null &&
    thread.lastVisitedAt
  ) {
    const updatedAtMs = Date.parse(thread.updatedAt);
    const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
    if (
      !Number.isNaN(updatedAtMs) &&
      !Number.isNaN(lastVisitedAtMs) &&
      updatedAtMs > lastVisitedAtMs
    ) {
      return true;
    }
  }
  return false;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
