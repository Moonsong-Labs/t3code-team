// oxlint-disable effecttsgo/global-fetch -- Runs fetch inside the browser, outside the Effect runtime.
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { parseTeamJoinLink } from "@t3tools/contracts/team";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import { TEAM_APP_DIR } from "../../e2e.team.config.ts";
import { makeState } from "../t3.ts";
import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { startDirectTeamWebOrigin, startTeamTopology } from "./topology.ts";
import {
  confirmDestructiveActionDialog,
  openTeamInviteForm,
  selectTeamSettingsTab,
  selectTeamWorkspace,
} from "./ui-helpers.ts";

test("mandatory usage choice, company-only join, workspace filtering, leave, and web-only SSH tunnel reconnect", async ({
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

  const bobJoinUrl = `${bob.origin}${parsedWebJoinUrl.pathname}${parsedWebJoinUrl.search}${parsedWebJoinUrl.hash}`;

  // 3. Bob redeems the web join link in his isolated browser + local app (company-only gate).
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

  // 5. Alice sees her thread dynamically prefixed as "alice: Fix login bug" and workspace switching.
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

  // 6. Bob starts his own thread and verifies Me / Team filtering + workspace toggle + leaving.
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

  const bobSidebarWhileFiltered =
    (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "";
  expect(bobSidebarWhileFiltered).not.toContain("Fix login bug");
  expect(await bob.notifications()).toEqual([]);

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

  // 7. On the same running team, Carol joins over a web-only same-origin tunnel (zero local t3server)
  //    and reconnects to the same member identity via a single-use reconnect link.
  await alice.open("/settings/teams");
  await openTeamInviteForm(alice.page);
  await alice.page.getByTestId("team-invite-role-select").click();
  await alice.page.getByRole("option", { name: "Regular", exact: true }).click();
  await alice.page.getByTestId("team-invite-pseudo-input").fill("");
  await alice.page.getByTestId("team-invite-create").click();
  await alice.page.getByTestId("team-invite-generated").waitFor({ state: "visible" });
  await expect
    .poll(async () => await alice.page.getByTestId("team-invite-deeplink").inputValue())
    .not.toBe(aliceDeepLink);
  const carolDeepLink = await alice.page.getByTestId("team-invite-deeplink").inputValue();
  const carolInvite = parseTeamJoinLink(carolDeepLink)!;
  expect(carolInvite).not.toBeNull();
  expect(parseTeamJoinLink(carolDeepLink.replace("t3code-team:", "t3code:"))).toBeNull();

  await using tunnel = await startDirectTeamWebOrigin(
    app.baseUrl ?? "",
    topology.teamServer.origin,
  );
  const browser = alice.context.browser()!;
  const carolContext = await browser.newContext();
  try {
    const carolPage = await carolContext.newPage();
    await carolPage.goto(tunnel.origin);
    await carolPage.getByRole("heading", { name: "Join Acme Engineering" }).waitFor({
      state: "visible",
    });
    expect(new URL(carolPage.url()).pathname).toBe("/pair");
    expect(await carolPage.evaluate(() => !("desktopBridge" in window))).toBe(true);
    await carolPage.locator("#team-join-token").fill(carolDeepLink);
    await carolPage.getByTestId("team-join-pseudo-input").fill("carol");
    await carolPage.getByTestId("team-join-submit").click();
    await carolPage
      .getByTestId("team-github-onboarding")
      .waitFor({ state: "visible" })
      .catch(async (error) => {
        throw new Error(
          `${String(error)}\nURL: ${carolPage.url()}\n${await carolPage.locator("body").innerText()}`,
        );
      });
    await carolPage.getByTestId("team-github-skip").click();
    expect(
      (await carolContext.cookies()).some((cookie) => cookie.httpOnly && cookie.sameSite === "Lax"),
    ).toBe(true);
    expect(await carolPage.getByTestId("team-usage-mode-gate").count()).toBe(0);
    expect(await carolPage.getByTestId("workspace-personal").count()).toBe(0);
    expect(new URL(carolPage.url()).pathname).not.toBe("/welcome");

    await carolPage.getByRole("button", { name: "New thread" }).first().click();
    const carolComposer = carolPage.locator('[contenteditable="true"]').first();
    await carolComposer.fill("Tunnel teammate task");
    await carolComposer.press("Enter");
    await expect
      .poll(
        async () =>
          await carolPage.locator("aside, [data-sidebar='sidebar']").first().textContent(),
      )
      .toContain("carol: Tunnel teammate task");
    const carolThreadPath = new URL(carolPage.url()).pathname;

    const readMemberId = () =>
      carolPage.evaluate(`(async () => {
      const { readTeamEnvironmentStateFromRegistry } = await import("/src/state/team.ts");
      const { appAtomRegistry } = await import("/src/rpc/atomRegistry.ts");
      return readTeamEnvironmentStateFromRegistry(appAtomRegistry, ${JSON.stringify(topology.teamServer.environmentId)})?.currentMember?.id ?? null;
    })()`);
    await carolPage.goto(`${tunnel.origin}/settings/teams`);
    await carolPage.getByTestId("team-member-carol").waitFor({ state: "visible" });
    await expect.poll(readMemberId).not.toBeNull();
    const carolMemberId = await readMemberId();

    await carolContext.clearCookies();
    await carolPage.goto(tunnel.origin);
    await carolPage.getByRole("heading", { name: "Join Acme Engineering" }).waitFor({
      state: "visible",
    });

    const carolRow = alice.page.getByTestId("team-member-carol");
    await carolRow.waitFor({ state: "visible", timeout: 15_000 });
    await carolRow.getByRole("button", { name: "Sign-in link", exact: true }).click();
    const reconnect = new URL(
      await carolRow.getByRole("textbox", { name: "Web sign-in link" }).inputValue(),
    );
    expect(reconnect.searchParams.has("reconnect")).toBe(false);
    const reconnectToken = new URLSearchParams(reconnect.hash.slice(1)).get("reconnect")!;

    await carolPage.goto(`${tunnel.origin}/team/join#reconnect=${reconnectToken}`);
    await carolPage.getByRole("button", { name: "Sign in as carol" }).click();
    await carolPage.getByTestId("team-github-onboarding").waitFor({ state: "visible" });
    await carolPage.getByTestId("team-github-skip").click();
    await carolPage.goto(`${tunnel.origin}/settings/teams`);
    await carolPage.getByTestId("team-member-carol").waitFor({ state: "visible" });
    await expect.poll(readMemberId).toBe(carolMemberId);
    expect(await carolPage.getByRole("button", { name: "Sign-in link", exact: true }).count()).toBe(
      0,
    );

    await carolPage.goto(`${tunnel.origin}${carolThreadPath}`);
    await expect
      .poll(
        async () =>
          await carolPage.locator("aside, [data-sidebar='sidebar']").first().textContent(),
      )
      .toContain("carol: Tunnel teammate task");

    const reused = await carolPage.evaluate(
      async (token) =>
        (
          await fetch("/api/team/reconnect/redeem", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token, establishBrowserSession: true }),
          })
        ).status,
      reconnectToken,
    );
    expect(reused).toBe(400);
  } finally {
    await carolContext.close();
  }
});
