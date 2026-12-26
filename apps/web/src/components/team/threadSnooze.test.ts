import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TeamId, TeamMemberId, TeamViewId, type TeamPseudo } from "@t3tools/contracts/team";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentSummaries } from "~/state/presentation";
import { teamEnvironment } from "~/state/team";
import { teamNotificationSnoozeAction } from "./notificationSnooze";
import {
  isTeamThreadSnoozedForNotification,
  overlayTeamSidebarThreadSnooze,
  overlayTeamThreadSnooze,
  readTeamSnoozeActionPermission,
} from "./threadSnooze";

const NOW = "2026-06-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const hubEnv = EnvironmentId.make("env-hub");
const localEnv = EnvironmentId.make("env-local");
const teamId = TeamId.make("team-1");
const viewId = TeamViewId.make("view-1");
const aliceId = TeamMemberId.make("member-alice");
const bobId = TeamMemberId.make("member-bob");

function makeTeamState(overrides?: Partial<TeamEnvironmentState>): TeamEnvironmentState {
  const alice = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner" as const,
    status: "active" as const,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      id: teamId,
      name: "Acme",
      teamType: "professional",
      creatorMemberId: null,
      defaultViewId: viewId,
      createdAt: NOW,
      updatedAt: NOW,
    },
    currentMember: alice,
    members: [alice],
    memberById: new Map([[alice.id, alice]]),
    ...overrides,
  };
}

describe("threadSnooze overlays", () => {
  it("preserves local lastVisitedAt on correlated local-synced threads while overlaying visitedAt on direct team threads", () => {
    const syncedThreadId = ThreadId.make("thread-synced");
    const directThreadId = ThreadId.make("thread-direct");
    const state = makeTeamState({
      attributionByThreadId: new Map([
        [
          syncedThreadId,
          {
            threadId: syncedThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: localEnv,
            isLocalSynced: true,
            createdAt: NOW,
          },
        ],
        [
          directThreadId,
          {
            threadId: directThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: hubEnv,
            isLocalSynced: false,
            createdAt: NOW,
          },
        ],
      ]),
      visitedByThreadId: new Map([
        [syncedThreadId, "2026-06-01T11:00:00.000Z"],
        [directThreadId, "2026-06-01T11:30:00.000Z"],
      ]),
      snoozedByThreadId: new Map([
        [
          syncedThreadId,
          {
            threadId: syncedThreadId,
            snoozedUntil: "2026-06-01T14:00:00.000Z",
            snoozedAt: NOW,
            lastSnoozeWakeAt: null,
          },
        ],
      ]),
    });

    const localThread = {
      id: syncedThreadId,
      environmentId: localEnv,
      lastVisitedAt: "2026-06-01T11:55:00.000Z",
      settledOverride: "settled" as const,
    };
    const overlaidLocal = overlayTeamThreadSnooze(localThread, state);
    expect(overlaidLocal.lastVisitedAt).toBe("2026-06-01T11:55:00.000Z");
    expect((overlaidLocal as { snoozedUntil?: string | null }).snoozedUntil).toBe(
      "2026-06-01T14:00:00.000Z",
    );

    const sidebarLocal = overlayTeamSidebarThreadSnooze(localThread, new Map([[hubEnv, state]]));
    expect(sidebarLocal.lastVisitedAt).toBe("2026-06-01T11:55:00.000Z");

    const directThread = {
      id: directThreadId,
      environmentId: hubEnv,
      lastVisitedAt: "2026-06-01T10:00:00.000Z",
      settledOverride: "settled" as const,
    };
    const overlaidDirect = overlayTeamSidebarThreadSnooze(directThread, new Map([[hubEnv, state]]));
    expect(overlaidDirect.lastVisitedAt).toBe("2026-06-01T11:30:00.000Z");
    expect(overlaidDirect.settledOverride).toBe("settled");
  });

  it("clears settledOverride when a thread is pinned", () => {
    const threadId = ThreadId.make("thread-pinned");
    const state = makeTeamState({
      pinnedByThreadId: new Map([[threadId, { threadId, pinnedAt: NOW, pinOrderKey: "a0" }]]),
    });
    const result = overlayTeamThreadSnooze(
      { id: threadId, settledOverride: "settled" as string | null },
      state,
    );
    expect(result.settledOverride).toBeNull();
    expect((result as { pinnedAt?: string | null }).pinnedAt).toBe(NOW);
    expect((result as { pinOrderKey?: string | null }).pinOrderKey).toBe("a0");
  });
});

describe("notification snooze suppression & permission dispatch", () => {
  it("suppresses notifications only when the thread is both followed and unexpired", () => {
    const threadId = ThreadId.make("thread-notif");
    const future = "2026-06-01T13:00:00.000Z";
    const past = "2026-06-01T11:00:00.000Z";

    expect(
      isTeamThreadSnoozedForNotification(
        makeTeamState({
          followedThreadIds: new Set([threadId]),
          snoozedByThreadId: new Map([
            [threadId, { threadId, snoozedUntil: future, snoozedAt: NOW, lastSnoozeWakeAt: null }],
          ]),
        }),
        threadId,
        NOW_MS,
      ),
    ).toBe(true);

    expect(
      isTeamThreadSnoozedForNotification(
        makeTeamState({
          followedThreadIds: new Set(),
          snoozedByThreadId: new Map([
            [threadId, { threadId, snoozedUntil: future, snoozedAt: NOW, lastSnoozeWakeAt: null }],
          ]),
        }),
        threadId,
        NOW_MS,
      ),
    ).toBe(false);

    expect(
      isTeamThreadSnoozedForNotification(
        makeTeamState({
          followedThreadIds: new Set([threadId]),
          snoozedByThreadId: new Map([
            [threadId, { threadId, snoozedUntil: past, snoozedAt: NOW, lastSnoozeWakeAt: null }],
          ]),
        }),
        threadId,
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("dispatches readTeamSnoozeActionPermission across pin, unpin, unsnooze, snooze:*, and unknown actions", () => {
    const threadId = ThreadId.make("thread-dispatch");
    const state = makeTeamState({
      attributionByThreadId: new Map([
        [
          threadId,
          {
            threadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: hubEnv,
            isLocalSynced: false,
            createdAt: NOW,
          },
        ],
      ]),
      snoozedByThreadId: new Map([
        [
          threadId,
          {
            threadId,
            snoozedUntil: "2026-06-01T14:00:00.000Z",
            snoozedAt: NOW,
            lastSnoozeWakeAt: null,
          },
        ],
      ]),
    });

    const registry = AtomRegistry.make({
      initialValues: [
        [environmentSummaries.connectedEnvironmentIdsAtom, new Set([hubEnv])],
        [teamEnvironment.state(hubEnv), AsyncResult.success(state)],
        [teamEnvironment.pinThread.permissionAtom(hubEnv), true],
        [teamEnvironment.snoozeThread.permissionAtom(hubEnv), true],
        [teamEnvironment.unsnoozeThread.permissionAtom(hubEnv), false],
      ],
    });
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
    const ref = { environmentId: hubEnv, threadId };

    expect(readTeamSnoozeActionPermission(ref, "pin", registry)).toBe(true);
    expect(readTeamSnoozeActionPermission(ref, "unpin", registry)).toBe(true);
    expect(readTeamSnoozeActionPermission(ref, "snooze:1h", registry)).toBe(true);
    expect(readTeamSnoozeActionPermission(ref, "unsnooze", registry)).toBe(false);
    expect(readTeamSnoozeActionPermission(ref, "archive", registry)).toBeUndefined();
  });

  it("gates toast Snooze eligibility and falls back to +1h when no snooze presets exist", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };

    const colleagueThreadId = ThreadId.make("thread-colleague");
    const ownThreadId = ThreadId.make("thread-own");
    const state = makeTeamState({
      followedThreadIds: new Set([colleagueThreadId]),
      attributionByThreadId: new Map([
        [
          colleagueThreadId,
          {
            threadId: colleagueThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: "bob" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: hubEnv,
            isLocalSynced: false,
            createdAt: NOW,
          },
        ],
        [
          ownThreadId,
          {
            threadId: ownThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: hubEnv,
            isLocalSynced: false,
            createdAt: NOW,
          },
        ],
      ]),
    });

    const registry = AtomRegistry.make({
      initialValues: [
        [environmentSummaries.connectedEnvironmentIdsAtom, new Set([hubEnv])],
        [teamEnvironment.state(hubEnv), AsyncResult.success(state)],
        [teamEnvironment.snoozeThread.permissionAtom(hubEnv), true],
      ],
    });
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };

    const blockedThread = {
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      pendingGuestMessageCount: 0,
      latestUserMessageAt: NOW,
      latestTurn: null,
      latestRun: null,
      session: null,
      runtime: null,
      source: null,
    } as unknown as Parameters<typeof teamNotificationSnoozeAction>[5];
    const updateSnooze = vi.fn(async () => AsyncResult.success(undefined as never));

    expect(
      teamNotificationSnoozeAction(
        registry,
        hubEnv,
        ownThreadId,
        "locale",
        vi.fn(),
        blockedThread,
        {
          resolvePresets: () => [],
          updateSnooze: updateSnooze as never,
        },
      ),
    ).toEqual({});

    // Followed colleague thread bypasses canSnooze check and uses +1h fallback when presets are empty.
    const dismiss = vi.fn();
    const fallbackAction = teamNotificationSnoozeAction(
      registry,
      hubEnv,
      colleagueThreadId,
      "24-hour",
      dismiss,
      blockedThread,
      {
        resolvePresets: () => [],
        updateSnooze: updateSnooze as never,
      },
    );
    expect(fallbackAction.secondaryActionProps).toBeDefined();
    fallbackAction.secondaryActionProps?.onClick();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(updateSnooze).toHaveBeenLastCalledWith(
      registry,
      hubEnv,
      colleagueThreadId,
      "2026-06-01T13:00:00.000Z",
    );

    // When a preset is available, uses the first preset's snoozedUntil.
    const presetAction = teamNotificationSnoozeAction(
      registry,
      hubEnv,
      colleagueThreadId,
      "24-hour",
      vi.fn(),
      undefined,
      {
        resolvePresets: () => [
          {
            id: "tomorrow",
            label: "Tomorrow",
            whenLabel: "Tomorrow 09:00",
            snoozedUntil: "2026-06-02T09:00:00.000Z",
          },
        ],
        updateSnooze: updateSnooze as never,
      },
    );
    presetAction.secondaryActionProps?.onClick();
    expect(updateSnooze).toHaveBeenLastCalledWith(
      registry,
      hubEnv,
      colleagueThreadId,
      "2026-06-02T09:00:00.000Z",
    );
  });
});
