import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  CommandId,
  EnvironmentId,
  MessageId,
  effectiveTeamThreadNoteHash,
  ThreadId,
  ProviderInstanceId,
  WsRpcGroup,
} from "@t3tools/contracts";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { runPromise } from "../t3.ts";
import { startTeamTopology } from "./topology.ts";
import { openTeamInviteForm, selectTeamWorkspace } from "./ui-helpers.ts";
import { createMemberContextClient } from "./mcp-context-fixture.ts";

const rpcClientForBearer = Effect.fn("scenario.m6.rpcClientForBearer")(function* (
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

test("Personal creator projects stay private through direct password joins, reset, and reconnect", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    viteUrl: app.baseUrl ?? "",
    isolateMemberHome: true,
    members: [
      { pseudo: "alice", role: "owner" },
      { pseudo: "bob", role: "regular" },
    ],
  });
  await topology.teamServer.project("Creator private project");
  await topology.teamServer.project("Assigned knowledge");
  const alice = topology.member("alice");
  const bob = topology.member("bob");
  await alice.pairWithRemoteServer({
    host: topology.teamServer.origin,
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
  const auth = await alice.page.request.post(`${topology.teamServer.origin}/oauth/token`, {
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
  const origin = topology.teamServer.origin;
  const projects = await callBearerRpc(origin, ownerToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
  );
  if (!projects.ok || Option.isNone(projects.result) || projects.result.value.kind !== "snapshot")
    throw new Error("Missing host shell");
  const privateProject = projects.result.value.snapshot.projects.find(
    (project) => project.title === "Creator private project",
  )!;
  const sharedProject = projects.result.value.snapshot.projects.find(
    (project) => project.title === "Assigned knowledge",
  )!;
  await alice.open("/");
  await alice.page.getByTestId("workspace-personal").click();
  await alice.open("/settings/projects");
  await alice.page
    .getByRole("button", { name: /^Assigned knowledge/i })
    .first()
    .click();
  await alice.page.getByTestId("project-team-select").waitFor({ state: "visible" });
  await alice.page.screenshot({
    path: ".e2e/personal-team-creator-assignment-before.png",
    fullPage: true,
  });
  await alice.page.getByTestId("project-team-select").click();
  await alice.page.getByRole("option", { name: "Personal knowledge", exact: true }).click();
  await alice.page
    .getByText("Project assigned to team", { exact: true })
    .waitFor({ state: "visible" });
  await alice.page.screenshot({
    path: ".e2e/personal-team-creator-assignment-after.png",
    fullPage: true,
  });
  await alice.open("/settings/teams");
  const publicUrlInput = alice.page.getByLabel("Public server URL (HTTPS)");
  await publicUrlInput.fill("https://public-team.example.com/");
  await alice.page.getByRole("button", { name: "Save", exact: true }).last().click();
  await expect.poll(() => publicUrlInput.inputValue()).toBe("https://public-team.example.com");
  await publicUrlInput.fill("");
  await alice.page.getByRole("button", { name: "Save", exact: true }).last().click();
  await expect.poll(() => publicUrlInput.inputValue()).toBe("");
  const threadId = ThreadId.make("creator-private-thread");
  const launch = {
    commandId: CommandId.make("creator-private-launch"),
    threadId,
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
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId }),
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
    }),
  );
  if (!sharedLaunch.ok) throw new Error(sharedLaunch.error);
  const terminal = {
    threadId,
    terminalId: "private-host-terminal",
    cwd: privateProject.workspaceRoot,
    cols: 80,
    rows: 24,
  };
  const openedTerminal = await callBearerRpc(origin, ownerToken, (client) =>
    client["terminal.open"](terminal),
  );
  if (!openedTerminal.ok) throw new Error(`Private terminal failed: ${openedTerminal.error}`);
  const scheduleInput = {
    title: "Private scheduled work",
    prompt: "Check my personal project",
    enabled: true,
    schedule: { type: "interval", everyMs: 86400000 },
    projectId: privateProject.id,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: launch.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  } as const;
  const scheduled = await callBearerRpc(origin, ownerToken, (client) =>
    client["scheduledTasks.upsert"](scheduleInput),
  );
  if (!scheduled.ok) throw new Error(scheduled.error);
  const scheduledRun = await callBearerRpc(origin, ownerToken, (client) =>
    client["scheduledTasks.runNow"]({ id: scheduled.result.task.id }),
  );
  if (!scheduledRun.ok) throw new Error(scheduledRun.error);
  expect(scheduledRun.result.task.lastRunStatus).toBe("succeeded");
  await alice.open(`/${topology.teamServer.environmentId}/${sharedThreadId}`);
  await alice.page.getByTestId("team-thread-view-pill").waitFor({ state: "visible" });
  await alice.open(`/${topology.teamServer.environmentId}/${threadId}`);
  await alice.page.getByTestId("team-thread-view-pill").waitFor({ state: "hidden" });
  expect(await alice.page.getByTestId("team-thread-lock-button").count()).toBe(0);
  await alice.page.screenshot({ path: ".e2e/personal-team-private-thread.png", fullPage: true });
  await alice.open("/settings/teams");
  await openTeamInviteForm(alice.page);
  expect(await alice.page.getByTestId("team-invite-role-select").count()).toBe(0);
  await alice.page.screenshot({ path: ".e2e/personal-team-owner-settings.png", fullPage: true });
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
  await bob.page.screenshot({ path: ".e2e/personal-team-member-workspace.png", fullPage: true });
  const login = async (password: string) =>
    bob.page.request.post(`${origin}/api/team/auth/password-login`, {
      data: { pseudo: "bob", password },
    });
  const signedIn = await login("  bob-dedicated-password  ");
  expect(signedIn.status()).toBe(200);
  const member = (await signedIn.json()) as {
    accessToken: string;
    member: { id: import("@t3tools/contracts").TeamMemberId };
  };
  const ownerState = await callBearerRpc(origin, ownerToken, (client) =>
    client["team.getState"]({}),
  );
  if (!ownerState.ok || !ownerState.result.team) throw new Error("Missing Personal Team");
  expect(ownerState.result.currentMember?.role).toBe("regular");
  for (const role of ["owner", "admin", "modo"] as const)
    expect(
      (
        await callBearerRpc(origin, ownerToken, (client) =>
          client["team.createInvite"]({ role, password: "never-issued-password" }),
        )
      ).ok,
    ).toBe(false);
  for (const credential of [ownerToken, member.accessToken])
    expect(
      (
        await callBearerRpc(origin, credential, (client) =>
          client["team.updateMemberRole"]({ memberId: member.member.id, role: "owner" }),
        )
      ).ok,
    ).toBe(false);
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
  for (const type of ["thread.delete", "thread.archive"] as const)
    expect(
      (
        await callBearerRpc(origin, ownerToken, (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type,
            commandId: CommandId.make(`deny-${type}`),
            threadId: peerThread,
          }),
        )
      ).ok,
    ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.metadata.update",
          commandId: CommandId.make("deny-peer-rename"),
          threadId: peerThread,
          title: "Changed",
        }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "message.dispatch",
          commandId: CommandId.make("deny-peer-post"),
          threadId: peerThread,
          messageId: MessageId.make("deny-message"),
          createdBy: "user",
          creationSource: "web",
          text: "Run on Bob's environment",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.setThreadLocked"]({ threadId: peerThread, locked: true }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.setThreadView"]({
          threadId: peerThread,
          viewId: ownerState.result.team!.defaultViewId,
        }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["terminal.open"]({
          ...terminal,
          threadId: peerThread,
          terminalId: "deny-peer-terminal",
        }),
      )
    ).ok,
  ).toBe(false);
  const peerNote = await callBearerRpc(origin, ownerToken, (client) =>
    client["team.createThreadNote"]({
      threadId: peerThread,
      body: "Please review this suggestion individually",
    }),
  );
  if (!peerNote.ok) throw new Error(peerNote.error);
  expect(peerNote.result.status).toBe("pending");
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.resolveThreadNote"]({
          noteId: peerNote.result.id,
          status: "accepted",
          expectedContentHash: effectiveTeamThreadNoteHash(peerNote.result),
        }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client["team.resolveThreadNote"]({
          noteId: peerNote.result.id,
          status: "accepted",
          expectedContentHash: effectiveTeamThreadNoteHash(peerNote.result),
        }),
      )
    ).ok,
  ).toBe(true);
  const creatorMcp = await createMemberContextClient({
    request: alice.page.request,
    origin,
    memberToken: ownerToken,
  });
  expect((await creatorMcp("t3_thread_configure", { threadId: peerThread })).isError).toBe(true);
  expect((await creatorMcp("t3_queue", { action: "list", threadId: peerThread })).isError).toBe(
    true,
  );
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
  await alice.page.screenshot({
    path: ".e2e/personal-team-creator-peer-isolation.png",
    fullPage: true,
  });
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client["team.setThreadView"]({
          threadId: peerThread,
          viewId: ownerState.result.team!.defaultViewId,
        }),
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.delete",
          commandId: CommandId.make("peer-deletes-own-mirror"),
          threadId: peerThread,
        }),
      )
    ).ok,
  ).toBe(true);
  const shell = await callBearerRpc(origin, member.accessToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
  );
  expect(
    shell.ok &&
      Option.isSome(shell.result) &&
      shell.result.value.kind === "snapshot" &&
      shell.result.value.snapshot.projects.map((project) => project.title),
  ).toEqual(["Assigned knowledge"]);
  expect(
    (await callBearerRpc(origin, member.accessToken, (client) => client["terminal.open"](terminal)))
      .ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client["scheduledTasks.subscribe"]({}).pipe(Stream.runHead),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client["scheduledTasks.runNow"]({ id: scheduled.result.task.id }),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: sharedThreadId }),
      )
    ).ok,
  ).toBe(true);
  const hidden = await callBearerRpc(origin, member.accessToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId }),
  );
  expect(hidden.ok).toBe(false);
  expect(
    (
      await callBearerRpc(origin, member.accessToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
          ...launch,
          commandId: CommandId.make("denied-colleague"),
          threadId: ThreadId.make("denied-colleague"),
        }),
      )
    ).ok,
  ).toBe(false);
  const transcript = await bob.page.request.get(
    `${origin}/api/orchestration/threads/${threadId}/transcript`,
    {
      headers: {
        authorization: `Bearer ${member.accessToken}`,
        "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL_VERSION),
      },
    },
  );
  expect(transcript.status()).toBe(403);
  const mcp = await createMemberContextClient({
    request: bob.page.request,
    origin,
    memberToken: member.accessToken,
  });
  expect((await mcp("t3_thread_read", { threadId })).isError).toBe(true);

  expect((await creatorMcp("t3_thread_read", { threadId })).isError).toBe(false);
  expect((await mcp("t3_thread_list", { allProjects: true })).text).not.toContain(
    "Private host execution",
  );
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
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.unassignProject"]({ projectId: sharedProject.id }),
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await callBearerRpc(origin, newToken, (client) =>
        client["team.createThreadNote"]({
          threadId: sharedThreadId,
          body: "Must not enter an unassigned project",
        }),
      )
    ).ok,
  ).toBe(false);
  const after = await callBearerRpc(origin, newToken, (client) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
  );
  expect(
    after.ok &&
      Option.isSome(after.result) &&
      after.result.value.kind === "snapshot" &&
      after.result.value.snapshot.projects,
  ).toEqual([]);
  const restricted = await callBearerRpc(origin, ownerToken, (client) =>
    client["team.createView"]({
      name: "Creator-only reshare",
      readRule: { roles: [], memberIds: [ownerState.result.team!.creatorMemberId!] },
      postRule: { roles: [], memberIds: [] },
    }),
  );
  if (!restricted.ok) throw new Error(restricted.error);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "thread.metadata.update",
          commandId: CommandId.make("private-continuation-title"),
          threadId: sharedThreadId,
          title: "Private continuation before restricted reshare",
        }),
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await callBearerRpc(origin, ownerToken, (client) =>
        client["team.assignProject"]({
          projectId: sharedProject.id,
          defaultViewId: restricted.result.id,
        }),
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await callBearerRpc(origin, newToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: sharedThreadId }),
      )
    ).ok,
  ).toBe(false);
  const restrictedState = await callBearerRpc(origin, newToken, (client) =>
    client["team.getState"]({}),
  );
  expect(
    restrictedState.ok &&
      restrictedState.result.threadAttributions.some((row) => row.threadId === sharedThreadId),
  ).toBe(false);
});
