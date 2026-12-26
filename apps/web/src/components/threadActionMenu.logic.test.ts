import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { TeamViewId } from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("hides mutation actions for Personal peers even with full host operate permission", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      readOnlyPersonalPeer: true,
      canTriageSnooze: true,
      canFind: true,
      teamFollow: { isFollowing: false },
    });
    expect(items.map((item) => item.id)).toContain("follow");
    expect(items.map((item) => item.id)).toContain("snooze");
    expect(items.map((item) => item.id)).not.toContain("rename");
    expect(items.map((item) => item.id)).not.toContain("archive");
    expect(items.map((item) => item.id)).not.toContain("delete");
  });
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("includes follow/unfollow for colleagues' team threads and keeps them available to read-only viewers", () => {
    const ownItems = buildThreadActionMenuItems({ ...baseState, teamFollow: null });
    expect(ownItems.map((item) => item.id)).not.toContain("follow");
    expect(ownItems.map((item) => item.id)).not.toContain("unfollow");

    const unfollowed = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      teamFollow: { isFollowing: false },
    });
    const followItem = unfollowed.find((item) => item.id === "follow");
    expect(followItem).toMatchObject({ id: "follow", icon: "bell" });
    expect(followItem?.disabled).not.toBe(true);

    const followed = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      teamFollow: { isFollowing: true },
    });
    const unfollowItem = followed.find((item) => item.id === "unfollow");
    expect(unfollowItem).toMatchObject({ id: "unfollow", icon: "bell-off" });
    expect(unfollowItem?.disabled).not.toBe(true);
  });

  it("includes team view submenu and lock/unlock controls when permitted", () => {
    const defaultViewId = TeamViewId.make("view-default");
    const staffViewId = TeamViewId.make("view-staff");
    const items = buildThreadActionMenuItems({
      ...baseState,
      teamView: {
        currentViewId: defaultViewId,
        views: [
          { id: defaultViewId, name: "Default" },
          { id: staffViewId, name: "Staff Only" },
        ],
      },
      teamLock: { isLocked: false },
    });

    const viewMenu = items.find((item) => item.id === "team-view");
    expect(viewMenu?.children).toEqual([
      { id: `team-view:${defaultViewId}`, label: "Default", checked: true },
      { id: `team-view:${staffViewId}`, label: "Staff Only", checked: false },
    ]);
    expect(items.find((item) => item.id === "team-lock")).toMatchObject({
      id: "team-lock",
      icon: "lock",
    });

    const lockedItems = buildThreadActionMenuItems({
      ...baseState,
      teamLock: { isLocked: true },
    });
    expect(lockedItems.find((item) => item.id === "team-unlock")).toMatchObject({
      id: "team-unlock",
      icon: "unlock",
    });
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("includes team actions, respects per-member pin/snooze triage, and filters personal peers", () => {
    const viewId = TeamViewId.make("view-default");
    const teamItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: false,
      canTriagePin: true,
      canTriageSnooze: true,
      teamFollow: { isFollowing: false },
      teamView: { currentViewId: viewId, views: [{ id: viewId, name: "Default" }] },
      teamLock: { isLocked: false },
      confirmsDelete: false,
    });
    expect(teamItems.find((item) => item.id === "pin")?.disabled).toBeFalsy();
    expect(teamItems.find((item) => item.id === "snooze")?.disabled).toBeFalsy();
    expect(teamItems.find((item) => item.id === "settle")?.disabled).toBe(true);
    expect(teamItems.map((item) => item.id)).toEqual(
      expect.arrayContaining(["follow", "team-view", "team-lock"]),
    );

    const peerItems = buildSidebarThreadMenuItems({
      ...baseState,
      readOnlyPersonalPeer: true,
      canTriageSnooze: true,
      teamFollow: { isFollowing: true },
      confirmsDelete: false,
    });
    expect(peerItems.map((item) => item.id)).toEqual(["snooze", "mark-unread", "unfollow", "copy"]);
    expect(peerItems[0]?.separatorBefore).toBeFalsy();
  });
});
