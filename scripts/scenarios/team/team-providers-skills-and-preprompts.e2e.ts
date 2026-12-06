import { createMemberContextClient } from "./mcp-context-fixture.ts";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  CommandId,
  ThreadId,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamSkillSlug,
  WsRpcGroup,
  parseTeamJoinLink,
} from "@t3tools/contracts";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import { runPromise } from "../t3.ts";
import { startTeamTopology, type TeamMemberHandle } from "./topology.ts";
import { openTeamInviteForm } from "./ui-helpers.ts";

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

async function createInviteLink(input: {
  readonly inviter: TeamMemberHandle;
  readonly roleLabel: string;
  readonly pseudo: string;
}): Promise<string> {
  const { inviter, roleLabel, pseudo } = input;
  await openTeamInviteForm(inviter.page);
  if (await inviter.page.getByTestId("team-invite-role-select").isVisible()) {
    await inviter.page.getByTestId("team-invite-role-select").click();
    await inviter.page.getByRole("option", { name: roleLabel }).click();
  }
  await inviter.page.getByTestId("team-invite-pseudo-input").fill(pseudo);
  if (await inviter.page.getByLabel("Member password", { exact: true }).isVisible())
    await inviter.page
      .getByLabel("Member password", { exact: true })
      .fill("scenario-member-password");
  await inviter.page.getByTestId("team-invite-create").click();
  await inviter.page
    .getByTestId("team-invite-generated")
    .waitFor({ state: "visible", timeout: 15_000 });
  await expect
    .poll(async () => await inviter.page.getByTestId("team-invite-weblink").inputValue(), {
      timeout: 15_000,
    })
    .toContain(`pseudo=${encodeURIComponent(pseudo)}`);
  return await inviter.page.getByTestId("team-invite-weblink").inputValue();
}

async function redeemBearerToken(input: {
  readonly request: TeamMemberHandle["page"]["request"];
  readonly teamServerOrigin: string;
  readonly joinLink: string;
  readonly password?: string;
  readonly pseudo: string;
}): Promise<string> {
  const parsed = parseTeamJoinLink(input.joinLink);
  expect(parsed).not.toBeNull();
  const res = await input.request.post(`${input.teamServerOrigin}/api/team/invites/redeem`, {
    headers: { "content-type": "application/json" },
    data: {
      token: parsed!.token,
      pseudo: input.pseudo,
      ...(input.password ? { password: input.password } : {}),
    },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { readonly accessToken: string };
  return body.accessToken;
}

for (const teamType of ["personal", "professional"] as const) {
  test(`${teamType} team enforces API provider compliance and safe collaboration assets`, async ({
    app,
  }) => {
    await using topology = await startTeamTopology({
      viteUrl: app.baseUrl ?? "",
      fakeTeamLlm: true,
      isolateMemberHome: true,
      members: [{ pseudo: "alice", role: "owner" }],
    });
    const hostProjectId =
      teamType === "personal" ? await topology.teamServer.project("Host knowledge") : null;
    if (teamType === "personal") {
      await topology.teamServer.project(
        "private-metadata-title",
        {},
        { gitOriginUrl: "https://github.com/private-metadata-repository/repo.git" },
      );
      await topology.teamServer.project(
        "unassigned-metadata-title",
        {},
        { gitOriginUrl: "https://github.com/unassigned-metadata-repository/repo.git" },
      );
    }
    const alice = topology.member("alice");
    await alice.pairWithRemoteServer({
      host: topology.teamServer.origin,
      pairingToken: topology.teamServer.pairingToken,
    });
    await alice.open("/settings/teams");
    await alice.page.getByTestId("team-server-select").click();
    await alice.page.getByRole("option", { name: /Team Server/ }).click();
    await alice.page.getByTestId("team-type-select").click();
    await alice.page
      .getByRole("option", {
        name: teamType === "personal" ? "Personal Team" : "Professional Team",
        exact: true,
      })
      .click();
    await alice.page.getByTestId("team-init-name").fill("Compliance Team");
    await alice.page.getByTestId("team-init-pseudo").fill("alice");
    await alice.page.getByTestId("team-init-submit").click();
    await alice.page
      .getByTestId("team-member-alice")
      .waitFor({ state: "visible", timeout: 15_000 });
    const joinLink = await createInviteLink({
      inviter: alice,
      roleLabel: "Admin",
      pseudo: "admin_api",
    });
    const bearer = await redeemBearerToken({
      request: alice.page.request,
      teamServerOrigin: topology.teamServer.origin,
      joinLink,
      ...(teamType === "personal" ? { password: "scenario-member-password" } : {}),
      pseudo: "admin_api",
    });
    const state = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.getState"]({}),
    );
    expect(state.ok && state.result.team?.teamType).toBe(teamType);
    const providerInstanceId = ProviderInstanceId.make("company-api");
    const provider = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.upsertProvider"]({
        providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        deliveryStrategy: "proxy",
        upstreamBaseUrl: topology.fakeTeamLlm!.origin,
        apiKey: topology.fakeTeamLlm!.expectedApiKey,
      }),
    );
    expect(provider.ok).toBe(teamType === "professional");
    const consumer = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.upsertProvider"]({
        providerInstanceId: ProviderInstanceId.make("consumer"),
        driver: ProviderDriverKind.make("antigravity"),
        deliveryStrategy: "remote-only",
      }),
    );
    expect(consumer.ok).toBe(false);
    const skill = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.upsertSkill"]({
        slug: TeamSkillSlug.make("review"),
        providerDriver: "*",
        skillMd: "---\nname: review\ndescription: Review changes\n---\nCheck changed code.",
      }),
    );
    expect(skill.ok).toBe(teamType === "professional");
    const proxy = await alice.page.request.post(
      `${topology.teamServer.origin}/api/team/provider-proxy/company-api/v1/chat/completions`,
      { headers: { authorization: `Bearer ${bearer}` }, data: { prompt: "compliance probe" } },
    );
    expect(proxy.status()).toBe(teamType === "personal" ? 403 : 200);
    const usage = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.listProviderUsage"]({}),
    );
    expect(usage.ok).toBe(teamType === "professional");
    const safeState = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
      client["team.getState"]({}),
    );
    expect(JSON.stringify(safeState)).not.toContain(topology.fakeTeamLlm!.expectedApiKey);
    if (teamType === "personal") {
      await alice.open("/settings/teams");
      await alice.page.getByTestId("team-mobile-pairing-create").click();
      await alice.page.getByTestId("team-mobile-pairing-generated").waitFor({ state: "visible" });
      const pairingCode = await alice.page.getByTestId("team-mobile-pairing-code").inputValue();
      const auth = await alice.page.request.post(`${topology.teamServer.origin}/oauth/token`, {
        form: {
          grant_type: AuthTokenExchangeGrantType,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          subject_token: pairingCode,
          client_label: "Creator compliance probe",
          client_device_type: "mobile",
        },
      });
      expect(auth.status()).toBe(200);
      const creatorToken = ((await auth.json()) as { access_token: string }).access_token;
      if (!state.ok || !state.result.currentMember || !hostProjectId)
        throw new Error("Missing Personal Team fixture identity");
      const colleagueId = state.result.currentMember.id;
      const promoted = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
        client["team.updateMemberRole"]({ memberId: colleagueId, role: "owner" }),
      );
      expect(promoted.ok).toBe(false);
      const projects = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
          Stream.runHead,
          Effect.map((item) =>
            Option.isSome(item) && item.value.kind === "snapshot"
              ? item.value.snapshot.projects.find(
                  (project) => project.workspaceRoot === hostProjectId,
                )?.id
              : undefined,
          ),
        ),
      );
      if (!projects.ok || projects.result === undefined) throw new Error("Missing host project ID");
      const sharedProjectId = projects.result;
      const hiddenProjects = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
            Stream.runHead,
            Effect.map((item) =>
              Option.isSome(item) && item.value.kind === "snapshot"
                ? item.value.snapshot.projects.filter((project) =>
                    project.title.endsWith("metadata-title"),
                  )
                : [],
            ),
          ),
      );
      if (!hiddenProjects.ok || hiddenProjects.result.length !== 2)
        throw new Error("Missing hidden project fixtures");
      const privateProject = hiddenProjects.result.find(
        (project) => project.title === "private-metadata-title",
      )!;
      const unassignedProject = hiddenProjects.result.find(
        (project) => project.title === "unassigned-metadata-title",
      )!;
      const creatorMemberId = state.result.team!.creatorMemberId!;
      const privateProjectView = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) =>
          client["team.createView"]({
            name: "Private project",
            readRule: { roles: [], memberIds: [creatorMemberId] },
            postRule: { roles: [], memberIds: [] },
          }),
      );
      if (!privateProjectView.ok) throw new Error("Missing private project View");
      for (const assignment of [
        { projectId: projects.result },
        { projectId: privateProject.id, defaultViewId: privateProjectView.result.id },
      ]) {
        expect(
          (
            await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
              client["team.assignProject"](assignment),
            )
          ).ok,
        ).toBe(true);
      }
      const deniedPreprompt = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.upsertPreprompt"]({
          name: "Unreviewed instruction",
          providerDriver: "*",
          content: "INJECT_WITHOUT_OWNER_APPROVAL",
          injectionScope: "turn",
          enabled: true,
        }),
      );
      expect(deniedPreprompt.ok).toBe(false);
      const deniedGitHubConfig = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.setGitHubAppConfig"]({
          mode: "github_app",
          clientId: "unreviewed-app",
          enabled: true,
        }),
      );
      expect(deniedGitHubConfig.ok).toBe(false);
      for (const path of ["revoke", "issue"]) {
        const response = await alice.page.request.post(
          `${topology.teamServer.origin}/api/team/github-lease/${path}`,
          {
            headers: { authorization: `Bearer ${bearer}` },
            data: {},
          },
        );
        expect(response.status()).toBe(403);
      }
      const assets = await alice.page.request.get(
        `${topology.teamServer.origin}/api/team/assets?since=0`,
        { headers: { authorization: `Bearer ${bearer}` } },
      );
      expect(assets.status()).toBe(200);
      expect(await assets.json()).toMatchObject({ skills: [], preprompts: [], revision: 0 });
      const ownThreadId = ThreadId.make("personal-host-creator");
      const launch = {
        commandId: CommandId.make("creator-launch"),
        threadId: ownThreadId,
        projectId: projects.result,
        title: "Creator host execution",
        modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "todo-list" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        workspaceStrategy: { type: "root" as const },
        initialMessage: { text: "Review the shared knowledge", attachments: [] },
      };
      const created = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.launchThread](launch),
      );
      if (!created.ok) throw new Error(`Creator launch refused: ${created.error}`);
      await expect
        .poll(
          async () => {
            const projection = await callBearerRpc(
              topology.teamServer.origin,
              creatorToken,
              (client) =>
                client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: ownThreadId }),
            );
            return (
              projection.ok &&
              projection.result.messages.some((message) => message.role === "assistant")
            );
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      const deniedLaunch = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
          ...launch,
          commandId: CommandId.make("colleague-launch"),
          threadId: ThreadId.make("colleague-host"),
        }),
      );
      expect(deniedLaunch.ok).toBe(false);
      const readable = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId: ownThreadId }),
      );
      expect(readable.ok).toBe(true);
      if (!readable.ok) throw new Error(readable.error);
      expect(readable.result.runs).toEqual([]);
      expect(readable.result.providerSessions).toEqual([]);
      expect(readable.result.runtimeRequests).toEqual([]);
      expect(readable.result.thread.worktreePath).toBeNull();
      expect(readable.result.thread.providerInstanceId).toBe(
        ProviderInstanceId.make("shared-context"),
      );
      expect(
        readable.result.turnItems.every(
          (item) => item.type === "user_message" || item.type === "assistant_message",
        ),
      ).toBe(true);
      const snapshot = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId: ownThreadId }).pipe(
          Stream.runHead,
        ),
      );
      expect(
        snapshot.ok &&
          Option.isSome(snapshot.result) &&
          snapshot.result.value.kind === "snapshot" &&
          snapshot.result.value.projection.runs.length,
      ).toBe(0);
      for (const suffix of ["", "/bounded", "/transcript"]) {
        const response = await alice.page.request.get(
          `${topology.teamServer.origin}/api/orchestration/threads/${ownThreadId}${suffix}`,
          {
            headers: {
              authorization: `Bearer ${bearer}`,
              "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL_VERSION),
            },
          },
        );
        expect(response.status()).toBe(200);
        const text = await response.text();
        expect(text).not.toContain('"providerInstanceId":"devReplay"');
        expect(text).not.toContain('"type":"dynamic_tool"');
      }

      const privateView = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
        client["team.createView"]({
          name: "Creator private",
          readRule: { roles: [], memberIds: [state.result.team!.creatorMemberId!] },
          postRule: { roles: [], memberIds: [] },
        }),
      );
      if (!privateView.ok) throw new Error(privateView.error);
      const privateThreadId = ThreadId.make("private-host-context");
      const privateThread = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
            ...launch,
            commandId: CommandId.make("private-context"),
            threadId: privateThreadId,
            teamViewId: privateView.result.id,
            title: "PRIVATE_UNSHARED_CONTEXT",
            initialMessage: { text: "PRIVATE_UNSHARED_CONTEXT", attachments: [] },
          }),
      );
      expect(privateThread.ok).toBe(true);
      for (const fixture of [
        {
          threadId: ThreadId.make("shared-settled"),
          projectId: projects.result,
          teamViewId: state.result.team!.defaultViewId,
        },
        {
          threadId: ThreadId.make("private-view-settled"),
          projectId: projects.result,
          teamViewId: privateView.result.id,
        },
        {
          threadId: ThreadId.make("private-project-settled"),
          projectId: privateProject.id,
          teamViewId: privateProjectView.result.id,
        },
      ]) {
        const createdForCounts = await callBearerRpc(
          topology.teamServer.origin,
          creatorToken,
          (client) =>
            client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
              ...fixture,
              commandId: CommandId.make(`create-${fixture.threadId}`),
              title: "Settlement count fixture",
              modelSelection: launch.modelSelection,
              runtimeMode: launch.runtimeMode,
              interactionMode: launch.interactionMode,
              workspaceStrategy: launch.workspaceStrategy,
            }),
        );
        expect(createdForCounts.ok).toBe(true);
        const settled = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "thread.settle",
            commandId: CommandId.make(`settle-${fixture.threadId}`),
            threadId: fixture.threadId,
          }),
        );
        if (!settled.ok) throw new Error(`Could not settle ${fixture.threadId}: ${settled.error}`);
      }
      const settlementQuery = { limit: 0, before: { settledAt: "2099-01-01T00:00:00.000Z" } };
      const creatorCounts = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) => client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads](settlementQuery),
      );
      expect(creatorCounts.ok && creatorCounts.result.counts).toEqual(
        expect.arrayContaining([
          { projectId: projects.result, count: 2 },
          { projectId: privateProject.id, count: 1 },
        ]),
      );
      const demotedReader = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) => client["team.updateMemberRole"]({ memberId: colleagueId, role: "regular" }),
      );
      expect(demotedReader.ok).toBe(false);
      const countVisibility = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.updateMyMobileVisibility"]({
          upstreamClientThreadVisibility: "all_accessible",
        }),
      );
      expect(countVisibility.ok).toBe(true);
      const regularCounts = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads](settlementQuery),
      );
      expect(regularCounts.ok && regularCounts.result.counts).toEqual([
        { projectId: projects.result, count: 1 },
      ]);
      const contextClient = await createMemberContextClient({
        request: alice.page.request,
        origin: topology.teamServer.origin,
        memberToken: bearer,
      });
      const sharedContext = await contextClient("t3_thread_read", {
        threadId: ownThreadId,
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
      expect(sharedContext.text).not.toContain('"runtimeRequests"');
      expect((await contextClient("t3_thread_read", { threadId: privateThreadId })).isError).toBe(
        true,
      );
      const listedContext = await contextClient("t3_thread_list", { allProjects: true });
      if (listedContext.isError)
        throw new Error(`Personal Team context list failed: ${listedContext.text}`);
      expect(listedContext.text).not.toContain("PRIVATE_UNSHARED_CONTEXT");
      const searchedContext = await contextClient("t3_thread_search", {
        query: "PRIVATE_UNSHARED_CONTEXT",
      });
      expect(searchedContext.isError).toBe(false);
      expect(searchedContext.text).not.toContain("PRIVATE_UNSHARED_CONTEXT");
      const deniedContextWrite = await contextClient("t3_thread_send", {
        threadId: ownThreadId,
        message: "Must not execute",
      });
      expect(deniedContextWrite.isError).toBe(true);
      const promotedReader = await callBearerRpc(
        topology.teamServer.origin,
        creatorToken,
        (client) => client["team.updateMemberRole"]({ memberId: colleagueId, role: "owner" }),
      );
      expect(promotedReader.ok).toBe(false);
      const promotedCounts = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads](settlementQuery),
      );
      expect(promotedCounts.ok && promotedCounts.result.counts).toEqual([
        { projectId: projects.result, count: 1 },
      ]);
      expect(
        (
          await alice.page.request.get(`${topology.teamServer.origin}/api/voice/status`, {
            headers: { authorization: `Bearer ${creatorToken}` },
          })
        ).status(),
      ).toBe(200);
      for (const token of [bearer]) {
        const headers = {
          authorization: `Bearer ${token}`,
          "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL_VERSION),
        };
        for (const path of ["/api/voice/status", "/api/voice/models", "/api/voice/cloud/keys"]) {
          const response = await alice.page.request.get(`${topology.teamServer.origin}${path}`, {
            headers,
          });
          expect(response.status(), path).toBe(403);
        }
        for (const [path, data] of [
          [
            "/api/voice/post-process",
            {
              options: {
                speechCustomWords: [],
                speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
              },
              transcript: "MUST_NOT_TRIGGER_HOST_INFERENCE",
              draft: { text: "", selection: { start: 0, end: 0 } },
            },
          ],
          [
            "/api/projects/mutate",
            {
              type: "project.create",
              commandId: "denied-http-project",
              projectId: "denied-http-project",
              title: "Denied",
              workspaceRoot: "/tmp/forbidden",
            },
          ],
          [
            "/api/pull-requests/diff",
            { projectId: projects.result, repository: "owner/repo", number: 1 },
          ],
          ["/api/observability/v1/traces", {}],
        ] as const) {
          const response = await alice.page.request.post(`${topology.teamServer.origin}${path}`, {
            headers,
            data,
          });
          expect(response.status(), path).toBe(403);
        }
        for (const path of [
          "/api/device-hub/api/devices",
          "/api/preview-stream/download?threadId=personal-host-creator&tabId=private&id=private",
          "/ws/voice",
        ]) {
          const issued = await alice.page.request.post(
            `${topology.teamServer.origin}/api/auth/websocket-ticket/media`,
            { headers },
          );
          expect(issued.status()).toBe(200);
          const { ticket } = (await issued.json()) as { ticket: string };
          const separator = path.includes("?") ? "&" : "?";
          const response = await alice.page.request.get(
            `${topology.teamServer.origin}${path}${separator}wsTicket=${encodeURIComponent(ticket)}`,
          );
          expect(response.status(), path).toBe(403);
        }
        for (const path of ["/api/projects", "/api/orchestration/shell"]) {
          const response = await alice.page.request.get(`${topology.teamServer.origin}${path}`, {
            headers,
          });
          expect(response.status(), path).toBe(200);
          const payload = JSON.stringify(await response.json());
          expect(payload).not.toContain(hostProjectId);
          expect(payload).not.toContain('"devReplay"');
          expect(payload).not.toMatch(/private-metadata|unassigned-metadata/);
          expect(payload).toContain("Host knowledge");
        }
      }
      const streamReady = Promise.withResolvers<void>();
      const liveProjects = callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({ requestCompletionMarker: true }).pipe(
          Stream.tap((item) =>
            Effect.sync(() => {
              if (item.kind === "synchronized") streamReady.resolve();
            }),
          ),
          Stream.takeUntil(
            (item) =>
              item.kind === "project.updated" && item.project.title === "shared-live-marker",
          ),
          Stream.runCollect,
        ),
      );
      await Promise.race([
        streamReady.promise,
        liveProjects.then((result) => {
          throw new Error(`Project stream ended before updates: ${JSON.stringify(result)}`);
        }),
      ]);
      for (const [projectId, title] of [
        [privateProject.id, "private-metadata-live"],
        [unassignedProject.id, "unassigned-metadata-live"],
        [projects.result, "shared-live-marker"],
      ] as const) {
        const changed = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
          client["projects.mutate"]({
            type: "project.update",
            commandId: CommandId.make(`rename-${title}`),
            projectId,
            title,
          }),
        );
        expect(changed.ok).toBe(true);
      }
      const live = await liveProjects;
      expect(live.ok).toBe(true);
      expect(JSON.stringify(live)).not.toMatch(/private-metadata|unassigned-metadata/);
      expect(JSON.stringify(live)).toContain("shared-live-marker");
      const sharedNote = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.createThreadNote"]({
          threadId: ownThreadId,
          body: "Please consider this shared context.",
        }),
      );
      expect(sharedNote.ok && sharedNote.result.status).toBe("pending");
      const revokeReady = Promise.withResolvers<void>();
      const revokedProjects = callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({ requestCompletionMarker: true }).pipe(
          Stream.tap((item) =>
            Effect.sync(() => {
              if (item.kind === "synchronized") revokeReady.resolve();
            }),
          ),
          Stream.takeUntil(
            (item) =>
              item.kind === "snapshot" &&
              item.resolvedRepositoryIdentityRoots === undefined &&
              !item.snapshot.projects.some((project) => project.id === projects.result),
          ),
          Stream.runCollect,
        ),
      );
      await Promise.race([
        revokeReady.promise,
        revokedProjects.then((result) => {
          throw new Error(`Project stream ended before revocation: ${JSON.stringify(result)}`);
        }),
      ]);
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
            client["team.unassignProject"]({ projectId: sharedProjectId }),
          )
        ).ok,
      ).toBe(true);
      const revoked = await revokedProjects;
      expect(revoked.ok).toBe(true);
      if (!revoked.ok) throw new Error(revoked.error);
      const finalFrame = revoked.result.at(-1);
      expect(finalFrame?.kind === "snapshot" && finalFrame.snapshot.projects).toEqual([]);
      const archive = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]({}),
      );
      expect(archive.ok).toBe(true);
      expect(JSON.stringify(archive)).not.toContain(hostProjectId);
      expect(JSON.stringify(archive)).not.toMatch(/private-metadata|unassigned-metadata/);
      const family = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({ threadId: ownThreadId }),
      );
      expect(family.ok).toBe(false);
      const hostConfig = await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
        client["server.getConfig"]({}),
      );
      if (!hostConfig.ok) throw new Error("Missing host configuration");
      const terminal = {
        threadId: ownThreadId,
        terminalId: "compliance",
        cwd: hostConfig.result.cwd,
        cols: 80,
        rows: 24,
      };
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, creatorToken, (client) =>
            client["terminal.open"](terminal),
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
            client["terminal.open"](terminal),
          )
        ).ok,
      ).toBe(false);
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
            client["terminal.observe"](terminal).pipe(Stream.runHead),
          )
        ).ok,
      ).toBe(false);
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
            client["server.refreshProviders"]({}),
          )
        ).ok,
      ).toBe(false);
      expect(
        (
          await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
            client["agentSessions.scan"]({}),
          )
        ).ok,
      ).toBe(false);
      const note = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.createThreadNote"]({
          threadId: ownThreadId,
          body: "Please consider this context.",
        }),
      );
      expect(note.ok).toBe(false);
    }
  });
}
