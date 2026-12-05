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
  return await inviter.page.getByTestId("team-invite-weblink").inputValue();
}

async function redeemBearerToken(input: {
  readonly request: TeamMemberHandle["page"]["request"];
  readonly teamServerOrigin: string;
  readonly joinLink: string;
  readonly pseudo: string;
}): Promise<string> {
  const parsed = parseTeamJoinLink(input.joinLink);
  expect(parsed).not.toBeNull();
  const res = await input.request.post(`${input.teamServerOrigin}/api/team/invites/redeem`, {
    headers: { "content-type": "application/json" },
    data: { token: parsed!.token, pseudo: input.pseudo },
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
    expect(skill.ok).toBe(true);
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
      expect(promoted.ok).toBe(true);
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
      const note = await callBearerRpc(topology.teamServer.origin, bearer, (client) =>
        client["team.createThreadNote"]({
          threadId: ownThreadId,
          body: "Please consider this context.",
        }),
      );
      expect(note.ok && note.result.status).toBe("pending");
    }
  });
}
