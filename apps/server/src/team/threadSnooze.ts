import type { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { TeamThreadPinState, TeamThreadSnoozeState } from "@t3tools/contracts/team";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { TeamThreadVisitState } from "./TeamRepository.ts";
import type { TeamService } from "./TeamService.ts";

// After migration 25, member visits never advance shared lastVisitedAt; missing rows fall back
// to shared lastVisitedAt (null for imported threads, firstDispatch-1ms for new threads, pre-upgrade baseline).
export function makeThreadVisitOverlay(rows: ReadonlyArray<TeamThreadVisitState> | null) {
  const byId = rows === null ? null : new Map(rows.map((row) => [row.threadId, row.lastVisitedAt]));
  return <T extends { readonly id: ThreadId }>(thread: T): T => {
    if (byId === null) return thread;
    const visitedAt = byId.get(thread.id);
    if (visitedAt === undefined) return thread;
    return {
      ...thread,
      lastVisitedAt: DateTime.makeUnsafe(visitedAt),
    };
  };
}

export function makeThreadPinOverlay(rows: ReadonlyArray<TeamThreadPinState> | null) {
  const byId = rows === null ? null : new Map(rows.map((row) => [row.threadId, row]));
  return <T extends { readonly id: ThreadId }>(thread: T): T => {
    if (byId === null) return thread;
    const pin = byId.get(thread.id);
    return {
      ...thread,
      ...(pin ? { settledOverride: null } : {}),
      pinnedAt: pin ? DateTime.makeUnsafe(pin.pinnedAt) : null,
      pinOrderKey: pin?.pinOrderKey ?? null,
    };
  };
}

export function makeThreadSnoozeOverlay(rows: ReadonlyArray<TeamThreadSnoozeState> | null) {
  const byId = rows === null ? null : new Map(rows.map((row) => [row.threadId, row]));
  return <T extends { readonly id: ThreadId }>(thread: T): T => {
    if (byId === null) return thread;
    const snooze = byId.get(thread.id);
    return {
      ...thread,
      snoozedUntil: snooze?.snoozedUntil ? DateTime.makeUnsafe(snooze.snoozedUntil) : null,
      snoozedAt: snooze?.snoozedAt ? DateTime.makeUnsafe(snooze.snoozedAt) : null,
      lastSnoozeWakeAt: snooze?.lastSnoozeWakeAt
        ? DateTime.makeUnsafe(snooze.lastSnoozeWakeAt)
        : null,
    };
  };
}

export const ignoreSharedRelaySnooze = Effect.fn("TeamThreadSnooze.ignoreSharedRelaySnooze")(
  function* <
    T extends { readonly id: ThreadId; readonly snoozedUntil?: DateTime.Utc | null | undefined },
  >(service: Option.Option<TeamService["Service"]>, thread: Option.Option<T>) {
    return Option.isSome(thread) &&
      thread.value.snoozedUntil != null &&
      Option.isSome(service) &&
      (yield* service.value.isTeamConfigured())
      ? Option.map(thread, makeThreadSnoozeOverlay([]))
      : thread;
  },
);

export function isSnoozeOnlyRecoveryUpdate(command: OrchestrationV2Command): boolean {
  if (command.type !== "thread.metadata.update" || command.limitRecovery?.snooze === undefined)
    return false;
  const {
    type: _type,
    commandId: _commandId,
    threadId: _threadId,
    limitRecovery,
    ...other
  } = command;
  return (
    limitRecovery.autoResume === undefined &&
    Object.values(other).every((value) => value === undefined)
  );
}

export function overlayCompatRecoverySnooze(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  const { latestRunId, usageLimitResetAt, snoozedUntil, limitRecovery } = thread;
  const snooze =
    latestRunId !== null &&
    usageLimitResetAt != null &&
    snoozedUntil != null &&
    DateTime.toEpochMillis(snoozedUntil) === Date.parse(usageLimitResetAt);
  if (snooze && latestRunId !== null && usageLimitResetAt != null) {
    return {
      ...thread,
      limitRecovery: {
        runId: latestRunId,
        resetAt: usageLimitResetAt,
        snooze: true,
        autoResume:
          limitRecovery?.runId === latestRunId &&
          Date.parse(limitRecovery.resetAt) === Date.parse(usageLimitResetAt) &&
          limitRecovery.autoResume,
      },
    };
  }
  return limitRecovery?.snooze === true
    ? { ...thread, limitRecovery: { ...limitRecovery, snooze: false } }
    : thread;
}

export const loadMemberSnoozeOverlay = Effect.fn("TeamThreadSnooze.loadMemberOverlay")(function* (
  teamService: TeamService["Service"],
  sessionId: AuthSessionId,
) {
  const actor = { kind: "session" as const, sessionId };
  const snooze = makeThreadSnoozeOverlay(yield* teamService.listActorThreadSnoozes(actor));
  const pin = makeThreadPinOverlay(yield* teamService.listActorThreadPins(actor));
  return <T extends { readonly id: ThreadId }>(thread: T): T => pin(snooze(thread));
});
