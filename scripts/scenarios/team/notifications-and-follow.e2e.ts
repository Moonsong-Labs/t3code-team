// oxlint-disable effecttsgo/node-builtin-import -- The scenario registers a local dual-mode ACP probe script and coordinates turn release files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { startTeamTopology } from "./topology.ts";
import { openTeamInviteForm, selectTeamWorkspace } from "./ui-helpers.ts";

// Dual-mode ACP probe: completes immediately unless the prompt contains HOLD_TURN,
// in which case it writes `held-turn-started` and waits for `held-turn-release`.
const DUAL_MODE_PROBE_ACP_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

let sessionId = "dual-probe-session-" + process.pid;
let turnNum = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");

const extractPromptText = (params) => {
  if (!params || !Array.isArray(params.prompt)) return "";
  return params.prompt
    .map((block) => (block && typeof block.text === "string" ? block.text : ""))
    .join("\\n");
};

const waitForRelease = () =>
  new Promise((resolve) => {
    const signalPath = join(process.cwd(), "held-turn-release");
    const check = () => {
      if (existsSync(signalPath)) resolve();
      else setTimeout(check, 25);
    };
    check();
  });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) continue;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: {} },
        authMethods: [],
        agentInfo: { name: "Dual Mode Probe", version: "1.0.0" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/load") {
    if (params && typeof params.sessionId === "string") sessionId = params.sessionId;
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    turnNum += 1;
    const promptText = extractPromptText(params);
    if (promptText.includes("HOLD_TURN")) {
      writeFileSync(join(process.cwd(), "held-turn-started"), "started", "utf8");
      await waitForRelease();
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "HELD_TURN_DONE" },
          },
        },
      });
    } else {
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PROBE_DONE_" + turnNum },
          },
        },
      });
    }
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test("follow/unfollow, per-member toast snooze isolation, mid-turn follow notification, and per-member Done badge clearing", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    teamServerSettingsPatch: { promptSuggestionsEnabled: false },
    members: [
      { pseudo: "charlie", role: "owner" },
      { pseudo: "alice", role: "regular" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const charlie = topology.member("charlie");
  const alice = topology.member("alice");
  const bob = topology.member("bob");

  const project = await topology.teamServer.project("team-app");
  const probeScriptPath = NodePath.join(topology.teamServer.home, "dual-mode-probe.mjs");
  NodeFS.writeFileSync(probeScriptPath, DUAL_MODE_PROBE_ACP_SCRIPT, "utf8");

  // Observe Charlie's Team Server WS frames so Phase 2 can deterministically await Charlie's
  // post-completion `thread.visit` acknowledgement without sleeps.
  let trackCharliePostReleaseVisit = false;
  let charlieVisitAckCount = 0;
  const pendingCharlieVisitIds = new Set<string>();
  const unwrapRpcFrames = (raw: string): ReadonlyArray<Record<string, unknown>> => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
        );
      }
      if (typeof parsed === "object" && parsed !== null) {
        return [parsed as Record<string, unknown>];
      }
    } catch {
      // Ignore non-JSON frames.
    }
    return [];
  };
  charlie.page.on("websocket", (ws) => {
    ws.on("framesent", (frame) => {
      if (!trackCharliePostReleaseVisit || typeof frame.payload !== "string") return;
      if (!frame.payload.includes('"thread.visit"')) return;
      for (const message of unwrapRpcFrames(frame.payload)) {
        if (JSON.stringify(message).includes('"thread.visit"') && message.id !== undefined) {
          pendingCharlieVisitIds.add(String(message.id));
        }
      }
    });
    ws.on("framereceived", (frame) => {
      if (pendingCharlieVisitIds.size === 0 || typeof frame.payload !== "string") return;
      for (const message of unwrapRpcFrames(frame.payload)) {
        const ackId = message.requestId ?? message.id;
        if (ackId !== undefined && pendingCharlieVisitIds.delete(String(ackId))) {
          charlieVisitAckCount += 1;
        }
      }
    });
  });

  // 1. Charlie pairs with the Team Server, initializes the team, and invites Alice & Bob.
  await charlie.pairWithRemoteServer({
    host: topology.teamServer.origin,
    pairingToken: topology.teamServer.pairingToken,
  });

  await charlie.open("/settings/teams");
  await charlie.page.getByTestId("team-server-select").click();
  await charlie.page.getByRole("option", { name: /Team Server/ }).click();

  await charlie.page.getByTestId("team-init-name").fill("Acme Engineering");
  await charlie.page.getByTestId("team-init-pseudo").fill("charlie");
  await charlie.page.getByTestId("team-type-select").click();
  await charlie.page.getByRole("option", { name: "Professional Team", exact: true }).click();
  await charlie.page.getByTestId("team-init-submit").click();
  await charlie.page.getByTestId("teams-settings-tabs").waitFor({ state: "visible" });
  await configureTeamApiProbe({
    topology,
    owner: charlie,
    source: ProviderInstanceId.make("scenario-dual-api"),
    script: probeScriptPath,
  });
  await charlie.page
    .getByTestId("team-member-charlie")
    .waitFor({ state: "visible", timeout: 15_000 });

  for (const [pseudo, member] of [
    ["alice", alice],
    ["bob", bob],
  ] as const) {
    await openTeamInviteForm(charlie.page);
    await charlie.page.getByTestId("team-invite-pseudo-input").fill(pseudo);
    await charlie.page.getByTestId("team-invite-create").click();
    const joinLink = charlie.page.getByTestId("team-invite-weblink");
    await expect.poll(() => joinLink.inputValue()).toContain(`pseudo=${pseudo}`);
    const url = new URL(await joinLink.inputValue());
    await member.page.goto(`${member.origin}${url.pathname}${url.search}${url.hash}`, {
      waitUntil: "domcontentloaded",
    });
    await member.page.getByTestId("team-join-submit").click();
    await selectTeamWorkspace(member.page, true);
    await member.page.getByTestId("team-colleagues-toggle").waitFor({ state: "visible" });
  }

  await bob.open("/settings/general");
  const notificationSelect = bob.page.getByLabel("Thread notifications");
  await notificationSelect.waitFor({ state: "visible", timeout: 15_000 });
  await notificationSelect.click();
  await bob.page.getByRole("option", { name: "Notifications only" }).click();

  // Navigate Bob back to the main workspace, enable colleagues view BEFORE Turn 1 so his sidebar
  // reflects Charlie's thread live, then simulate an unfocused window.
  await bob.open("/");
  await bob.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-colleagues-toggle").click();
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")).toBe(
    "true",
  );
  await bob.clearNotifications();
  await bob.setWindowFocused(false);

  // PHASE 1: Unfollowed 0-notif, Follow + per-member Snooze isolation, Unfollow.
  await charlie.open("/");
  await selectTeamWorkspace(charlie.page);
  await charlie.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await charlie.page.getByRole("button", { name: "New thread" }).first().click();

  const charlieComposer = charlie.page.locator('[contenteditable="true"]').first();
  await charlieComposer.waitFor({ state: "visible", timeout: 15_000 });
  await charlieComposer.click();
  await charlieComposer.fill("Release checklist");
  await charlieComposer.press("Enter");

  const assistantMessages = (page: typeof charlie.page) =>
    page.locator('[data-message-role="assistant"]');
  const sendFollowUp = async (prompt: string) => {
    const messages = assistantMessages(charlie.page);
    const previousId = await messages.last().getAttribute("data-message-id");
    await charlieComposer.fill(prompt);
    await charlieComposer.press("Enter");
    await expect
      .poll(() => messages.last().getAttribute("data-message-id"), {
        timeout: 25_000,
      })
      .not.toBe(previousId);
    await charlie.page.getByRole("button", { name: "Stop generation" }).waitFor({
      state: "hidden",
      timeout: 25_000,
    });
    return messages.last().getAttribute("data-message-id");
  };

  await expect
    .poll(
      async () =>
        (await charlie.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("charlie: Release checklist");
  await assistantMessages(charlie.page).last().waitFor({ state: "visible" });
  await charlie.page.getByRole("button", { name: "Stop generation" }).waitFor({ state: "hidden" });

  // Charlie's own thread does NOT show a Follow button in her header.
  expect(await charlie.page.getByTestId("team-thread-follow-button").count()).toBe(0);

  const bobSidebar = bob.page.locator("aside, [data-sidebar='sidebar']").first();
  const bobThreadRow = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Release checklist" })
    .first();
  await expect
    .poll(async () => (await bobThreadRow.textContent().catch(() => "")) ?? "", {
      timeout: 20_000,
    })
    .toContain("charlie: Release checklist");
  await bobThreadRow.focus();
  await bobThreadRow.press("Enter");
  await assistantMessages(bob.page).last().waitFor({ state: "visible" });
  expect(await bob.notifications()).toEqual([]);

  // Bob refocuses and clicks Follow.
  await bob.setWindowFocused(true);
  const followButton = bob.page.getByTestId("team-thread-follow-button");
  await followButton.waitFor({ state: "visible", timeout: 15_000 });
  expect(await followButton.getAttribute("aria-pressed")).toBe("false");
  await followButton.click();
  await expect
    .poll(async () => await followButton.getAttribute("aria-pressed"), { timeout: 15_000 })
    .toBe("true");

  await bob.page
    .getByTestId("team-thread-followed-badge")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
  expect(await bob.page.getByTestId("team-followed-count-badge").count()).toBe(0);
  await bob.page.getByTestId("team-followed-filter-toggle").click();
  expect(
    await bob.page.getByTestId("team-followed-filter-toggle").getAttribute("aria-selected"),
  ).toBe("true");
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")).toBe(
    "false",
  );
  await expect
    .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 15_000 })
    .not.toContain("charlie: Release checklist");
  await bob.page.getByTestId("team-me-filter-tab").click();

  await alice.open("/settings/general");
  const aliceNotificationSelect = alice.page.getByLabel("Thread notifications");
  await aliceNotificationSelect.waitFor({ state: "visible", timeout: 15_000 });
  await aliceNotificationSelect.click();
  await alice.page.getByRole("option", { name: "Notifications only" }).click();
  await alice.page.getByRole("switch", { name: "In-app notifications" }).click();
  await alice.open("/");
  await alice.page.getByTestId("team-colleagues-toggle").click();
  const aliceThreadRow = alice.page
    .locator("[data-sidebar-row]", { hasText: "Release checklist" })
    .first();
  await aliceThreadRow.press("Enter");
  const aliceFollow = alice.page.getByTestId("team-thread-follow-button");
  await aliceFollow.click();
  await expect.poll(() => aliceFollow.getAttribute("aria-pressed")).toBe("true");
  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  await alice.page.waitForURL(/\/draft\//);
  await alice.setWindowFocused(true);

  // Turn 2: Bob receives notification, Alice snoozes from toast (isolated from Bob).
  await bob.clearNotifications();
  await bob.setWindowFocused(false);
  await sendFollowUp("Second update for followers");

  await alice.page.getByRole("button", { name: "Snooze", exact: true }).click();

  await expect
    .poll(async () => (await bob.notifications()).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(1);
  const afterFollowNotifications = await bob.notifications();
  expect(afterFollowNotifications.some((n) => n.body.includes("charlie: Release checklist"))).toBe(
    true,
  );

  await alice.page.getByRole("button", { name: /^Snoozed/ }).click();
  await aliceThreadRow
    .getByRole("button", { name: "Wake thread now" })
    .waitFor({ state: "attached" });
  expect(await bobThreadRow.getByRole("button", { name: "Wake thread now" }).count()).toBe(0);

  // Turn 3: While Alice snoozes (with desktop notifications enabled and window unfocused), Bob gets notified and Alice stays silent.
  const readAliceReleaseRun = () =>
    alice.page.evaluate(`(async () => {
      const { readThreadShells } = await import("/src/state/entities.ts");
      const entry = readThreadShells().find((s) => s.title.includes("Release checklist"));
      const run = entry?.latestRun;
      return run ? { runId: run.runId, status: run.status } : null;
    })()`) as Promise<{ readonly runId: string; readonly status: string } | null>;
  const beforeTurn3Run = await readAliceReleaseRun();
  expect(beforeTurn3Run?.status).toBe("completed");

  await alice.clearNotifications();
  await bob.clearNotifications();
  await alice.setWindowFocused(false);
  await sendFollowUp("Third update while Alice snoozes");
  await expect.poll(async () => (await bob.notifications()).length).toBeGreaterThan(0);
  await expect
    .poll(
      async () => {
        const run = await readAliceReleaseRun();
        return run !== null && run.runId !== beforeTurn3Run?.runId && run.status === "completed";
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await alice.page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  expect(await alice.notifications()).toEqual([]);

  // Turn 4: Alice wakes (unsnoozes) the thread -> receives desktop notification (positive control for Alice's desktop notifications),
  //         while Bob unfollows -> receives 0 notifications while live transcript still updates.
  await alice.setWindowFocused(true);
  await aliceThreadRow.getByRole("button", { name: "Wake thread now" }).click();
  await expect
    .poll(() => aliceThreadRow.getByRole("button", { name: "Wake thread now" }).count())
    .toBe(0);
  await alice.clearNotifications();
  await alice.setWindowFocused(false);

  await bob.setWindowFocused(true);
  await followButton.click();
  await expect
    .poll(async () => await followButton.getAttribute("aria-pressed"), { timeout: 15_000 })
    .toBe("false");
  await bob.clearNotifications();
  await bob.setWindowFocused(false);

  const responseId = await sendFollowUp("Fourth update after unfollow");
  const jumpToEnd = bob.page.locator("[data-scroll-to-end]");
  await expect
    .poll(async () => {
      if (await jumpToEnd.isVisible()) await jumpToEnd.press("Enter");
      return assistantMessages(bob.page)
        .and(bob.page.locator(`[data-message-id="${responseId}"]`))
        .count();
    })
    .toBe(1);
  await expect
    .poll(async () => (await alice.notifications()).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(1);
  expect(
    (await alice.notifications()).some((n) => n.body.includes("charlie: Release checklist")),
  ).toBe(true);
  expect(await bob.notifications()).toEqual([]);

  // PHASE 2: Charlie starts a held turn -> Bob follows mid-turn via Working shelf ->
  //          Charlie's visit does NOT clear Bob's Done badge/notification ->
  //          GAP 3: Bob's own visit DOES clear Bob's Done badge without affecting Charlie!
  await bob.setWindowFocused(true);
  await bob.page.getByTestId("team-colleagues-toggle").click();

  await charlie.page.getByRole("button", { name: "New thread" }).first().click();
  await charlieComposer.waitFor({ state: "visible", timeout: 15_000 });
  await charlieComposer.click();
  await charlieComposer.fill("Long running deployment HOLD_TURN");
  await charlieComposer.press("Enter");

  const startedFlag = NodePath.join(project, "held-turn-started");
  await expect.poll(() => NodeFS.existsSync(startedFlag), { timeout: 25_000 }).toBe(true);

  const workingToggle = bobSidebar.getByRole("button", { name: /Working/ }).first();
  await workingToggle.waitFor({ state: "visible", timeout: 20_000 });
  await expect
    .poll(
      async () => {
        const text = (await workingToggle.textContent().catch(() => "")) ?? "";
        return /\b[1-9]\d*\b/.test(text.replace(/Working/i, " "));
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  await expect
    .poll(
      async () => {
        if ((await workingToggle.getAttribute("aria-expanded")) !== "true") {
          await workingToggle.click();
        }
        return (await bobSidebar.textContent({ timeout: 1000 }).catch(() => "")) ?? "";
      },
      { timeout: 20_000 },
    )
    .toContain("charlie: Long running deployment HOLD_TURN");
  const bobHeldRow = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Long running deployment HOLD_TURN" })
    .first();
  await bobHeldRow.click();

  const heldFollowButton = bob.page.getByTestId("team-thread-follow-button");
  await heldFollowButton.waitFor({ state: "visible", timeout: 15_000 });
  expect(await heldFollowButton.getAttribute("aria-pressed")).toBe("false");
  await heldFollowButton.click();
  await expect
    .poll(async () => await heldFollowButton.getAttribute("aria-pressed"), { timeout: 15_000 })
    .toBe("true");

  await bob.clearNotifications();
  await bob.page.evaluate(() => {
    const closedTags: string[] = [];
    (globalThis as unknown as { __t3ClosedTags: string[] }).__t3ClosedTags = closedTags;
    const OrigNotif = globalThis.Notification;
    const origClose = OrigNotif.prototype.close;
    OrigNotif.prototype.close = function close(this: { tag?: string }) {
      closedTags.push(this.tag ?? "");
      return origClose.call(this);
    };
  });
  await bob.setWindowFocused(false);
  await bob.page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
  });

  await charlie.setWindowFocused(true);
  await charlie.page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  trackCharliePostReleaseVisit = true;
  NodeFS.writeFileSync(NodePath.join(project, "held-turn-release"), "go", "utf8");

  await bob.page
    .locator('[data-message-role="assistant"]', { hasText: "HELD_TURN_DONE" })
    .waitFor({ state: "visible", timeout: 25_000 });
  await charlie.page
    .locator('[data-message-role="assistant"]', { hasText: "HELD_TURN_DONE" })
    .waitFor({ state: "visible", timeout: 25_000 });

  await expect.poll(() => charlieVisitAckCount, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

  await expect
    .poll(async () => (await bob.notifications()).length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(1);
  const heldNotifs = await bob.notifications();
  expect(
    heldNotifs.some((n) => n.body.includes("charlie: Long running deployment HOLD_TURN")),
  ).toBe(true);
  await expect
    .poll(async () => (await bobHeldRow.textContent({ timeout: 1000 }).catch(() => "")) ?? "", {
      timeout: 5_000,
    })
    .toContain("Done");
  const closedTags = await bob.page.evaluate(
    () => (globalThis as unknown as { __t3ClosedTags?: string[] }).__t3ClosedTags ?? [],
  );
  expect(closedTags).toEqual([]);

  // GAP 3: Bob refocuses and visits the thread -> Bob's own visit clears Bob's "Done" badge
  // without affecting Charlie's sidebar row!
  await bob.setWindowFocused(true);
  await bob.page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await bobHeldRow.click();
  await expect
    .poll(async () => (await bobHeldRow.textContent({ timeout: 1000 }).catch(() => "")) ?? "", {
      timeout: 15_000,
    })
    .not.toContain("Done");
  const charlieHeldRow = charlie.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Long running deployment HOLD_TURN" })
    .first();
  await expect
    .poll(async () => (await charlieHeldRow.textContent({ timeout: 1000 }).catch(() => "")) ?? "", {
      timeout: 10_000,
    })
    .toContain("charlie: Long running deployment HOLD_TURN");
});
