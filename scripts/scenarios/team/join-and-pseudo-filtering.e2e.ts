import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { ProviderInstanceId } from "@t3tools/contracts";
import { TEAM_APP_DIR } from "../../e2e.team.config.ts";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import { makeState } from "../t3.ts";
import { startTeamTopology } from "./topology.ts";
import {
  selectTeamWorkspace,
  openTeamInviteForm,
  selectTeamSettingsTab,
  confirmDestructiveActionDialog,
} from "./ui-helpers.ts";

test("mandatory usage choice, company-only join, GitHub setup, workspace filtering and pseudo prefixes across two live apps", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    members: [
      { pseudo: "alice", role: "owner", usageMode: "unconfigured" },
      { pseudo: "bob", role: "regular", usageMode: "unconfigured" },
    ],
  });

  const alice = topology.member("alice");
  const bob = topology.member("bob");

  await topology.teamServer.project("team-app");
  const personalProject = await bob.project("Bob private project");
  await makeState(bob.home).state.thread({
    project: personalProject,
    title: "Private local thread",
    messages: ["private"],
  });
  await alice.open("/");
  await alice.page.getByTestId("team-usage-mode-gate").waitFor({ state: "visible" });
  await alice.page.getByTestId("team-usage-personal").click();
  await alice.page.getByTestId("team-usage-mode-gate").waitFor({ state: "hidden" });
  expect(await alice.page.getByTestId("workspace-personal").count()).toBe(0);
  expect(await alice.page.getByTestId("workspace-team").count()).toBe(0);

  // 1. Alice links her local app to the shared Team Server and initializes the team.
  await alice.pairWithRemoteServer({
    host: topology.teamServer.origin,
    pairingToken: topology.teamServer.pairingToken,
  });

  await alice.open("/settings/teams");
  await alice.page.getByTestId("team-server-select").click();
  await alice.page.getByRole("option", { name: /Team Server/ }).click();

  await alice.page.getByTestId("team-init-name").fill("Acme Engineering");
  await alice.page.getByTestId("team-init-pseudo").fill("alice");
  await alice.page.getByTestId("team-type-select").click();
  await alice.page.getByRole("option", { name: "Professional Team", exact: true }).click();
  await alice.page.getByTestId("team-init-submit").click();
  await alice.page.getByTestId("teams-settings-tabs").waitFor({ state: "visible" });
  await configureTeamApiProbe({
    topology,
    owner: alice,
    source: ProviderInstanceId.make("scenario-api"),
    script: TEAM_APP_DIR + "/apps/server/scripts/dev-replay-agent.ts",
  });

  await alice.page.getByTestId("team-member-alice").waitFor({ state: "visible", timeout: 15_000 });
  expect(await alice.page.getByTestId("team-github-onboarding").count()).toBe(0);
  expect(await alice.page.getByTestId("workspace-personal").count()).toBe(1);
  expect(await alice.page.getByTestId("workspace-team").count()).toBe(1);

  // 2. Alice generates an invite for Bob with prefilled pseudo "bob".
  await alice.page.getByRole("button", { name: "Change icon" }).first().click();
  const iconPicker = alice.page.getByRole("dialog", { name: "Team workspace icon" });
  await iconPicker.getByRole("button", { name: "Emoji", exact: true }).click();
  await iconPicker.getByRole("textbox", { name: "Custom emoji" }).fill("🌿");
  await iconPicker.getByRole("button", { name: "Save icon" }).click();
  await openTeamInviteForm(alice.page);
  await alice.page.getByTestId("team-invite-pseudo-input").fill("bob");
  await alice.page.getByTestId("team-invite-create").click();
  await alice.page
    .getByTestId("team-invite-generated")
    .waitFor({ state: "visible", timeout: 15_000 });

  const aliceDeepLink = await alice.page.getByTestId("team-invite-deeplink").inputValue();
  expect(aliceDeepLink.startsWith("t3code-team://team/join?")).toBe(true);

  const aliceWebJoinLink = await alice.page.getByTestId("team-invite-weblink").inputValue();
  const parsedWebJoinUrl = new URL(aliceWebJoinLink);
  // Browser invites use the sender's current origin, including loopback tunnels.
  expect(parsedWebJoinUrl.origin).toBe(alice.origin);
  expect(parsedWebJoinUrl.pathname).toBe("/team/join");

  // Test Bob redeeming the web-fragment join route served by Bob's local app origin.
  const bobJoinUrl = `${bob.origin}${parsedWebJoinUrl.pathname}${parsedWebJoinUrl.search}${parsedWebJoinUrl.hash}`;

  // 3. Bob redeems the web join link in his isolated browser + local app.
  await bob.page.goto(bobJoinUrl, { waitUntil: "domcontentloaded" });
  await bob.page.getByTestId("team-usage-mode-gate").waitFor({ state: "visible" });
  await bob.page.getByTestId("team-usage-company").click();
  const companyGate = bob.page.getByTestId("team-company-gate");
  await companyGate.waitFor({ state: "visible" });
  await bob.page.getByRole("tab", { name: "Create a new team", exact: true }).click();
  await bob.page
    .getByRole("button", { name: "Connect to a Team Server", exact: true })
    .waitFor({ state: "visible" });
  await bob.page.getByRole("tab", { name: "Join a team", exact: true }).click();
  await companyGate.getByTestId("team-join-preview").waitFor({ state: "visible", timeout: 15_000 });
  expect(await companyGate.getByTestId("team-join-preview").textContent()).toContain(
    "Acme Engineering",
  );
  expect(await companyGate.getByTestId("team-join-pseudo-input").inputValue()).toBe("bob");
  await companyGate.getByTestId("team-join-submit").click();
  await bob.page.getByTestId("team-github-onboarding").waitFor({ state: "visible" });
  await bob.page.getByTestId("team-github-skip").click();
  await bob.page.getByTestId("team-company-gate").waitFor({ state: "hidden" });
  expect(await bob.page.getByTestId("workspace-personal").count()).toBe(0);
  expect(await bob.page.getByTestId("workspace-team").count()).toBe(0);
  expect(
    await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent(),
  ).not.toContain("Bob private project");

  await bob.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 20_000 });
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")).toBe(
    "false",
  );
  expect(await bob.page.getByTestId("team-me-filter-tab").getAttribute("aria-selected")).toBe(
    "true",
  );

  // Reload with the saved Team route intact but its websocket ticket endpoint unreachable.
  const ticket = `${topology.teamServer.origin}/api/auth/websocket-ticket/**`;
  await bob.page.route(ticket, (route) => route.abort("failed"));
  await bob.page.reload({ waitUntil: "domcontentloaded" });
  const recovery = bob.page.getByTestId("team-connection-gate");
  await recovery.getByRole("alert").waitFor({ state: "visible" });
  expect(await companyGate.count()).toBe(0);
  await bob.page.screenshot({ path: ".e2e/personal-team-connection-before-retry.png" });
  await bob.page.unroute(ticket);
  await recovery.getByRole("button", { name: "Retry" }).click();
  await recovery.waitFor({ state: "hidden" });
  await bob.page.getByTestId("team-colleagues-toggle").waitFor({ state: "visible" });

  // 4. Alice starts a thread on the Team Server through her browser UI.
  await alice.open("/");
  await selectTeamWorkspace(alice.page);
  await alice.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByRole("button", { name: "New thread" }).first().click();

  const aliceComposer = alice.page.locator('[contenteditable="true"]').first();
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByTestId("team-github-missing-banner").waitFor({ state: "visible" });
  await alice.page.getByTestId("team-github-setup").click();
  await alice.page.getByTestId("team-github-onboarding").waitFor({ state: "visible" });
  await alice.page.getByTestId("team-github-skip").click();
  await aliceComposer.click();
  await aliceComposer.fill("Fix login bug");
  await aliceComposer.press("Enter");

  // 5. Alice sees her thread dynamically prefixed as "alice: Fix login bug".
  await expect
    .poll(
      async () =>
        (await alice.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("alice: Fix login bug");

  await alice.page.getByTestId("team-github-missing-banner").waitFor({ state: "visible" });
  const aliceThreadPath = new URL(alice.page.url()).pathname;
  await alice.page.getByTestId("workspace-personal").click();
  expect(
    await alice.page.locator("aside, [data-sidebar='sidebar']").first().textContent(),
  ).not.toContain("Fix login bug");
  await alice.page.goto(`${alice.origin}${aliceThreadPath}`, { waitUntil: "domcontentloaded" });
  await expect
    .poll(() => alice.page.getByTestId("workspace-team").getAttribute("aria-selected"))
    .toBe("true");

  // 6. Bob starts his own thread on the Team Server to prove his live WS sync is caught up,
  //    then verifies his sidebar shows his own thread while hiding Alice's thread by default.
  await bob.page.getByRole("button", { name: "New thread" }).first().click();
  const bobComposer = bob.page.locator('[contenteditable="true"]').first();
  await bobComposer.waitFor({ state: "visible", timeout: 15_000 });
  await bobComposer.click();
  await bobComposer.fill("Bob personal task");
  await bobComposer.press("Enter");

  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("bob: Bob personal task");
  await bob.page.screenshot({ path: ".e2e/personal-team-connection-after-retry.png" });

  const bobSidebarWhileFiltered =
    (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "";
  expect(bobSidebarWhileFiltered).not.toContain("Fix login bug");
  expect(await bob.notifications()).toEqual([]);

  // 7. Bob switches to the Team tab -> Alice's prefixed thread appears live alongside Bob's.
  await bob.page.getByTestId("team-colleagues-toggle").click();
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")).toBe(
    "true",
  );
  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 15_000 },
    )
    .toContain("alice: Fix login bug");

  // 8. Bob switches back to the Me tab -> Alice's thread hides again while Bob's remains visible.
  await bob.page.getByTestId("team-me-filter-tab").click();
  expect(await bob.page.getByTestId("team-me-filter-tab").getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")).toBe(
    "false",
  );
  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 15_000 },
    )
    .not.toContain("Fix login bug");
  expect(
    (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
  ).toContain("bob: Bob personal task");
  await bob.open("/settings/teams");
  const personalSwitch = bob.page.getByTestId("team-personal-workspace-switch");
  await personalSwitch.click();
  await bob.page.getByTestId("workspace-personal").waitFor({ state: "visible" });
  await bob.open("/");
  await bob.page.getByTestId("workspace-personal").click();
  await expect
    .poll(() => bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent())
    .toContain("Private local thread");
  await bob.open("/settings/teams");
  await personalSwitch.click();
  await bob.page.getByTestId("workspace-personal").waitFor({ state: "hidden" });
  await selectTeamSettingsTab(bob.page, "overview");
  await bob.page.getByTestId("team-leave-button").click();
  await confirmDestructiveActionDialog(bob.page);
  await bob.page.getByTestId("team-company-gate").waitFor({ state: "visible" });
  await bob.page.getByTestId("team-enable-personal").click();
  await bob.page.getByTestId("team-company-gate").waitFor({ state: "hidden" });
  expect(await bob.page.getByTestId("workspace-personal").count()).toBe(0);
});
