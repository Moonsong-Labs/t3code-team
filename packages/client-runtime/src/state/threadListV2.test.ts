import { EnvironmentId, ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";
import { hasUnreadLatestEvent } from "./threadStatus.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });
});

describe("hasUnreadLatestEvent", () => {
  const baseThread = {
    latestRun: {
      runId: RunId.make("run-1"),
      assistantMessageId: null,
      status: "completed" as const,
      requestedAt: "2026-06-01T10:00:00.000Z",
      startedAt: "2026-06-01T10:00:01.000Z",
      completedAt: "2026-06-01T10:05:00.000Z",
    },
    latestUserMessageAt: "2026-06-01T10:00:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    updatedAt: "2026-06-01T10:05:00.000Z",
    settledOverride: null as "settled" | "active" | null,
    snoozedUntil: null as string | null,
    lastSnoozeWakeAt: null as string | null,
    lastVisitedAt: "2026-06-01T10:00:00.000Z" as string | null,
  };

  it("detects unseen completions, mark-unread rewinds, failures, wakes, pending requests, and new user messages", () => {
    expect(hasUnreadLatestEvent(baseThread, { now: NOW })).toBe(true);
    expect(
      hasUnreadLatestEvent(
        { ...baseThread, lastVisitedAt: "2026-06-01T10:05:00.000Z" },
        { now: NOW },
      ),
    ).toBe(false);
    // Imported historical threads (lastVisitedAt: null) stay read.
    expect(hasUnreadLatestEvent({ ...baseThread, lastVisitedAt: null }, { now: NOW })).toBe(false);
    // Settled thread with an unseen completion remains unread so it stays in the Settled shelf.
    expect(hasUnreadLatestEvent({ ...baseThread, settledOverride: "settled" }, { now: NOW })).toBe(
      true,
    );
    // Unseen run failure is unread until visited.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "failed" as const },
          lastVisitedAt: null,
        },
        { now: NOW },
      ),
    ).toBe(true);
    // Actively snoozed threads stay muted until wake time.
    expect(
      hasUnreadLatestEvent(
        { ...baseThread, snoozedUntil: "2026-06-03T00:00:00.000Z" },
        { now: NOW },
      ),
    ).toBe(false);
    // Woken thread is unread until visited past wake time.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          lastVisitedAt: "2026-06-01T10:06:00.000Z",
          snoozedUntil: "2026-06-01T12:00:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    // Unseen pending approval/input is unread until visited.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-06-01T10:07:00.000Z",
          lastVisitedAt: "2026-06-01T10:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    // Unseen user message on a working thread is unread until visited.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          latestUserMessageAt: "2026-06-01T10:08:00.000Z",
          lastVisitedAt: "2026-06-01T10:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          latestUserMessageAt: "2026-06-01T10:08:00.000Z",
          lastVisitedAt: "2026-06-01T10:08:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
    // An older seen question must not suppress a newer guest/approval attention signal.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          hasPendingUserInput: true,
          pendingUserInputAt: "2026-06-01T10:04:00.000Z",
          pendingGuestMessageCount: 1,
          updatedAt: "2026-06-01T10:07:00.000Z",
          lastVisitedAt: "2026-06-01T10:05:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    // An active child subagent request is unread until visited at or after the child's request timestamp.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          pendingSubagentRequest: "approval" as const,
          pendingSubagentRequestAt: "2026-06-01T10:06:00.000Z",
          updatedAt: "2026-06-01T10:05:00.000Z",
          lastVisitedAt: "2026-06-01T10:05:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          latestRun: { ...baseThread.latestRun, status: "running" as const, completedAt: null },
          pendingSubagentRequest: "approval" as const,
          pendingSubagentRequestAt: "2026-06-01T10:06:00.000Z",
          updatedAt: "2026-06-01T10:05:00.000Z",
          lastVisitedAt: "2026-06-01T10:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
    // Personal Team text-only shared threads use updatedAt vs member lastVisitedAt.
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          providerInstanceId: "shared-context",
          latestRun: null,
          latestUserMessageAt: null,
          updatedAt: "2026-06-01T10:09:00.000Z",
          lastVisitedAt: "2026-06-01T10:05:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
    expect(
      hasUnreadLatestEvent(
        {
          ...baseThread,
          providerInstanceId: "shared-context",
          latestRun: null,
          latestUserMessageAt: null,
          updatedAt: "2026-06-01T10:09:00.000Z",
          lastVisitedAt: "2026-06-01T10:09:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
  });
});
