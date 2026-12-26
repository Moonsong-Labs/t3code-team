import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { TeamSkillSlug } from "@t3tools/contracts/team";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { runPromise } from "../t3.ts";
import { createMemberContextClient } from "./mcp-context-fixture.ts";
import { startTeamTopology } from "./topology.ts";
import { openTeamInviteForm, selectTeamWorkspace } from "./ui-helpers.ts";

const rpcClientForBearer = Effect.fn("scenario.personal.rpcClientForBearer")(function* (
  origin: string,
  bearerToken: string,
) {
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(bearerToken),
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
});

async function callBearerRpc<A, E>(
  origin: string,
  bearerToken: string,
  fn: (client: Effect.Success<ReturnType<typeof rpcClientForBearer>>) => Effect.Effect<A, E>,
): Promise<
  { readonly ok: true; readonly result: A } | { readonly ok: false; readonly error: string }
> {
  return await runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClientForBearer(origin, bearerToken);
      const value = yield* fn(client);
      return { ok: true as const, result: value };
    }).pipe(
      Effect.scoped,
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}: ${JSON.stringify(error)}`
              : JSON.stringify(error),
        }),
      ),
    ),
  );
}

test("Personal Team isolates private projects, rejects team providers/skills/proxy, enforces peer ownership, and handles dedicated password join/reset/reconnect", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    fakeTeamLlm: true,
    isolateMemberHome: true,
    members: [
      { pseudo: "alice", role: "owner" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const privateProjectPath = await topology.teamServer.project(
    "Creator private project",
    {},
    { gitOriginUrl: "https://github.com/private-metadata-repository/repo.git" },
  );
  await topology.teamServer.project("Assigned knowledge");

  const alice = topology.member("alice");
  const bob = topology.member("bob");
  const origin = topology.teamServer.origin;

  // 1. Alice pairs with Team Server and initializes a Personal Team.
  await alice.pairWithRemoteServer({
    host: origin,
    pairingToken: topology.teamServer.pairingToken,
  });
  await alice.open("/settings/teams");
  await alice.page.getByTestId("team-server-select").click();
  await alice.page.getByRole("option", { name: /Team Server/ }).click();
  await alice.page.getByTestId("team-init-name").fill("Personal knowledge");
  await alice.page.getByTestId("team-init-pseudo").fill("alice");
  await alice.page.getByTestId("team-init-submit").click();
  await alice.page.getByTestId("team-member-alice").waitFor({ state: "visible" });

  await alice.page.getByTestId("team-mobile-pairing-create").click();
  await alice.page.getByTestId("team-mobile-pairing-generated").waitFor({ state: "visible" });
  const code = await alice.page.getByTestId("team-mobile-pairing-code").inputValue();
  const auth = await alice.page.request.post(`${origin}/oauth/token`, {
    form: {
      grant_type: AuthTokenExchangeGrantType,
      subject_token_type: AuthEnvironmentBootstrapTokenType,
      requested_token_type: AuthAccessTokenType,
      subject_token: code,
      client_label: "Personal host probe",
      client_device_type: "desktop",
    },
  });
  expect(auth.status()).toBe(200);
  const ownerToken = ((await auth.json()) as { access_token: string }).access_token;

  const projects = await callBearerRpc(origin, ownerToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
  );
  if (!projects.ok || Option.isNone(projects.result) || projects.result.value.kind !== "snapshot") {
    throw new Error("Missing host shell");
  }
  const privateProject = projects.result.value.snapshot.projects.find(
    (project) => project.title === "Creator private project",
  )!;
  const sharedProject = projects.result.value.snapshot.projects.find(
    (project) => project.title === "Assigned knowledge",
  )!;

  // 2. Creator project assignment UI: assign ONLY "Assigned knowledge" to the Personal Team.
  await alice.open("/");
  await alice.page.getByTestId("workspace-personal").click();
  await alice.open("/settings/projects");
  await alice.page
    .getByRole("button", { name: /^Assigned knowledge/i })
    .first()
    .click();
  await alice.page.getByTestId("project-team-select").waitFor({ state: "visible" });
  await alice.page.getByTestId("project-team-select").click();
  await alice.page.getByRole("option", { name: "Personal knowledge", exact: true }).click();
  await alice.page
    .getByText("Project assigned to team", { exact: true })
    .waitFor({ state: "visible" });

  // 3. Private vs shared thread visibility in Alice's UI.
  const privateThreadId = ThreadId.make("creator-private-thread");
  const launch = {
    commandId: CommandId.make("creator-private-launch"),
    threadId: privateThreadId,
    projectId: privateProject.id,
    title: "Private host execution",
    modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "todo-list" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: { type: "root" as const },
    initialMessage: { text: "Review my private project", attachments: [] },
  };
  const launched = await callBearerRpc(origin, ownerToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.launchThread](launch),
  );
  if (!launched.ok) throw new Error(launched.error);
  await expect
    .poll(async () => {
      const projection = await callBearerRpc(origin, ownerToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: privateThreadId }),
      );
      return (
        projection.ok && projection.result.messages.some((message) => message.role === "assistant")
      );
    })
    .toBe(true);

  const sharedThreadId = ThreadId.make("creator-shared-thread");
  const sharedLaunch = await callBearerRpc(origin, ownerToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      ...launch,
      commandId: CommandId.make("creator-shared-launch"),
      threadId: sharedThreadId,
      projectId: sharedProject.id,
      title: "Shared knowledge",
      initialMessage: { text: "Review the shared knowledge", attachments: [] },
    }),
  );
  if (!sharedLaunch.ok) throw new Error(sharedLaunch.error);
  await expect
    .poll(async () => {
      const projection = await callBearerRpc(origin, ownerToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: sharedThreadId }),
      );
      return (
        projection.ok && projection.result.messages.some((message) => message.role === "assistant")
      );
    })
    .toBe(true);

  await alice.open(`/${topology.teamServer.environmentId}/${sharedThreadId}`);
  await alice.page.getByTestId("team-thread-view-pill").waitFor({ state: "visible" });
  await alice.open(`/${topology.teamServer.environmentId}/${privateThreadId}`);
  await alice.page.getByTestId("team-thread-view-pill").waitFor({ state: "hidden" });
  expect(await alice.page.getByTestId("team-thread-lock-button").count()).toBe(0);

  // 4. Dedicated Personal password invite + Bob joins via UI + Personal Team landing page.
  await alice.open("/settings/teams");
  await openTeamInviteForm(alice.page);
  expect(await alice.page.getByTestId("team-invite-role-select").count()).toBe(0);
  await alice.page.getByTestId("team-invite-pseudo-input").fill("bob");
  await alice.page
    .getByLabel("Member password", { exact: true })
    .fill("  bob-dedicated-password  ");
  await alice.page.getByTestId("team-invite-create").click();
  await alice.page.getByTestId("team-invite-generated").waitFor({ state: "visible" });
  const link = new URL(await alice.page.getByTestId("team-invite-weblink").inputValue());
  const token =
    new URLSearchParams(link.hash.slice(1)).get("token") ?? link.searchParams.get("token");
  if (!token) throw new Error("Missing invite token");

  const wrong = await bob.page.request.post(`${origin}/api/team/invites/redeem`, {
    data: { token, pseudo: "bob", password: "wrong-password" },
  });
  expect(wrong.status()).toBe(400);

  await bob.open(
    `/team/join?server=${encodeURIComponent(origin)}#token=${encodeURIComponent(token)}`,
  );
  await bob.page.getByLabel("Password", { exact: true }).fill("  bob-dedicated-password  ");
  await bob.page.getByTestId("team-join-submit").click();
  await selectTeamWorkspace(bob.page);
  await expect.poll(() => new URL(bob.page.url()).pathname).not.toBe("/team/join");
  await bob.page.getByTestId("team-join-submit").waitFor({ state: "hidden" });
  await bob.page.getByTestId("personal-team-landing").waitFor({ state: "visible" });
  await bob.page.getByTestId("personal-team-browse-shared").click();
  await bob.page
    .getByText(/Shared knowledge/)
    .first()
    .click();
  await bob.page.getByTestId("team-thread-view-pill").waitFor({ state: "visible" });
  expect(await bob.page.getByText(/Could not load automations:/).count()).toBe(0);
  expect(await bob.page.getByText("Creator private project", { exact: true }).count()).toBe(0);

  // 5. Direct password login, Personal Team rejections (providers/skills/proxy),
  //    private metadata hiding, and creator-peer banner.
  const login = async (password: string) =>
    bob.page.request.post(`${origin}/api/team/auth/password-login`, {
      data: { pseudo: "bob", password },
    });
  const signedIn = await login("  bob-dedicated-password  ");
  expect(signedIn.status()).toBe(200);
  const member = (await signedIn.json()) as {
    accessToken: string;
    member: { id: import("@t3tools/contracts/team").TeamMemberId };
  };

  // Personal Team rejects team providers, skills, usage, and provider proxy.
  const providerRejected = await callBearerRpc(origin, member.accessToken, (client) =>
    client["team.upsertProvider"]({
      providerInstanceId: ProviderInstanceId.make("company-api"),
      driver: ProviderDriverKind.make("codex"),
      deliveryStrategy: "proxy",
      upstreamBaseUrl: topology.fakeTeamLlm!.origin,
      apiKey: topology.fakeTeamLlm!.expectedApiKey,
    }),
  );
  expect(providerRejected.ok).toBe(false);
  const skillRejected = await callBearerRpc(origin, member.accessToken, (client) =>
    client["team.upsertSkill"]({
      slug: TeamSkillSlug.make("review"),
      providerDriver: "*",
      skillMd: "---\nname: review\ndescription: Review changes\n---\nCheck changed code.",
    }),
  );
  expect(skillRejected.ok).toBe(false);
  const proxyRejected = await alice.page.request.post(
    `${origin}/api/team/provider-proxy/company-api/v1/chat/completions`,
    {
      headers: { authorization: `Bearer ${member.accessToken}` },
      data: { prompt: "compliance probe" },
    },
  );
  expect(proxyRejected.status()).toBe(403);

  // Private host project, workspace path, and git metadata never leak to Personal Team peers.
  const memberHeaders = {
    authorization: `Bearer ${member.accessToken}`,
    "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL_VERSION),
  };
  for (const path of ["/api/projects", "/api/orchestration/shell"]) {
    const response = await bob.page.request.get(`${origin}${path}`, { headers: memberHeaders });
    expect(response.status(), path).toBe(200);
    const payload = JSON.stringify(await response.json());
    expect(payload).toContain("Assigned knowledge");
    expect(payload).not.toContain("Creator private project");
    expect(payload).not.toContain("private-metadata-repository");
    expect(payload).not.toContain(privateProjectPath);
    expect(payload).not.toContain('"devReplay"');
  }
  const hiddenTranscript = await bob.page.request.get(
    `${origin}/api/orchestration/threads/${privateThreadId}/transcript`,
    { headers: memberHeaders },
  );
  expect(hiddenTranscript.status()).toBe(403);

  // Peer MCP context reads shared thread (stripped of host execution metadata) and blocks private thread.
  const peerMcp = await createMemberContextClient({
    request: bob.page.request,
    origin,
    memberToken: member.accessToken,
  });
  const sharedContext = await peerMcp("t3_thread_read", {
    threadId: sharedThreadId,
    view: "activity",
  });
  expect(sharedContext.isError).toBe(false);
  expect(sharedContext.text).toContain("Review the shared knowledge");
  const sharedPayload = JSON.parse(sharedContext.text) as {
    thread: { providerInstanceId?: string | null };
    recentRuns: unknown[];
  };
  expect(sharedPayload.thread.providerInstanceId ?? null).toBeNull();
  expect(sharedPayload.recentRuns).toEqual([]);
  expect((await peerMcp("t3_thread_read", { threadId: privateThreadId })).isError).toBe(true);
  expect((await peerMcp("t3_thread_list", { allProjects: true })).text).not.toContain(
    "Private host execution",
  );

  // Bob syncs a peer local thread -> Alice (creator) sees read-only Fork/Note banner (equal peer isolation).
  const peerThread = ThreadId.make("peer-local-shared");
  const now = DateTime.formatIso(await runPromise(DateTime.now));
  const synced = await callBearerRpc(origin, member.accessToken, (client) =>
    client["team.syncLocalThread"]({
      threadId: peerThread,
      projectId: sharedProject.id,
      title: "Bob shared local work",
      branch: null,
      executionEnvironmentId: EnvironmentId.make("bob-private-device"),
      executionEnvironmentLabel: "Bob's private environment",
      modelSelection: launch.modelSelection,
      runs: [],
      messages: [],
      createdAt: now,
      updatedAt: now,
    }),
  );
  if (!synced.ok) throw new Error(synced.error);

  await alice.open(`/${topology.teamServer.environmentId}/${peerThread}`);
  await alice.page.getByTestId("team-thread-view-pill").waitFor({ state: "visible" });
  expect(await alice.page.getByTestId("team-thread-lock-button").count()).toBe(0);
  expect(await alice.page.getByRole("button", { name: /Change thread view/ }).count()).toBe(0);
  await alice.page
    .getByRole("button", { name: "Fork this thread", exact: true })
    .waitFor({ state: "visible" });
  await alice.page
    .getByRole("button", { name: "Leave a note", exact: true })
    .waitFor({ state: "visible" });

  // Live project revocation: unassigning the shared project immediately removes it from Bob's live shell stream.
  const revokeReady = Promise.withResolvers<void>();
  let sawInitialSharedProject = false;
  const revokedShell = callBearerRpc(origin, member.accessToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({ requestCompletionMarker: true }).pipe(
      Stream.tap((item) =>
        Effect.sync(() => {
          if (
            item.kind === "snapshot" &&
            item.snapshot.projects.some((project) => project.id === sharedProject.id)
          ) {
            sawInitialSharedProject = true;
          }
          if (item.kind === "synchronized") revokeReady.resolve();
        }),
      ),
      Stream.takeUntil(
        (item) =>
          sawInitialSharedProject &&
          item.kind === "snapshot" &&
          item.resolvedRepositoryIdentityRoots === undefined &&
          !item.snapshot.projects.some((project) => project.id === sharedProject.id),
      ),
      Stream.runCollect,
    ),
  );
  await Promise.race([
    revokeReady.promise,
    revokedShell.then((result) => {
      throw new Error(
        `Personal Team shell stream ended before revocation: ${JSON.stringify(result)}`,
      );
    }),
  ]);
  expect(sawInitialSharedProject).toBe(true);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.unassignProject"]({ projectId: sharedProject.id }),
      )
    ).ok,
  ).toBe(true);
  const revokedFrames = await revokedShell;
  expect(revokedFrames.ok).toBe(true);
  if (!revokedFrames.ok) throw new Error(revokedFrames.error);
  const finalRevokedFrame = revokedFrames.result.at(-1);
  expect(finalRevokedFrame?.kind === "snapshot" && finalRevokedFrame.snapshot.projects).toEqual([]);

  // 6. Password reset revokes Bob's live session immediately and allows reconnect with the new password.
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.setMemberPassword"]({
          memberId: member.member.id,
          password: "  bob-replacement-password  ",
        }),
      )
    ).ok,
  ).toBe(true);
  const revoked = await bob.page.request.post(`${origin}/api/auth/websocket-ticket`, {
    headers: { authorization: `Bearer ${member.accessToken}` },
  });
  expect(revoked.status()).toBe(401);
  expect((await login("  bob-dedicated-password  ")).status()).toBe(400);

  const reconnected = await login("  bob-replacement-password  ");
  expect(reconnected.status()).toBe(200);
  const newToken = ((await reconnected.json()) as { accessToken: string }).accessToken;
  expect((await callBearerRpc(origin, newToken, (client) => client["team.getState"]({}))).ok).toBe(
    true,
  );
});
