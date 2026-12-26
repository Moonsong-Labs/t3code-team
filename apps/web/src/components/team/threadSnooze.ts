import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  resolveCorrelatedLocalSyncedTeamThread,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readTeamThreadLocation, teamEnvironment } from "~/state/team";

export function readTeamThreadSnoozeAccess(
  { environmentId, threadId }: ScopedThreadRef,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  const location = readTeamThreadLocation(environmentId, threadId, registry);
  if (location === null) return null;
  const { teamState, teamEnvironmentId } = location;
  const snooze = teamState.snoozedByThreadId.get(threadId);
  const active = teamState.currentMember?.status === "active";
  return {
    teamEnvironmentId,
    follows: teamState.followedThreadIds.has(threadId),
    snooze,
    canSnooze:
      resolveTeamThreadSnoozeEligibility(teamState, threadId) &&
      registry.get(teamEnvironment.snoozeThread.permissionAtom(teamEnvironmentId)),
    canUnsnooze:
      active &&
      snooze?.snoozedUntil != null &&
      registry.get(teamEnvironment.unsnoozeThread.permissionAtom(teamEnvironmentId)),
  };
}

export function updateTeamThreadSnooze(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snoozedUntil: string | null,
) {
  return snoozedUntil === null
    ? runAtomCommand(registry, teamEnvironment.unsnoozeThread, {
        environmentId,
        input: { threadId },
      })
    : runAtomCommand(registry, teamEnvironment.snoozeThread, {
        environmentId,
        input: { threadId, snoozedUntil },
      });
}

export function overlayTeamThreadSnooze<T extends { readonly id: ThreadId }>(
  thread: T,
  teamState: TeamEnvironmentState | null | undefined,
  options?: { readonly overlayVisit?: boolean },
): T {
  const overlay = resolveTeamThreadOverlay(thread, teamState, options);
  return overlay === null ? thread : applyTeamThreadOverlay(thread, overlay);
}

export function resolveTeamThreadOverlay(
  thread: { readonly id: ThreadId },
  teamState: TeamEnvironmentState | null | undefined,
  options?: { readonly overlayVisit?: boolean },
) {
  if (teamState?.team == null) return null;
  const attribution = teamState.attributionByThreadId.get(thread.id);
  const isCorrelatedLocalThread =
    "environmentId" in thread &&
    attribution?.isLocalSynced === true &&
    attribution.executionEnvironmentId === thread.environmentId;
  const visitedAt =
    options?.overlayVisit === false || isCorrelatedLocalThread
      ? undefined
      : teamState.visitedByThreadId.get(thread.id);
  return {
    pin: teamState.pinnedByThreadId.get(thread.id),
    snooze: teamState.snoozedByThreadId.get(thread.id),
    visitedAt,
  };
}

export function applyTeamThreadOverlay<T extends { readonly id: ThreadId }>(
  thread: T,
  { pin, snooze, visitedAt }: NonNullable<ReturnType<typeof resolveTeamThreadOverlay>>,
): T {
  return {
    ...thread,
    ...(pin !== undefined ? { settledOverride: null } : {}),
    ...(visitedAt !== undefined ? { lastVisitedAt: visitedAt } : {}),
    pinnedAt: pin?.pinnedAt ?? null,
    pinOrderKey: pin?.pinOrderKey ?? null,
    snoozedUntil: snooze?.snoozedUntil ?? null,
    snoozedAt: snooze?.snoozedAt ?? null,
    lastSnoozeWakeAt: snooze?.lastSnoozeWakeAt ?? null,
  };
}

export function overlayTeamSidebarThreadSnooze<
  T extends { readonly id: ThreadId; readonly environmentId: EnvironmentId },
>(thread: T, teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>): T {
  const direct = teamStates.get(thread.environmentId);
  if (direct?.team != null) {
    return overlayTeamThreadSnooze(thread, direct, { overlayVisit: true });
  }
  const correlated = resolveCorrelatedLocalSyncedTeamThread({
    environmentId: thread.environmentId,
    threadId: thread.id,
    teamStates,
  })?.teamState;
  return overlayTeamThreadSnooze(thread, correlated, { overlayVisit: false });
}

export function resolveSidebarThreadTeamState(
  thread: { readonly id: ThreadId; readonly environmentId: EnvironmentId },
  teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>,
) {
  const direct = teamStates.get(thread.environmentId);
  return direct?.team
    ? direct
    : resolveCorrelatedLocalSyncedTeamThread({
        environmentId: thread.environmentId,
        threadId: thread.id,
        teamStates,
      })?.teamState;
}

export function isTeamSnoozeActive(
  teamState: TeamEnvironmentState | null | undefined,
  threadId: ThreadId,
  now: number,
): boolean {
  return Date.parse(teamState?.snoozedByThreadId.get(threadId)?.snoozedUntil ?? "") > now;
}

export function resolveTeamThreadSnoozeEligibility(
  teamState: TeamEnvironmentState,
  threadId: ThreadId,
) {
  const attribution = teamState.attributionByThreadId.get(threadId);
  const member = teamState.currentMember;
  return (
    member?.status === "active" &&
    attribution !== undefined &&
    (attribution.creatorMemberId === member.id || teamState.followedThreadIds.has(threadId))
  );
}

export function isTeamThreadSnoozedForNotification(
  teamState: TeamEnvironmentState | null | undefined,
  threadId: ThreadId,
  now: number,
): boolean {
  return (
    teamState?.followedThreadIds.has(threadId) === true &&
    isTeamSnoozeActive(teamState, threadId, now)
  );
}

export function readTeamThreadPinAccess(
  ref: ScopedThreadRef,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  const location = readTeamThreadLocation(ref.environmentId, ref.threadId, registry);
  if (location === null) return null;
  return {
    ...location,
    canPin:
      location.teamState.currentMember?.status === "active" &&
      registry.get(teamEnvironment.pinThread.permissionAtom(location.teamEnvironmentId)),
  };
}

export function updateTeamThreadPin(
  ref: ScopedThreadRef,
  action: "pin" | "unpin" | "reorder",
  orderKey?: string,
) {
  const access = readTeamThreadPinAccess(ref);
  if (access === null) return null;
  if (action === "reorder")
    return runAtomCommand(appAtomRegistry, teamEnvironment.reorderPinnedThread, {
      environmentId: access.teamEnvironmentId,
      input: { threadId: ref.threadId, orderKey: orderKey ?? "" },
    });
  return runAtomCommand(
    appAtomRegistry,
    action === "pin" ? teamEnvironment.pinThread : teamEnvironment.unpinThread,
    {
      environmentId: access.teamEnvironmentId,
      input: { threadId: ref.threadId, ...(orderKey === undefined ? {} : { orderKey }) },
    },
  );
}

export function readTeamSnoozeActionPermission(
  ref: ScopedThreadRef,
  action: string,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  if (action === "pin" || action === "unpin") return readTeamThreadPinAccess(ref, registry)?.canPin;
  if (action !== "unsnooze" && !action.startsWith("snooze:")) return undefined;
  const access = readTeamThreadSnoozeAccess(ref, registry);
  return action === "unsnooze" ? access?.canUnsnooze : access?.canSnooze;
}
