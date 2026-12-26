// oxlint-disable effecttsgo/node-builtin-import -- Installs a scenario-only Pi executable in isolated test homes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeTeamProviderInstanceId, parseTeamJoinLink } from "@t3tools/contracts/team";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { rpcClientForToken, runPromise } from "../t3.ts";
import type { TeamTopology, TeamMemberHandle } from "./topology.ts";
import { openTeamInviteForm, selectTeamWorkspace } from "./ui-helpers.ts";

// Reuse the scenarios' ACP probes behind a Pi transport, while registration, proxy
// authorization, member credentials and runner isolation exercise production code.
const PI_FIXTURE = String.raw`
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("pi 1.0.2");
  process.exit(0);
}
let model = { provider: "openai", id: "fixture", name: "API fixture", contextWindow: 128000 };
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const reply = (request, data = {}) => send({ type: "response", command: request.type, id: request.id, success: true, data });
let sessionFile;
let streaming = false;
let child;
let probeSessionId;
let replay;
let serial = 0;
const pending = new Map();
const newSession = () => {
  sessionFile = join(process.env.PI_CODING_AGENT_DIR, "sessions", randomUUID() + ".jsonl");
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: randomUUID(), cwd: process.cwd(), timestamp: new Date().toISOString() }) + "\n");
};
newSession();
const acpRequest = (method, params) => new Promise((resolve, reject) => {
  const id = ++serial;
  pending.set(id, { resolve, reject });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});
const startProbe = async () => {
  if (child) return;
  const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "pi-probes.json"), "utf8"));
  const source = decodeURIComponent(new URL(process.env.T3_TEAM_PROXY_URL).pathname.split("/").at(-1));
  const script = manifest[source];
  if (!script) throw new Error("No API probe registered for " + source);
  replay = script.endsWith("/dev-replay-agent.ts");
  child = spawn(process.execPath, [script], { cwd: process.cwd(), env: {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: process.env.T3_MCP_URL,
    T3_ACP_MCP_AUTHORIZATION: "Bearer " + process.env.T3_MCP_BEARER_TOKEN,
  }, stdio: ["pipe", "pipe", "inherit"] });
  process.on("exit", () => child?.kill());
  process.on("SIGTERM", () => { child?.kill(); process.exit(0); });
  child.on("exit", () => { for (const waiter of pending.values()) waiter.reject(new Error("Probe exited")); });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const record = JSON.parse(line);
    const waiter = pending.get(record.id);
    if (waiter) { pending.delete(record.id); record.error ? waiter.reject(new Error(record.error.message)) : waiter.resolve(record.result); }
    const update = record.params?.update;
    if (update?.sessionUpdate === "agent_message_chunk") send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: update.content.text } });
    if (record.method === "session/request_permission") send({ type: "extension_ui_request", id: String(record.id), method: "confirm", title: record.params.toolCall.title, message: "Allow the replayed tool?" });
  });
  await acpRequest("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const session = await acpRequest("session/new", { cwd: process.cwd(), mcpServers: [] });
  probeSessionId = session.sessionId;
};
const prompt = async (request) => {
  streaming = true;
  reply(request, { disposition: "started" });
  send({ type: "agent_start" });
  try {
    // Every execution also proves the configured API key reaches the upstream
    // through the real, per-session Team Provider proxy.
    const response = await fetch(process.env.T3_TEAM_PROXY_URL + "/v1/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + process.env.T3_TEAM_PROXY_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: request.message }] }),
    });
    if (!response.ok) throw new Error("API fixture proxy returned " + response.status);
    await response.text();
    await startProbe();
    if (replay) await acpRequest("session/set_model", { sessionId: probeSessionId, modelId: model.id === "approval" ? "approval" : "todo-list" });
    await acpRequest("session/prompt", { sessionId: probeSessionId, prompt: [{ type: "text", text: request.message }] });
    send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
  } catch (error) {
    send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: String(error) } });
  } finally {
    streaming = false;
    send({ type: "agent_end", messages: [] });
    send({ type: "agent_settled" });
  }
};
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  switch (request.type) {
    case "get_state": reply(request, { sessionFile, model, thinkingLevel: "off", isStreaming: streaming, isCompacting: false, pendingMessageCount: 0 }); break;
    case "get_available_models": reply(request, { models: [model, { ...model, id: "approval", name: "Waiting for approval" }] }); break;
    case "get_commands": reply(request, { commands: [] }); break;
    case "get_entries": reply(request, { entries: [], leafId: null }); break;
    case "get_messages": reply(request, { messages: [] }); break;
    case "new_session": newSession(); reply(request); break;
    case "switch_session": sessionFile = request.sessionPath; reply(request); break;
    case "set_model": model = { ...model, provider: request.provider, id: request.modelId }; reply(request, model); break;
    case "extension_ui_response": child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: Number(request.id), result: { outcome: request.confirmed ? { outcome: "selected", optionId: "allow-once" } : { outcome: "cancelled" } } }) + "\n"); break;
    case "prompt": void prompt(request); break;
    case "abort": child?.kill(); child = undefined; streaming = false; reply(request); send({ type: "agent_settled" }); break;
    default: reply(request);
  }
}
child?.kill();
`;

export function installTeamApiProbe(homes: ReadonlyArray<string>, source: string, script: string) {
  for (const home of homes) {
    const bin = NodePath.join(home, "bin");
    NodeFS.mkdirSync(bin, { recursive: true });
    const manifestPath = NodePath.join(bin, "pi-probes.json");
    const manifest: Record<string, string> = NodeFS.existsSync(manifestPath)
      ? JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"))
      : {};
    manifest[source] = script;
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    NodeFS.writeFileSync(NodePath.join(bin, "pi-fixture.mjs"), PI_FIXTURE);
    NodeFS.writeFileSync(
      NodePath.join(bin, "pi"),
      `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${NodePath.join(bin, "pi-fixture.mjs").replaceAll("'", "'\\''")}' "$@"\n`,
      { mode: 0o755 },
    );
  }
}

export async function configureTeamApiProbe(input: {
  readonly topology: TeamTopology;
  readonly owner: TeamMemberHandle;
  readonly source: ProviderInstanceId;
  readonly script: string;
  readonly model?: string;
  readonly bearerToken?: string;
  readonly setDefaultModel?: boolean;
  readonly skipReload?: boolean;
}) {
  const { topology, owner, source } = input;
  let token = input.bearerToken;
  if (token === undefined) {
    await owner.open("/settings/teams");
    await openTeamInviteForm(owner.page);
    await owner.page.getByTestId("team-invite-role-select").click();
    await owner.page.getByRole("option", { name: "Admin", exact: true }).click();
    await owner.page.getByTestId("team-invite-pseudo-input").fill("fixture-admin");
    const inviteLink = owner.page.getByTestId("team-invite-weblink");
    const previousLink = (await inviteLink.count()) === 0 ? null : await inviteLink.inputValue();
    await owner.page.getByTestId("team-invite-create").click();
    await owner.page.getByTestId("team-invite-generated").waitFor({ state: "visible" });
    await expect
      .poll(async () => {
        const current = await inviteLink.inputValue();
        return (
          current !== previousLink &&
          parseTeamJoinLink(current)?.prefilledPseudo === "fixture-admin"
        );
      })
      .toBe(true);
    const invite = parseTeamJoinLink(await inviteLink.inputValue());
    if (!invite) throw new Error("Missing fixture invite");
    const response = await owner.page.request.post(
      `${topology.teamServer.origin}/api/team/invites/redeem`,
      {
        data: { token: invite.token, pseudo: "fixture-admin" },
      },
    );
    if (!response.ok()) throw new Error(`Fixture invite redemption failed (${response.status()})`);
    token = ((await response.json()) as { readonly accessToken: string }).accessToken;
  }
  const llm = topology.fakeTeamLlm;
  if (!llm) throw new Error("API fixture requires a test API endpoint");
  installTeamApiProbe(
    [
      topology.teamServer.home,
      ...Object.values(topology.members)
        .filter((member) => member.localServerOrigin !== "")
        .map((member) => member.home),
    ],
    source,
    input.script,
  );
  const configuredInstanceId = await runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClientForToken(topology.teamServer.origin, token!);
      const state = yield* client["team.getState"]({});
      if (!state.team) throw new Error("Missing fixture team");
      const instanceId = makeTeamProviderInstanceId(state.team.id, source);
      yield* client["team.upsertProvider"]({
        providerInstanceId: source,
        driver: ProviderDriverKind.make("pi"),
        deliveryStrategy: "proxy",
        upstreamBaseUrl: llm.origin,
        apiKey: llm.expectedApiKey,
      });
      const shell = Option.getOrThrow(
        yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(Stream.runHead),
      );
      if (shell.kind !== "snapshot") throw new Error("Missing fixture shell");
      for (const project of shell.snapshot.projects)
        yield* client["team.assignProject"]({ projectId: project.id });
      if (input.setDefaultModel !== false) {
        yield* client["server.updateSettings"]({
          patch: { defaultModelSelection: { instanceId, model: input.model ?? "default" } },
        });
      }
      return instanceId;
    }).pipe(Effect.scoped),
  );
  if (input.skipReload !== true) {
    await owner.page.reload({ waitUntil: "domcontentloaded" });
    await owner.open("/");
    await selectTeamWorkspace(owner.page);
    await owner.open("/settings/teams");
  }
  return configuredInstanceId;
}
