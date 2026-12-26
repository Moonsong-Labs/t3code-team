import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import {
  TEAM_CLIENT_CAPABILITY_HEADER,
  TEAM_CLIENT_CAPABILITY_VALUE,
} from "@t3tools/contracts/team";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { TEAM_APP_DIR } from "../../e2e.team.config.ts";
import { runPromise } from "../t3.ts";
import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { startTeamTopology, type TeamMemberHandle } from "./topology.ts";
import { openTeamInviteForm, selectTeamSettingsTab, selectTeamWorkspace } from "./ui-helpers.ts";

async function waitForAssistantTurnSettled(
  page: TeamMemberHandle["page"],
  minAssistantMessages: number,
  label: string,
) {
  try {
    await expect
      .poll(async () => await page.locator('[data-message-role="assistant"]').count(), {
        timeout: 25_000,
      })
      .toBeGreaterThanOrEqual(minAssistantMessages);
    await expect
      .poll(async () => await page.getByRole("button", { name: "Stop generation" }).count(), {
        timeout: 25_000,
      })
      .toBe(0);
  } catch (error) {
    const url = page.url();
    const userMessages = await page.locator('[data-message-role="user"]').allTextContents();
    const assistantCount = await page.locator('[data-message-role="assistant"]').count();
    const alerts = await page.locator('[role="alert"], [data-slot="toast"]').allTextContents();
    throw new Error(
      `waitForAssistantTurnSettled(${label}) failed (url=${url}, assistantCount=${assistantCount}, expected>=${minAssistantMessages}, userMessages=${JSON.stringify(userMessages)}, alerts=${JSON.stringify(alerts)}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

async function createInviteAndJoin(input: {
  readonly inviter: TeamMemberHandle;
  readonly invitee: TeamMemberHandle;
  readonly roleLabel: string;
  readonly pseudo: string;
}) {
  const { inviter, invitee, roleLabel, pseudo } = input;
  await openTeamInviteForm(inviter.page);
  await inviter.page.getByTestId("team-invite-role-select").click();
  await inviter.page.getByRole("option", { name: roleLabel }).click();
  await inviter.page.getByTestId("team-invite-pseudo-input").fill(pseudo);
  await inviter.page.getByTestId("team-invite-create").click();
  await inviter.page
    .getByTestId("team-invite-generated")
    .waitFor({ state: "visible", timeout: 15_000 });
  await expect
    .poll(async () => await inviter.page.getByTestId("team-invite-weblink").inputValue(), {
      timeout: 15_000,
    })
    .toContain(`pseudo=${encodeURIComponent(pseudo)}`);

  const webJoinLink = await inviter.page.getByTestId("team-invite-weblink").inputValue();
  const parsedUrl = new URL(webJoinLink);
  const joinUrl = `${invitee.origin}${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;

  await invitee.page.goto(joinUrl, { waitUntil: "domcontentloaded" });
  await invitee.page
    .getByTestId("team-join-preview")
    .waitFor({ state: "visible", timeout: 15_000 });
  await invitee.page.getByTestId("team-join-submit").click();
  await selectTeamWorkspace(invitee.page, true);
  await invitee.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 20_000 });
}

/**
 * Connects an RPC WebSocket client WITHOUT `t3TeamsClient=1` or `X-T3-Teams-Client: 1`
 * to simulate the unmodified official upstream mobile app.
 */
const makeUpstreamMobileRpcClient = Effect.fn("scenario.m9a.makeUpstreamMobileRpcClient")(
  function* (origin: string, accessToken: string) {
    const { ticket } = yield* HttpClient.execute(
      HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(accessToken),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
      Effect.provide(FetchHttpClient.layer),
    );
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(
            `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
          ),
        ),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  },
);

async function redeemStandardPairingCodeAsUpstreamMobile(input: {
  readonly origin: string;
  readonly pairingCode: string;
}): Promise<{
  readonly status: number;
  readonly accessToken: string | null;
  readonly scope: string | null;
}> {
  return await runPromise(
    Effect.gen(function* () {
      const response = yield* HttpClient.execute(
        HttpClientRequest.post(`${input.origin}/oauth/token`).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
            subject_token: input.pairingCode,
            client_label: "Upstream iPhone",
            client_device_type: "mobile",
            client_os: "iOS",
          }),
        ),
      );
      if (response.status !== 200) {
        return { status: response.status, accessToken: null, scope: null };
      }
      const body = yield* HttpClientResponse.schemaBodyJson(
        Schema.Struct({
          access_token: Schema.String,
          scope: Schema.String,
        }),
      )(response);
      return { status: 200, accessToken: body.access_token, scope: body.scope };
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
}

async function fetchShellSnapshotHttp(input: {
  readonly origin: string;
  readonly accessToken: string;
  readonly teamAware: boolean;
}): Promise<OrchestrationV2ShellHttpSnapshot> {
  return await runPromise(
    Effect.gen(function* () {
      let req = HttpClientRequest.get(
        `${input.origin}/api/orchestration/shell?compactShell=1&compactIds=1`,
      ).pipe(
        HttpClientRequest.bearerToken(input.accessToken),
        HttpClientRequest.setHeader(
          ORCHESTRATION_PROTOCOL_HEADER,
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        ),
      );
      if (input.teamAware) {
        req = HttpClientRequest.setHeader(
          req,
          TEAM_CLIENT_CAPABILITY_HEADER,
          TEAM_CLIENT_CAPABILITY_VALUE,
        );
      }
      const response = yield* HttpClient.execute(req);
      expect(response.status).toBe(200);
      return yield* HttpClientResponse.schemaBodyJson(OrchestrationV2ShellHttpSnapshot)(response);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
}

test("enforces Views RBAC, live revocation, thread locking, sidebar filters, per-member Web pins, and unmodified upstream mobile compatibility", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    members: [
      { pseudo: "alice", role: "owner" },
      { pseudo: "charlie", role: "modo" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const alice = topology.member("alice");
  const charlie = topology.member("charlie");
  const bob = topology.member("bob");

  await topology.teamServer.project("team-app");

  // 1. Alice pairs with the Team Server, initializes the team, and invites Charlie (modo) and Bob (regular).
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
  const apiInstanceId = await configureTeamApiProbe({
    topology,
    owner: alice,
    source: ProviderInstanceId.make("scenario-api"),
    script: TEAM_APP_DIR + "/apps/server/scripts/dev-replay-agent.ts",
  });
  await alice.page.getByTestId("team-member-alice").waitFor({ state: "visible", timeout: 15_000 });

  await createInviteAndJoin({
    inviter: alice,
    invitee: charlie,
    roleLabel: "Modo",
    pseudo: "charlie",
  });
  await createInviteAndJoin({
    inviter: alice,
    invitee: bob,
    roleLabel: "Regular",
    pseudo: "bob",
  });

  // Verify Alice sees all members in Settings -> Teams -> Members, with last-owner protection on herself.
  await alice.page
    .getByTestId("team-member-charlie")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByTestId("team-member-bob").waitFor({ state: "visible", timeout: 15_000 });
  expect(await alice.page.getByTestId("team-member-role-select-alice").count()).toBe(0);
  expect(await alice.page.getByTestId("team-member-role-select-bob").count()).toBe(1);

  // Create Alice's standard mobile pairing code now while already on Overview tab.
  await alice.page
    .getByTestId("team-mobile-compat-section")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByTestId("team-mobile-pairing-create").click();
  await alice.page
    .getByTestId("team-mobile-pairing-generated")
    .waitFor({ state: "visible", timeout: 15_000 });
  const alicePairingCode = await alice.page.getByTestId("team-mobile-pairing-code").inputValue();
  const aliceRedeemed = await redeemStandardPairingCodeAsUpstreamMobile({
    origin: topology.teamServer.origin,
    pairingCode: alicePairingCode,
  });
  expect(aliceRedeemed.status).toBe(200);
  const aliceToken = aliceRedeemed.accessToken!;

  // 2. Alice creates two custom Views:
  //    - "Staff Only": read = owner/admin/modo, post = owner/admin/modo
  //    - "Announcements": read = all, post = owner/admin/modo
  await selectTeamSettingsTab(alice.page, "access");
  await alice.page.getByTestId("team-view-create-open").click();
  await alice.page.getByTestId("team-view-name-input").fill("Staff Only");
  await alice.page.getByTestId("team-view-read-role-regular").click();
  await alice.page.getByTestId("team-view-post-role-regular").click();
  await alice.page.getByTestId("team-view-save").click();
  await alice.page
    .getByTestId("team-view-row-Staff Only")
    .waitFor({ state: "visible", timeout: 15_000 });

  await alice.page.getByTestId("team-view-create-open").click();
  await alice.page.getByTestId("team-view-name-input").fill("Announcements");
  await alice.page.getByTestId("team-view-post-role-regular").click();
  await alice.page.getByTestId("team-view-save").click();
  await alice.page
    .getByTestId("team-view-row-Announcements")
    .waitFor({ state: "visible", timeout: 15_000 });

  // Verify Bob (regular) cannot create views or manage roles in Settings -> Teams,
  // and mint Bob's member-bound upstream mobile pairing code while on Settings -> Teams.
  await bob.open("/settings/teams");
  await bob.page.getByTestId("team-member-charlie").waitFor({ state: "visible", timeout: 15_000 });
  expect(await bob.page.getByTestId("team-member-role-select-charlie").count()).toBe(0);
  await bob.page
    .getByTestId("team-mobile-compat-section")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-mobile-pairing-label-input").fill("Bob iPhone");
  await bob.page.getByTestId("team-mobile-pairing-create").click();
  await bob.page
    .getByTestId("team-mobile-pairing-generated")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-mobile-pairing-qr").waitFor({ state: "visible" });
  const bobPairingCode = await bob.page.getByTestId("team-mobile-pairing-code").inputValue();
  expect(bobPairingCode.length).toBeGreaterThan(6);

  const bobMobileRedeemed = await redeemStandardPairingCodeAsUpstreamMobile({
    origin: topology.teamServer.origin,
    pairingCode: bobPairingCode,
  });
  expect(bobMobileRedeemed.status).toBe(200);
  const bobMobileToken = bobMobileRedeemed.accessToken!;
  expect(bobMobileRedeemed.scope ?? "").not.toContain("auth:access:write");

  await selectTeamSettingsTab(bob.page, "access");
  await bob.page.getByTestId("team-views-section").waitFor({ state: "visible", timeout: 15_000 });
  expect(await bob.page.getByTestId("team-view-create-open").count()).toBe(0);
  expect(await bob.page.getByTestId("team-view-row-Staff Only").count()).toBe(0);
  expect(await bob.page.getByTestId("team-view-row-Announcements").count()).toBe(1);

  // 3. Enable colleagues view for Charlie and Bob on the main workspace.
  for (const member of [charlie, bob]) {
    await member.open("/");
    await selectTeamWorkspace(member.page);
    await member.page
      .getByTestId("team-colleagues-toggle")
      .waitFor({ state: "visible", timeout: 15_000 });
    await member.page.getByTestId("team-colleagues-toggle").click();
  }

  // Alice starts a thread in Default View ("Secret roadmap").
  await alice.open("/");
  await selectTeamWorkspace(alice.page);
  await alice.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByRole("button", { name: "New thread" }).first().click();

  const aliceComposer = alice.page.locator('[contenteditable="true"]').first();
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  await aliceComposer.click();
  await aliceComposer.fill("Secret roadmap");
  await aliceComposer.press("Enter");

  await expect
    .poll(
      async () =>
        (await alice.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("alice: Secret roadmap");
  await waitForAssistantTurnSettled(alice.page, 1, "alice-secret-turn1");

  const secretThreadPath = new URL(alice.page.url()).pathname;
  const secretThreadId = secretThreadPath.split("/").filter(Boolean).at(-1) ?? "";
  expect(secretThreadId.length).toBeGreaterThan(0);

  // Bob sees Alice's Default-View thread live and opens it.
  const bobSecretRow = bob.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Secret roadmap" })
    .first();
  await expect
    .poll(async () => (await bobSecretRow.textContent().catch(() => "")) ?? "", { timeout: 20_000 })
    .toContain("alice: Secret roadmap");
  await bobSecretRow.focus();
  await bobSecretRow.press("Enter");
  await waitForAssistantTurnSettled(bob.page, 1, "bob-read-secret");

  // Charlie (modo) opens the thread and moves it to "Staff Only" via the header View pill.
  const charlieSecretRow = charlie.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Secret roadmap" })
    .first();
  await expect
    .poll(async () => (await charlieSecretRow.textContent().catch(() => "")) ?? "", {
      timeout: 20_000,
    })
    .toContain("alice: Secret roadmap");
  await charlieSecretRow.focus();
  await charlieSecretRow.press("Enter");
  await charlie.page
    .getByTestId("team-thread-view-pill")
    .waitFor({ state: "visible", timeout: 15_000 });
  await charlie.page.getByTestId("team-thread-view-pill").click();
  await charlie.page.getByTestId("team-thread-view-option-Staff Only").click();

  // Live revocation: thread disappears immediately from Bob's sidebar AND Bob's open transcript BEFORE reload.
  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .not.toContain("Secret roadmap");
  await expect
    .poll(async () => (await bob.page.locator("body").textContent()) ?? "", { timeout: 15_000 })
    .not.toContain("Secret roadmap");

  // Direct URL navigation by Bob cannot load the restricted thread (server rejects subscribeThread).
  await bob.page.goto(`${bob.origin}${secretThreadPath}`, { waitUntil: "domcontentloaded" });
  await bob.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const redirected = new URL(bob.page.url()).pathname !== secretThreadPath;
        const failed = await bob.page
          .getByText("Could not load this thread")
          .isVisible()
          .catch(() => false);
        return redirected || failed;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  expect((await bob.page.locator("body").textContent()) ?? "").not.toContain("Secret roadmap");
  await bob.open("/");
  await selectTeamWorkspace(bob.page);
  if (
    (await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")) !== "true"
  ) {
    await bob.page.getByTestId("team-colleagues-toggle").click();
  }

  // Direct HTTP API reads by regular Bob (bypassing the UI) return HTTP 403 team_thread_access_denied.
  const regularAuthHeaders = {
    authorization: `Bearer ${bobMobileToken}`,
    [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
  };
  for (const suffix of ["", "/bounded", "/transcript"]) {
    const res = await bob.page.request.get(
      `${topology.teamServer.origin}/api/orchestration/threads/${encodeURIComponent(secretThreadId)}${suffix}`,
      { headers: regularAuthHeaders },
    );
    expect(res.status(), suffix || "snapshot").toBe(403);
  }

  // 4. Alice creates a thread in "Announcements" -> Bob can read it, sees read-only composer, cannot post.
  //    Alice also creates a locked Default-View thread ("Release lock") for upstream mobile visibility & lock checks.
  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  await alice.page
    .getByTestId("team-draft-view-select")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByTestId("team-draft-view-select").click();
  await alice.page.getByTestId("team-draft-view-option-Announcements").click();
  await aliceComposer.click();
  await aliceComposer.fill("Quarterly release notes");
  await aliceComposer.press("Enter");
  await expect
    .poll(
      async () =>
        (await alice.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("alice: Quarterly release notes");
  await waitForAssistantTurnSettled(alice.page, 1, "alice-announcement-turn1");

  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  const draftLockToggle = alice.page.getByTestId("team-draft-lock-toggle");
  await draftLockToggle.waitFor({ state: "visible", timeout: 15_000 });
  await draftLockToggle.click();
  await expect
    .poll(async () => await draftLockToggle.getAttribute("aria-pressed"), { timeout: 10_000 })
    .toBe("true");
  await aliceComposer.click();
  await aliceComposer.fill("Release lock");
  await aliceComposer.press("Enter");
  await expect
    .poll(
      async () =>
        (await alice.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("alice: Release lock");
  await waitForAssistantTurnSettled(alice.page, 1, "alice-release-lock-turn1");

  const bobAnnouncementRow = bob.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Quarterly release notes" })
    .first();
  await expect
    .poll(async () => (await bobAnnouncementRow.textContent().catch(() => "")) ?? "", {
      timeout: 20_000,
    })
    .toContain("alice: Quarterly release notes");
  await bobAnnouncementRow.focus();
  await bobAnnouncementRow.press("Enter");
  await waitForAssistantTurnSettled(bob.page, 1, "bob-read-announcement");

  const bobReadOnlyBanner = bob.page.getByTestId("team-composer-readonly-banner");
  await bobReadOnlyBanner.waitFor({ state: "visible", timeout: 15_000 });
  expect(await bobReadOnlyBanner.getAttribute("data-reason")).toBe("view_read_only");

  // 5. Bob creates his OWN thread in "Announcements" (1 turn before lock).
  await bob.page.getByRole("button", { name: "New thread" }).first().click();
  await bob.page
    .getByTestId("team-draft-view-select")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-draft-view-select").click();
  await bob.page.getByTestId("team-draft-view-option-Announcements").click();
  expect(await bob.page.getByTestId("team-draft-lock-toggle").count()).toBe(0);

  const bobComposer = bob.page.locator('[contenteditable="true"]').first();
  await bobComposer.click();
  await bobComposer.fill("Bob announcement proposal");
  await bobComposer.press("Enter");

  await expect
    .poll(
      async () =>
        (await bob.page.locator("aside, [data-sidebar='sidebar']").first().textContent()) ?? "",
      { timeout: 20_000 },
    )
    .toContain("bob: Bob announcement proposal");
  await waitForAssistantTurnSettled(bob.page, 1, "bob-own-turn1");
  expect(await bob.page.getByTestId("team-composer-readonly-banner").count()).toBe(0);

  // GAP 1: Live Sidebar Author filter (`TeamSidebarFilterBar`) in All threads mode.
  const bobSidebar = bob.page.locator("aside, [data-sidebar='sidebar']").first();
  await bob.page
    .getByTestId("team-all-threads-author-filter-trigger")
    .waitFor({ state: "visible", timeout: 15_000 });
  await bob.page.getByTestId("team-all-threads-author-filter-trigger").click();
  await bob.page.getByRole("menuitemcheckbox", { name: /^alice/ }).click();
  await bob.page.keyboard.press("Escape");
  await bob.page.getByTestId("team-author-filter-active-dot").waitFor({ state: "visible" });
  await bob.page.getByTestId("team-author-filter-clear").waitFor({ state: "visible" });
  await expect
    .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 10_000 })
    .not.toContain("Quarterly release notes");
  expect((await bobSidebar.textContent()) ?? "").toContain("bob: Bob announcement proposal");
  await bob.page.getByTestId("team-author-filter-clear").click();
  await expect
    .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 10_000 })
    .toContain("alice: Quarterly release notes");

  // GAP 2: Per-member thread pins in live Web UI (persists across reload for Bob, NOT pinned for Alice).
  const bobPinRow = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Quarterly release notes" })
    .first();
  await bobPinRow.click({ button: "right" });
  await bob.page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await bobPinRow
    .getByRole("button", { name: "Unpin thread" })
    .waitFor({ state: "visible", timeout: 15_000 });

  await bob.page.reload({ waitUntil: "domcontentloaded" });
  await selectTeamWorkspace(bob.page);
  if (
    (await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")) !== "true"
  ) {
    await bob.page.getByTestId("team-colleagues-toggle").click();
  }
  const bobPinRowAfterReload = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Quarterly release notes" })
    .first();
  await bobPinRowAfterReload
    .getByRole("button", { name: "Unpin thread" })
    .waitFor({ state: "visible", timeout: 15_000 });

  const aliceAnnouncementRow = alice.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Quarterly release notes" })
    .first();
  await aliceAnnouncementRow.waitFor({ state: "visible", timeout: 15_000 });
  expect(await aliceAnnouncementRow.getByRole("button", { name: "Unpin thread" }).count()).toBe(0);
  expect(await aliceAnnouncementRow.getByRole("img", { name: "Pinned" }).count()).toBe(0);

  // Bob unpins cleanly via the pin indicator button.
  await bobPinRowAfterReload.getByRole("button", { name: "Unpin thread" }).click();
  await expect
    .poll(
      async () => await bobPinRowAfterReload.getByRole("button", { name: "Unpin thread" }).count(),
      {
        timeout: 10_000,
      },
    )
    .toBe(0);

  // Re-open Bob's own thread before Alice locks it so Bob observes the live lock transition.
  const bobOwnRow = bobSidebar
    .locator("[data-sidebar-row]", { hasText: "Bob announcement proposal" })
    .first();
  await bobOwnRow.focus();
  await bobOwnRow.press("Enter");
  await waitForAssistantTurnSettled(bob.page, 1, "bob-reopen-own");

  // 6. Alice (owner) opens Bob's thread and locks it -> Bob is immediately blocked, Alice can still post!
  await alice.page.getByTestId("team-colleagues-toggle").click();
  const aliceBobRow = alice.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Bob announcement proposal" })
    .first();
  await expect
    .poll(async () => (await aliceBobRow.textContent().catch(() => "")) ?? "", { timeout: 20_000 })
    .toContain("bob: Bob announcement proposal");
  await aliceBobRow.focus();
  await aliceBobRow.press("Enter");
  await waitForAssistantTurnSettled(alice.page, 1, "alice-open-bob-thread");

  const lockButton = alice.page.getByTestId("team-thread-lock-button");
  await lockButton.waitFor({ state: "visible", timeout: 15_000 });
  await lockButton.click();
  await expect
    .poll(async () => await lockButton.getAttribute("data-locked"), { timeout: 15_000 })
    .toBe("true");

  // Bob's browser immediately shows the Locked badge and switches his composer to locked read-only.
  await bob.page
    .getByTestId("team-thread-locked-badge")
    .waitFor({ state: "visible", timeout: 15_000 });
  await expect
    .poll(
      async () =>
        await bob.page
          .getByTestId("team-composer-readonly-banner")
          .getAttribute("data-reason")
          .catch(() => null),
      { timeout: 15_000 },
    )
    .toBe("locked");

  // Alice (owner) can still post in Bob's locked thread, and Bob sees Alice's message live.
  expect(await alice.page.getByTestId("team-composer-readonly-banner").count()).toBe(0);
  await aliceComposer.click();
  await aliceComposer.fill("Owner final decision");
  await aliceComposer.press("Enter");
  await expect
    .poll(
      async () =>
        (await alice.page.locator('[data-message-role="user"]').allTextContents()).join("\n"),
      { timeout: 20_000 },
    )
    .toContain("Owner final decision");
  await expect
    .poll(
      async () =>
        (await bob.page.locator('[data-message-role="user"]').allTextContents()).join("\n"),
      { timeout: 20_000 },
    )
    .toContain("Owner final decision");
  await expect
    .poll(async () => await bob.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 25_000,
    })
    .toBe(0);

  // 7. Unmodified upstream mobile compatibility reusing the same team and threads!
  const aliceForkedSnapshot = await fetchShellSnapshotHttp({
    origin: topology.teamServer.origin,
    accessToken: aliceToken,
    teamAware: true,
  });
  const teamProjectId = aliceForkedSnapshot.projects[0]!.id;
  const aliceAnnouncementThread = aliceForkedSnapshot.threads.find(
    (t) => t.title === "Quarterly release notes",
  )!;
  const aliceLockedThread = aliceForkedSnapshot.threads.find((t) => t.title === "Release lock")!;
  const aliceSecretThread = aliceForkedSnapshot.threads.find((t) => t.title === "Secret roadmap")!;
  expect(aliceAnnouncementThread).toBeDefined();
  expect(aliceLockedThread).toBeDefined();
  expect(aliceSecretThread).toBeDefined();

  // Default mobile visibility (owned_and_followed): Bob sees only his own thread, NOT Alice's unfollowed threads!
  const bobMobileHttpInitial = await fetchShellSnapshotHttp({
    origin: topology.teamServer.origin,
    accessToken: bobMobileToken,
    teamAware: false,
  });
  expect(bobMobileHttpInitial.threads.map((t) => t.title)).toEqual([
    "bob: Bob announcement proposal",
  ]);

  const mobileProvider = bobMobileHttpInitial.threads[0]!.modelSelection.instanceId;
  expect(mobileProvider).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
  await runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mobileClient = yield* makeUpstreamMobileRpcClient(
          topology.teamServer.origin,
          bobMobileToken,
        );

        const config = yield* mobileClient[WS_METHODS.serverGetConfig]({});
        const discovered = config.providers.find(
          (provider) => provider.instanceId === mobileProvider,
        )!;
        expect(config.settings.providerInstances[mobileProvider]).toEqual({
          driver: discovered.driver,
          enabled: true,
          ...(discovered.displayName === undefined ? {} : { displayName: discovered.displayName }),
        });
        expect(
          resolveReportedProviderEnabled(
            config.settings,
            ProjectId.make(teamProjectId),
            discovered,
          ),
        ).toBe(true);

        const liveShellThreads = new Map<string, string>();
        const liveSnoozes = new Map<string, string>();
        const shellFiber = yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
          compactShell: true,
          compactIds: true,
        }).pipe(
          Stream.runForEach((item: OrchestrationV2ShellStreamItem) =>
            Effect.sync(() => {
              if (item.kind === "snapshot") {
                liveShellThreads.clear();
                liveSnoozes.clear();
                for (const t of item.snapshot.threads) {
                  liveShellThreads.set(t.id, t.title);
                  if (t.snoozedUntil != null)
                    liveSnoozes.set(t.id, DateTime.formatIso(t.snoozedUntil));
                }
              } else if (item.kind === "thread.updated") {
                liveShellThreads.set(item.thread.id, item.thread.title);
                if (item.thread.snoozedUntil == null) liveSnoozes.delete(item.thread.id);
                else liveSnoozes.set(item.thread.id, DateTime.formatIso(item.thread.snoozedUntil));
              } else if (item.kind === "thread.removed") {
                liveShellThreads.delete(item.threadId);
              }
            }),
          ),
          Effect.forkScoped,
        );

        // Create Bob's own thread from the upstream mobile client.
        const bobMobileThreadId = ThreadId.make("thread-bob-mobile-e2e");
        yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.create",
          createdBy: "user",
          creationSource: "mobile",
          commandId: CommandId.make("cmd-bob-mobile-create"),
          threadId: bobMobileThreadId,
          projectId: ProjectId.make(teamProjectId),
          title: "Bob mobile task",
          modelSelection: {
            instanceId: mobileProvider,
            model: "default",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });

        yield* Effect.promise(() =>
          expect
            .poll(() => liveShellThreads.get(bobMobileThreadId), { timeout: 15_000 })
            .toBe("bob: Bob mobile task"),
        );
        expect(liveShellThreads.has(aliceAnnouncementThread.id)).toBe(false);
        expect(liveShellThreads.has(aliceLockedThread.id)).toBe(false);
        expect(liveShellThreads.has(aliceSecretThread.id)).toBe(false);

        const mobileProjection = yield* mobileClient[
          ORCHESTRATION_V2_WS_METHODS.getThreadProjection
        ]({ threadId: bobMobileThreadId });
        expect(mobileProjection.thread.title).toBe("bob: Bob mobile task");
        expect(mobileProjection.thread.modelSelection.instanceId).toBe(mobileProvider);

        const mobileTitles = yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({
          threadIds: [bobMobileThreadId, aliceAnnouncementThread.id, aliceSecretThread.id],
        });
        expect(mobileTitles[bobMobileThreadId]).toBe("bob: Bob mobile task");
        expect(mobileTitles[aliceAnnouncementThread.id]).toBe("alice: Quarterly release notes");
        expect(mobileTitles[aliceSecretThread.id]).toBeUndefined();

        const firstThreadStreamItem = yield* mobileClient[
          ORCHESTRATION_V2_WS_METHODS.subscribeThread
        ]({ threadId: bobMobileThreadId }).pipe(
          Stream.filter((item: OrchestrationV2ThreadStreamItem) => item.kind === "snapshot"),
          Stream.runHead,
        );
        expect(
          firstThreadStreamItem._tag === "Some" && firstThreadStreamItem.value.kind === "snapshot"
            ? firstThreadStreamItem.value.projection.thread.title
            : null,
        ).toBe("bob: Bob mobile task");

        // SQLite holds raw unprefixed title; rename sending "bob: Bob renamed task" strips prefix.
        const forkedBeforeRename = yield* Effect.promise(() =>
          fetchShellSnapshotHttp({
            origin: topology.teamServer.origin,
            accessToken: aliceToken,
            teamAware: true,
          }),
        );
        expect(
          forkedBeforeRename.threads.find((t) => t.id === bobMobileThreadId)?.modelSelection
            .instanceId,
        ).toBe(apiInstanceId);
        expect(forkedBeforeRename.threads.find((t) => t.id === bobMobileThreadId)?.title).toBe(
          "Bob mobile task",
        );

        yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.metadata.update",
          commandId: CommandId.make("cmd-bob-mobile-rename"),
          threadId: bobMobileThreadId,
          title: "bob: Bob renamed task",
        });
        yield* Effect.promise(() =>
          expect
            .poll(() => liveShellThreads.get(bobMobileThreadId), { timeout: 15_000 })
            .toBe("bob: Bob renamed task"),
        );
        const forkedAfterRename = yield* Effect.promise(() =>
          fetchShellSnapshotHttp({
            origin: topology.teamServer.origin,
            accessToken: aliceToken,
            teamAware: true,
          }),
        );
        expect(forkedAfterRename.threads.find((t) => t.id === bobMobileThreadId)?.title).toBe(
          "Bob renamed task",
        );

        // Bob follows Alice's "Quarterly release notes" in browser -> mobile live shell receives it,
        // and GAP 1b: TeamSidebarFilterBar "Followed" toggle hides/shows it in Bob's "My threads" view!
        yield* Effect.promise(async () => {
          const row = bobSidebar
            .locator("[data-sidebar-row]", { hasText: "Quarterly release notes" })
            .first();
          await row.waitFor({ state: "visible", timeout: 15_000 });
          await row.focus();
          await row.press("Enter");
          const followBtn = bob.page.getByTestId("team-thread-follow-button");
          await followBtn.waitFor({ state: "visible", timeout: 15_000 });
          await followBtn.click();
          await expect
            .poll(async () => await followBtn.getAttribute("aria-pressed"), { timeout: 10_000 })
            .toBe("true");

          await bob.page.getByTestId("team-me-filter-tab").click();
          const followedFilterBtn = bob.page.getByTestId("team-followed-threads-filter-toggle");
          await followedFilterBtn.waitFor({ state: "visible", timeout: 10_000 });
          expect(await followedFilterBtn.getAttribute("aria-pressed")).toBe("true");
          await expect
            .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 10_000 })
            .toContain("alice: Quarterly release notes");
          await followedFilterBtn.click();
          expect(await followedFilterBtn.getAttribute("aria-pressed")).toBe("false");
          await expect
            .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 10_000 })
            .not.toContain("Quarterly release notes");
          await followedFilterBtn.click();
          await expect
            .poll(async () => (await bobSidebar.textContent()) ?? "", { timeout: 10_000 })
            .toContain("alice: Quarterly release notes");
        });

        yield* Effect.promise(() =>
          expect
            .poll(() => liveShellThreads.get(aliceAnnouncementThread.id), { timeout: 15_000 })
            .toBe("alice: Quarterly release notes"),
        );
        expect(liveShellThreads.has(aliceLockedThread.id)).toBe(false);

        // Per-member snooze overlay via mobile WS (does not leak to Alice).
        const snoozedUntil = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        const followedThreadId = aliceAnnouncementThread.id;
        yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.snooze",
          commandId: CommandId.make("cmd-bob-mobile-snooze"),
          threadId: followedThreadId,
          snoozedUntil,
        });
        yield* Effect.promise(() =>
          expect.poll(() => liveSnoozes.get(followedThreadId)).toBe(snoozedUntil),
        );
        const bobProjection = yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId: followedThreadId,
        });
        expect(DateTime.formatIso(bobProjection.thread.snoozedUntil!)).toBe(snoozedUntil);
        const aliceMobileShell = yield* Effect.promise(() =>
          fetchShellSnapshotHttp({
            origin: topology.teamServer.origin,
            accessToken: aliceToken,
            teamAware: false,
          }),
        );
        expect(
          aliceMobileShell.threads.find((t) => t.id === followedThreadId)?.snoozedUntil,
        ).toBeNull();
        yield* mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.unsnooze",
          commandId: CommandId.make("cmd-bob-mobile-unsnooze"),
          threadId: followedThreadId,
          reason: "user",
        });
        yield* Effect.promise(() =>
          expect.poll(() => liveSnoozes.has(followedThreadId)).toBe(false),
        );

        // Bob flips upstream mobile visibility to "All accessible team threads" -> live push!
        yield* Effect.promise(async () => {
          await bob.open("/settings/teams");
          await bob.page
            .getByTestId("team-mobile-visibility-select")
            .waitFor({ state: "visible", timeout: 15_000 });
          await bob.page.getByTestId("team-mobile-visibility-select").click();
          await bob.page.getByRole("option", { name: "All accessible team threads" }).click();
        });

        yield* Effect.promise(() =>
          expect
            .poll(() => liveShellThreads.get(aliceLockedThread.id), { timeout: 15_000 })
            .toBe("alice: Release lock"),
        );
        expect(liveShellThreads.has(aliceSecretThread.id)).toBe(false);

        // RBAC & clear server-side errors enforced for unmodified mobile client:
        const secretReadExit = yield* Effect.exit(
          mobileClient[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: aliceSecretThread.id,
          }),
        );
        expect(secretReadExit._tag).toBe("Failure");
        const wrappedError = yield* Effect.flip(
          mobileClient[WS_METHODS.serverGetWrappedHistory]({}),
        );
        expect(wrappedError._tag).toBe("EnvironmentAuthorizationError");

        const lockedPostError = yield* Effect.flip(
          mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "mobile",
            commandId: CommandId.make("cmd-bob-mobile-locked-post"),
            threadId: aliceLockedThread.id,
            messageId: MessageId.make("msg-bob-locked"),
            text: "Can I post here?",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        expect(String(lockedPostError.message)).toContain("locked");

        // Local-synced thread posting guidance + scheduled title prefix/rename strip reusing apiInstanceId.
        const aliceWsClient = yield* makeUpstreamMobileRpcClient(
          topology.teamServer.origin,
          aliceToken,
        );
        const aliceLocalThreadId = ThreadId.make("thread-alice-local-synced-e2e");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* aliceWsClient["team.syncLocalThread"]({
          threadId: aliceLocalThreadId,
          projectId: ProjectId.make(teamProjectId),
          title: "Alice local work",
          branch: null,
          executionEnvironmentId: EnvironmentId.make("env-alice-laptop-e2e"),
          executionEnvironmentLabel: "alice's laptop",
          modelSelection: {
            instanceId: apiInstanceId,
            model: "default",
          },
          runs: [],
          messages: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        const localPostError = yield* Effect.flip(
          mobileClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "mobile",
            commandId: CommandId.make("cmd-bob-mobile-local-post"),
            threadId: aliceLocalThreadId,
            messageId: MessageId.make("msg-bob-local"),
            text: "Run on Alice laptop",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        expect(String(localPostError.message)).toContain("Desktop or Web");
        expect(String(localPostError.message)).toContain("Note");

        // Scheduled task title prefix & rename strip (reusing already-configured apiInstanceId).
        const memberScheduleExit = yield* Effect.result(
          mobileClient["scheduledTasks.upsert"]({
            title: "Nightly member",
            prompt: "Run the scheduled check",
            enabled: true,
            schedule: { type: "interval", everyMs: 3_600_000 },
            projectId: ProjectId.make(teamProjectId),
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: mobileProvider, model: "default" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        expect(memberScheduleExit._tag).toBe("Failure");
        if (memberScheduleExit._tag === "Failure") {
          expect(memberScheduleExit.failure.message).toContain("local environment");
        }

        const { task } = yield* aliceWsClient["scheduledTasks.upsert"]({
          title: "Nightly team",
          prompt: "Run the scheduled check",
          enabled: true,
          schedule: { type: "interval", everyMs: 3_600_000 },
          projectId: ProjectId.make(teamProjectId),
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: apiInstanceId, model: "default" },
          runtimeMode: "full-access",
          interactionMode: "default",
          teamMeta: { ownerKind: "team" },
        });
        const run = yield* aliceWsClient["scheduledTasks.runNow"]({ id: task.id });
        expect(run.task.lastRunStatus).toBe("succeeded");
        const snapshot = yield* Effect.promise(() =>
          fetchShellSnapshotHttp({
            origin: topology.teamServer.origin,
            accessToken: aliceToken,
            teamAware: true,
          }),
        );
        const scheduledThread = snapshot.threads.find((thread) => thread.title === "Nightly team");
        if (!scheduledThread) throw new Error("Scheduled thread missing from Team Server");
        const getScheduledTitle = () =>
          runPromise(
            aliceWsClient[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
              threadId: scheduledThread.id,
            }).pipe(Effect.map((projection) => projection.thread.title)),
          );
        expect(yield* Effect.promise(getScheduledTitle)).toBe("scheduled: Nightly team");
        yield* aliceWsClient[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.metadata.update",
          commandId: CommandId.make(`rename-${task.id}`),
          threadId: scheduledThread.id,
          title: "scheduled: scheduled: Nightly renamed",
        });
        expect(yield* Effect.promise(getScheduledTitle)).toBe("scheduled: Nightly renamed");

        yield* Fiber.interrupt(shellFiber);
      }),
    ),
  );

  // 8. Suspension fail-closed: Bob mints a second pairing code, Alice suspends Bob -> redeeming fails with 401!
  await bob.page.getByTestId("team-mobile-pairing-label-input").fill("Bob Tablet");
  await bob.page.getByTestId("team-mobile-pairing-create").click();
  await expect
    .poll(async () => await bob.page.getByTestId("team-mobile-pairing-code").inputValue(), {
      timeout: 15_000,
    })
    .not.toBe(bobPairingCode);
  const bobSecondPairingCode = await bob.page.getByTestId("team-mobile-pairing-code").inputValue();

  await alice.open("/settings/teams");
  await alice.page
    .getByTestId("team-member-suspend-bob")
    .waitFor({ state: "visible", timeout: 15_000 });
  await alice.page.getByTestId("team-member-suspend-bob").click();
  await expect
    .poll(async () => (await alice.page.getByTestId("team-member-bob").textContent()) ?? "", {
      timeout: 15_000,
    })
    .toContain("Suspended");

  const suspendedRedeem = await redeemStandardPairingCodeAsUpstreamMobile({
    origin: topology.teamServer.origin,
    pairingCode: bobSecondPairingCode,
  });
  expect(suspendedRedeem.status).toBe(401);
});
