// @effect-diagnostics nodeBuiltinImport:off -- The scenario registers a local ACP probe script and coordinates turn release files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { ProviderInstanceId } from "@t3tools/contracts";
import { TEAM_APP_DIR } from "../../e2e.team.config.ts";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import { startTeamTopology } from "./topology.ts";
import { selectTeamWorkspace, openTeamInviteForm } from "./ui-helpers.ts";

const HELD_TURN_ACP_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

let sessionId = "held-turn-session-" + process.pid;
let turnNum = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");

const waitForRelease = (n) =>
  new Promise((resolve) => {
    const signalPath = join(process.cwd(), "held-turn-release-" + n);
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
        agentInfo: { name: "Held Turn Probe", version: "1.0.0" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/load") {
    if (params && typeof params.sessionId === "string") sessionId = params.sessionId;
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    turnNum += 1;
    writeFileSync(join(process.cwd(), "held-turn-started-" + turnNum), "started", "utf8");
    await waitForRelease(turnNum);
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "HELD_TURN_DONE_" + turnNum },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test("following and snoozing Charlie’s thread changes notifications only for the acting member", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    members: [
      { pseudo: "charlie", role: "owner" },
      { pseudo: "alice", role: "regular" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const charlie = topology.member("charlie");
  const bob = topology.member("bob");
  const alice = topology.member("alice");

  await topology.teamServer.project("team-app");

  // 1. Charlie pairs with the Team Server, initializes the team, and invites Bob.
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
    source: ProviderInstanceId.make("scenario-api"),
    script: TEAM_APP_DIR + "/apps/server/scripts/dev-replay-agent.ts",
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
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-pressed")).toBe(
    "true",
  );
  await bob.clearNotifications();
  await bob.setWindowFocused(false);

  // 3. Charlie starts a thread and runs Turn 1 on the Team Server -> Bob must receive 0 notifications.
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

  // Wait for Charlie's thread to appear in Charlie's sidebar and finish its first replay turn.
  await expect
    .poll(
      async () =>
        (await charlie.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("charlie: Release checklist");
  await assistantMessages(charlie.page).last().waitFor({ state: "visible" });
  await charlie.page.getByRole("button", { name: "Stop generation" }).waitFor({ state: "hidden" });

  // Confirm Charlie's own thread does NOT show a Follow button in her header.
  expect(await charlie.page.getByTestId("team-thread-follow-button").count()).toBe(0);

  // While Bob's window is STILL unfocused, confirm his live client receives Charlie's thread and
  // completed Turn 1 output, and verify he recorded 0 notifications for Charlie's unfollowed Turn 1.
  const bobThreadRow = bob.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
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

  // 4. Bob refocuses and clicks Follow in the thread header.
  await bob.setWindowFocused(true);

  const followButton = bob.page.getByTestId("team-thread-follow-button");
  await followButton.waitFor({ state: "visible", timeout: 15_000 });
  expect(await followButton.getAttribute("aria-pressed")).toBe("false");
  await followButton.click();
  await expect
    .poll(async () => await followButton.getAttribute("aria-pressed"), { timeout: 15_000 })
    .toBe("true");

  // Verify the sidebar shows the followed badge, bell count is hidden while 0 unread,
  // and toggling unread turns off Colleagues (mutually exclusive) while hiding already-read threads.
  await bob.page
    .getByTestId("team-thread-followed-badge")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
  expect(await bob.page.getByTestId("team-followed-count-badge").count()).toBe(0);
  await bob.page.getByTestId("team-followed-filter-toggle").click();
  expect(
    await bob.page.getByTestId("team-followed-filter-toggle").getAttribute("aria-pressed"),
  ).toBe("true");
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-pressed")).toBe(
    "false",
  );
  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 15_000 },
    )
    .not.toContain("charlie: Release checklist");
  await bob.page.getByTestId("team-followed-filter-toggle").click();

  await alice.open("/settings/general");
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

  // 5. Bob unfocuses his window; Charlie runs Turn 2 -> Bob receives a notification!
  await bob.clearNotifications();
  await bob.setWindowFocused(false);
  await sendFollowUp("Second update for followers");

  // Act on the short-lived toast before waiting for another client’s delivery.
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

  await alice.clearNotifications();
  await bob.clearNotifications();
  await alice.setWindowFocused(false);
  await sendFollowUp("Third update while Alice snoozes");
  await expect.poll(async () => (await bob.notifications()).length).toBeGreaterThan(0);
  expect(await alice.notifications()).toEqual([]);
  await aliceThreadRow
    .getByRole("button", { name: "Wake thread now" })
    .waitFor({ state: "attached" });

  // Bob unfollows before Charlie’s fourth turn.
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
  expect(await bob.notifications()).toEqual([]);
});

test("following a colleague's working thread mid-turn and unfocusing notifies as soon as the active turn completes", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    members: [
      { pseudo: "charlie", role: "owner" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const charlie = topology.member("charlie");
  const bob = topology.member("bob");

  const project = await topology.teamServer.project("team-held");
  const probeScriptPath = NodePath.join(topology.teamServer.home, "held-turn-probe.mjs");
  NodeFS.writeFileSync(probeScriptPath, HELD_TURN_ACP_SCRIPT, "utf8");

  // Observe Charlie's Team Server WS frames so we can deterministically await Charlie's
  // post-completion `thread.visit` acknowledgement instead of sleeping.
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

  await charlie.pairWithRemoteServer({
    host: topology.teamServer.origin,
    pairingToken: topology.teamServer.pairingToken,
  });

  await charlie.open("/settings/teams");
  await charlie.page.getByTestId("team-server-select").click();
  await charlie.page.getByRole("option", { name: /Team Server/ }).click();

  await charlie.page.getByTestId("team-init-name").fill("Acme Held");
  await charlie.page.getByTestId("team-init-pseudo").fill("charlie");
  await charlie.page.getByTestId("team-type-select").click();
  await charlie.page.getByRole("option", { name: "Professional Team", exact: true }).click();
  await charlie.page.getByTestId("team-init-submit").click();
  await charlie.page.getByTestId("teams-settings-tabs").waitFor({ state: "visible" });
  await configureTeamApiProbe({
    topology,
    owner: charlie,
    source: ProviderInstanceId.make("scenario-held-api"),
    script: probeScriptPath,
  });

  await openTeamInviteForm(charlie.page);
  await charlie.page.getByTestId("team-invite-pseudo-input").fill("bob");
  await charlie.page.getByTestId("team-invite-create").click();
  const joinLink = charlie.page.getByTestId("team-invite-weblink");
  await expect.poll(() => joinLink.inputValue()).toContain("pseudo=bob");
  const url = new URL(await joinLink.inputValue());
  await bob.page.goto(`${bob.origin}${url.pathname}${url.search}${url.hash}`, {
    waitUntil: "domcontentloaded",
  });
  await bob.page.getByTestId("team-join-submit").click();
  await selectTeamWorkspace(bob.page, true);
  await bob.page.getByTestId("team-colleagues-toggle").waitFor({ state: "visible" });

  await bob.open("/settings/general");
  const notificationSelect = bob.page.getByLabel("Thread notifications");
  await notificationSelect.waitFor({ state: "visible", timeout: 15_000 });
  await notificationSelect.click();
  await bob.page.getByRole("option", { name: "Notifications only" }).click();

  await bob.open("/");
  await bob.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-colleagues-toggle").click();
  await bob.setWindowFocused(true);

  await charlie.open("/");
  await selectTeamWorkspace(charlie.page);
  await charlie.page.getByRole("button", { name: "New thread" }).first().click();
  const charlieComposer = charlie.page.locator('[contenteditable="true"]').first();
  await charlieComposer.waitFor({ state: "visible", timeout: 15_000 });
  await charlieComposer.click();
  await charlieComposer.fill("Long running deployment");
  await charlieComposer.press("Enter");

  const startedFlag = NodePath.join(project, "held-turn-started-1");
  await expect.poll(() => NodeFS.existsSync(startedFlag), { timeout: 25_000 }).toBe(true);

  const bobSidebar = bob.page.locator("aside, [data-sidebar='sidebar']").first();
  const workingToggle = bobSidebar.getByRole("button", { name: /Working/ }).first();
  await workingToggle.waitFor({ state: "visible", timeout: 20_000 });
  await workingToggle.click();
  await expect
    .poll(async () => (await bobSidebar.textContent({ timeout: 1000 }).catch(() => "")) ?? "", {
      timeout: 20_000,
    })
    .toContain("charlie: Long running deployment");
  const bobThreadRow = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Long running deployment" })
    .first();
  await bobThreadRow.click();

  const followButton = bob.page.getByTestId("team-thread-follow-button");
  await followButton.waitFor({ state: "visible", timeout: 15_000 });
  expect(await followButton.getAttribute("aria-pressed")).toBe("false");
  await followButton.click();
  await expect
    .poll(async () => await followButton.getAttribute("aria-pressed"), { timeout: 15_000 })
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
  NodeFS.writeFileSync(NodePath.join(project, "held-turn-release-1"), "go", "utf8");

  await bob.page
    .locator('[data-message-role="assistant"]', { hasText: "HELD_TURN_DONE_1" })
    .waitFor({ state: "visible", timeout: 25_000 });
  await charlie.page
    .locator('[data-message-role="assistant"]', { hasText: "HELD_TURN_DONE_1" })
    .waitFor({ state: "visible", timeout: 25_000 });

  await expect.poll(() => charlieVisitAckCount, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

  await expect
    .poll(async () => (await bob.notifications()).length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(1);
  const notifs = await bob.notifications();
  expect(notifs.some((n) => n.body.includes("charlie: Long running deployment"))).toBe(true);
  await expect
    .poll(async () => (await bobThreadRow.textContent({ timeout: 1000 }).catch(() => "")) ?? "", {
      timeout: 5_000,
    })
    .toContain("Done");
  const closedTags = await bob.page.evaluate(
    () => (globalThis as unknown as { __t3ClosedTags?: string[] }).__t3ClosedTags ?? [],
  );
  expect(closedTags).toEqual([]);
});
