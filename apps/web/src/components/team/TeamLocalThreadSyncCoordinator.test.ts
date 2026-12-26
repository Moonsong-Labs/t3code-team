import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TeamViewId } from "@t3tools/contracts/team";
import { describe, expect, it, vi } from "vite-plus/test";

import { m } from "~/i18n/messages";
import {
  clearLocalThreadAccess,
  prepareTeamThreadAccess,
  readLocalThreadAccess,
} from "~/state/team";
import {
  formatTeamThreadEnvBlockReason,
  teamInaccessibleEnvironmentBannerItem,
} from "./teamComposerBanner";
import {
  createStreamingSyncThrottleController,
  isLocalSyncConversationMessage,
  isLocalSyncDetailSettledForShell,
  STREAMING_SYNC_THROTTLE_MS,
} from "./TeamLocalThreadSyncCoordinator";

it("local sharing excludes private workflow scripts and system instructions before sync", () => {
  const conversation = [
    { role: "user", text: "Shared question" },
    { role: "assistant", text: "Shared answer" },
    { role: "user", text: "PRIVATE_WORKFLOW_SCRIPT", workflowScript: true },
    { role: "system", text: "PRIVATE_SYSTEM_INSTRUCTIONS" },
  ];
  expect(
    conversation.filter(isLocalSyncConversationMessage).map((message) => message.text),
  ).toEqual(["Shared question", "Shared answer"]);
});

describe("TeamLocalThreadSyncCoordinator streaming throttle (P2-11)", () => {
  it("flushes immediately on turn start, coalesces rapid streaming deltas, and flushes immediately on terminal state / visibility / unmount", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 10_000;
      const flushes: Array<{ readonly key: string; readonly at: number }> = [];
      const controller = createStreamingSyncThrottleController({
        throttleMs: STREAMING_SYNC_THROTTLE_MS,
        now: () => nowMs,
        onFlush: (key) => {
          flushes.push({ key, at: nowMs });
        },
      });

      const key = "team-env\0thread-1";

      // 1. Turn starts (inactive -> active): flushes immediately (leading sync).
      controller.schedule(key, { isActive: true });
      expect(flushes).toHaveLength(1);
      expect(flushes[0]?.at).toBe(10_000);

      // 2. Rapid burst of 10 streaming deltas over 300ms: coalesced into zero immediate RPCs.
      for (let i = 1; i <= 10; i += 1) {
        nowMs += 30;
        controller.schedule(key, { isActive: true });
      }
      expect(flushes).toHaveLength(1);

      // 3. Advancing past the trailing throttle window (720ms from first delta at 10_030) fires exactly 1 trailing flush.
      nowMs = 10_750;
      vi.advanceTimersByTime(720);
      expect(flushes).toHaveLength(2);
      expect(flushes[1]?.at).toBe(10_750);

      // 4. Another delta schedules a trailing timer, then turn completes (isActive: false) -> flushes immediately!
      nowMs = 10_850;
      controller.schedule(key, { isActive: true });
      expect(flushes).toHaveLength(2);

      nowMs = 10_900;
      controller.schedule(key, { isActive: false });
      expect(flushes).toHaveLength(3);
      expect(flushes[2]?.at).toBe(10_900);

      // Advancing time after terminal flush does NOT trigger a duplicate trailing flush.
      nowMs = 12_000;
      vi.advanceTimersByTime(2_000);
      expect(flushes).toHaveLength(3);

      // 5. Next turn starts -> immediate leading flush, then mid-stream delta -> flushed immediately on visibility hide.
      controller.schedule(key, { isActive: true });
      expect(flushes).toHaveLength(4);
      nowMs = 12_100;
      controller.schedule(key, { isActive: true });
      expect(flushes).toHaveLength(4);
      controller.flushAllPending();
      expect(flushes).toHaveLength(5);

      // 6. Another pending delta is flushed on dispose (unmount).
      nowMs = 12_200;
      controller.schedule(key, { isActive: true });
      expect(flushes).toHaveLength(5);
      controller.dispose();
      expect(flushes).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Team creator-aware own_local_mirror banner (P1-7)", () => {
  it("uses info variant for own_local_mirror vs warning for other_member_local and distinguishes connected vs offline", () => {
    const onOpenLocalThread = vi.fn();
    const onForkThread = vi.fn();
    const onEnterNoteMode = vi.fn();

    const connectedBanner = teamInaccessibleEnvironmentBannerItem({
      envAccess: {
        canExecute: false,
        reason: "own_local_mirror",
        environmentLabel: "Alice Laptop",
      },
      ownerPseudo: "alice",
      environmentLabel: "Alice Laptop",
      canLeaveNote: false,
      onOpenLocalThread,
      onForkThread,
      onEnterNoteMode,
      resolve: m,
    });
    expect(connectedBanner?.variant).toBe("info");
    expect(connectedBanner?.description).not.toBe(
      formatTeamThreadEnvBlockReason(
        { canExecute: false, reason: "own_local_mirror", environmentLabel: "Alice Laptop" },
        "alice",
        m,
        { canOpenLocalThread: false },
      ),
    );

    const colleagueBanner = teamInaccessibleEnvironmentBannerItem({
      envAccess: {
        canExecute: false,
        reason: "other_member_local",
        environmentLabel: "Alice Laptop",
      },
      ownerPseudo: "alice",
      environmentLabel: "Alice Laptop",
      canLeaveNote: true,
      onForkThread,
      onEnterNoteMode,
      resolve: m,
    });
    expect(colleagueBanner?.variant).toBe("warning");
    expect(
      formatTeamThreadEnvBlockReason({ canExecute: true, reason: "ok" }, "alice", m),
    ).toBeNull();
  });
});

describe("isLocalSyncDetailSettledForShell", () => {
  it("keeps the detail subscription open until the detail stream catches up with a completed shell run", () => {
    const completedShell = {
      deletedAt: null,
      latestRun: {
        runId: RunId.make("run-1"),
        status: "completed" as const,
        requestedAt: "2026-09-13T07:00:00.000Z",
        startedAt: "2026-09-13T07:00:01.000Z",
        completedAt: "2026-09-13T07:01:00.000Z",
        assistantMessageId: null,
      },
    };
    expect(isLocalSyncDetailSettledForShell(completedShell, null)).toBe(false);
    expect(isLocalSyncDetailSettledForShell(completedShell, { runs: [] })).toBe(false);
    expect(
      isLocalSyncDetailSettledForShell(completedShell, {
        runs: [{ id: "run-1", status: "running", completedAt: null }],
      }),
    ).toBe(false);
    expect(
      isLocalSyncDetailSettledForShell(completedShell, {
        runs: [{ id: "run-1", status: "completed", completedAt: null }],
      }),
    ).toBe(false);
    expect(
      isLocalSyncDetailSettledForShell(completedShell, {
        runs: [{ id: "run-1", status: "completed", completedAt: "2026-09-13T07:01:00.000Z" }],
      }),
    ).toBe(true);
    expect(
      isLocalSyncDetailSettledForShell(
        {
          deletedAt: null,
          latestRun: { ...completedShell.latestRun, status: "rolled_back" as const },
        },
        {
          runs: [{ id: "run-1", status: "completed", completedAt: "2026-09-13T07:01:00.000Z" }],
        },
      ),
    ).toBe(false);
    expect(
      isLocalSyncDetailSettledForShell(
        { deletedAt: "2026-09-13T07:02:00.000Z", latestRun: completedShell.latestRun },
        null,
      ),
    ).toBe(true);
  });
});

describe("Local thread access", () => {
  it("splits direct team env bootstrap options from local mirror persisted access", () => {
    const local = EnvironmentId.make("local");
    const team = EnvironmentId.make("team");
    const thread = ThreadId.make("thread-lock-a");
    const viewId = TeamViewId.make("view-eng");

    // Direct team environment: returns inline teamViewId/teamLocked without writing local mirror map.
    expect(
      prepareTeamThreadAccess(team, thread, { teamEnvironmentId: team, viewId, locked: true }),
    ).toEqual({ teamViewId: viewId, teamLocked: true });
    expect(readLocalThreadAccess(team, thread)).toBeNull();
    expect(
      prepareTeamThreadAccess(team, thread, {
        teamEnvironmentId: team,
        viewId: null,
        locked: false,
      }),
    ).toEqual({});
    expect(prepareTeamThreadAccess(team, thread, null)).toEqual({});

    // Local environment targeting a remote team: persists View & Lock locally and returns empty inline bootstrap.
    const access = { teamEnvironmentId: team, viewId, locked: true };
    expect(prepareTeamThreadAccess(local, thread, access)).toEqual({});
    expect(readLocalThreadAccess(local, thread)).toEqual(access);
    expect(readLocalThreadAccess(team, thread)).toBeNull();
    clearLocalThreadAccess(local, thread);
    expect(readLocalThreadAccess(local, thread)).toBeNull();
  });
});
