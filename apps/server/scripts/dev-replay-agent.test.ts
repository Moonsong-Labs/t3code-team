// oxlint-disable effecttsgo/node-builtin-import -- Standalone script or test harness uses Node builtins directly outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

import { parseReplayTurns, SCENARIOS, streamChunks } from "./dev-replay-agent.ts";

interface AgentMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: {
    readonly update?: {
      readonly sessionUpdate?: string;
      readonly toolCallId?: string;
      readonly status?: string;
      readonly content?: { readonly text?: string };
    };
  };
  readonly result?: { readonly sessionId?: string; readonly stopReason?: string };
  readonly error?: { readonly code?: number };
}

/**
 * Runs the agent over stdio and returns every message it sent until each request is answered.
 * Permission requests get `permissionResult`.
 */
async function talkToAgent(
  requests: ReadonlyArray<(sessionId: string) => object>,
  permissionResult: object = { outcome: { outcome: "selected", optionId: "allow-once" } },
  cancelDuringTool = false,
) {
  const agent = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(new URL("./dev-replay-agent.ts", import.meta.url))],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, T3_DEV_ECHO_TOOL_DELAY_MS: cancelDuringTool ? "30000" : "0" },
    },
  );
  const lines = NodeReadline.createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  const received: Array<AgentMessage> = [];
  let sessionId = "";
  try {
    for (const [index, request] of requests.entries()) {
      agent.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request(sessionId) })}\n`,
      );
      for (;;) {
        const message = JSON.parse((await lines.next()).value as string) as AgentMessage;
        received.push(message);
        if (cancelDuringTool && message.params?.update?.sessionUpdate === "tool_call") {
          agent.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`,
          );
        }
        if (message.method === "session/request_permission") {
          const answer = { jsonrpc: "2.0", id: message.id, result: permissionResult };
          agent.stdin.write(`${JSON.stringify(answer)}\n`);
        }
        if (message.id !== index + 1 || message.method !== undefined) continue;
        sessionId = message.result?.sessionId ?? sessionId;
        break;
      }
    }
  } finally {
    agent.kill();
  }
  return { sessionId, received };
}

describe("dev replay agent", () => {
  it("keeps sessions and tool ids unique across processes and reloads", async () => {
    const prompt = (sessionId: string) => ({ method: "session/prompt", params: { sessionId } });
    const selectTodoList = (sessionId: string) => ({
      method: "session/set_model",
      params: { sessionId, modelId: "todo-list" },
    });
    const run = () =>
      talkToAgent([
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        selectTodoList,
        prompt,
        prompt,
      ]);
    const [first, second] = await Promise.all([run(), run()]);
    expect(first.sessionId).not.toBe(second.sessionId);
    // A server restart loads the same session in a new agent process.
    const reloaded = await talkToAgent([
      () => ({ method: "session/load", params: { sessionId: first.sessionId, cwd: "/tmp" } }),
      () => selectTodoList(first.sessionId),
      () => prompt(first.sessionId),
    ]);
    const toolCallIds = [...first.received, ...reloaded.received].flatMap((message) =>
      message.params?.update?.toolCallId === undefined ? [] : [message.params.update.toolCallId],
    );
    expect(new Set(toolCallIds).size).toBe(6);
  });

  it.each(SCENARIOS)("$id plays a turn without session setup frames", ({ file }) => {
    const turns = parseReplayTurns(NodeFS.readFileSync(new URL(file, import.meta.url), "utf8"));
    expect(turns.length).toBeGreaterThan(0);
    const updates = turns.flatMap((turn) =>
      turn.frames.flatMap(({ frame }) =>
        frame.method === "session/update"
          ? [(frame.params as { update: { sessionUpdate: string } }).update.sessionUpdate]
          : [],
      ),
    );
    expect(updates).toContain("agent_message_chunk");
    expect(updates).not.toContain("available_commands_update");
  });

  it("keeps permission requests and the recorded stop reason in order", () => {
    const turns = parseReplayTurns(
      NodeFS.readFileSync(new URL(SCENARIOS[0].file, import.meta.url), "utf8"),
    );
    const methods = turns[0]!.frames.map(({ frame }) => frame.method);
    expect(methods).toContain("session/request_permission");
    expect(turns[0]!.stopReason).toBe("end_turn");
  });

  it("echoes the user prompt, completes a dummy tool, then confirms success", async () => {
    const { received } = await talkToAgent([
      () => ({ method: "session/new", params: { cwd: "/tmp" } }),
      (sessionId) => ({ method: "session/set_model", params: { sessionId, modelId: "echo-tool" } }),
      (sessionId) => ({
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [
            { type: "text", text: "<external_team>Workspace instructions</external_team>" },
            {
              type: "text",
              text: "<t3_code_instructions>Instructions</t3_code_instructions>\n<user_request>\n<team_instructions>Team rules</team_instructions>\nPlease test this thread behavior\n</user_request>",
            },
            { type: "text", text: "<runtime_info>Runtime instructions</runtime_info>" },
          ],
        },
      }),
    ]);
    const updates = received.flatMap((message) =>
      message.params?.update ? [message.params.update] : [],
    );
    const started = updates.findIndex((update) => update.sessionUpdate === "tool_call");
    const completed = updates.findIndex(
      (update) => update.sessionUpdate === "tool_call_update" && update.status === "completed",
    );
    const before = updates
      .slice(0, started)
      .map((update) => update.content?.text ?? "")
      .join("");
    const after = updates
      .slice(completed + 1)
      .map((update) => update.content?.text ?? "")
      .join("");
    expect(before).toMatch(/^Please test this (?:[a-z]+ ){17}[a-z]+/);
    expect(completed).toBeGreaterThan(started);
    expect(after).toContain("dummy tool call completed successfully");
    expect(received.at(-1)?.result?.stopReason).toBe("end_turn");
  });

  it("can interrupt the long dummy tool before it reports success", async () => {
    const { received } = await talkToAgent(
      [
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        (sessionId) => ({
          method: "session/set_model",
          params: { sessionId, modelId: "echo-tool" },
        }),
        (sessionId) => ({
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: "Test teammate posting" }] },
        }),
      ],
      {},
      true,
    );
    const updates = received.flatMap((message) =>
      message.params?.update ? [message.params.update] : [],
    );
    expect(updates.some((update) => update.sessionUpdate === "tool_call")).toBe(true);
    expect(updates.some((update) => update.status === "completed")).toBe(false);
    expect(updates.map((update) => update.content?.text ?? "").join("")).not.toContain(
      "completed successfully",
    );
    expect(received.at(-1)?.result?.stopReason).toBe("cancelled");
  });

  it("rejects an unknown scenario instead of playing another one", async () => {
    const { received } = await talkToAgent([
      () => ({ method: "session/new", params: { cwd: "/tmp" } }),
      (sessionId) => ({ method: "session/set_model", params: { sessionId, modelId: "typo" } }),
    ]);
    expect(received.at(-1)?.error?.code).toBe(-32602);
  });

  it("ends the turn with a failed tool call when the user rejects an approval", async () => {
    const { received } = await talkToAgent(
      [
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        (sessionId) => ({ method: "session/prompt", params: { sessionId } }),
      ],
      { outcome: { outcome: "selected", optionId: "reject-once" } },
    );
    const updates = received.flatMap((message) =>
      message.params?.update === undefined ? [] : [message.params.update],
    );
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
    expect(updates.some((update) => update.toolCallId?.endsWith("showcase-test"))).toBe(false);
    expect(received.at(-1)?.result?.stopReason).toBe("end_turn");
  });

  it("ends the turn as cancelled when the client cancels an open approval", async () => {
    const { received } = await talkToAgent(
      [
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        (sessionId) => ({ method: "session/prompt", params: { sessionId } }),
      ],
      { outcome: { outcome: "cancelled" } },
    );
    const requestIndex = received.findIndex(
      (message) => message.method === "session/request_permission",
    );
    expect(received.slice(requestIndex + 1).some((message) => message.method !== undefined)).toBe(
      false,
    );
    expect(received.at(-1)?.result?.stopReason).toBe("cancelled");
  });

  it("leaves frames after a prompt's response out of that turn", () => {
    const update = (text: string) => ({
      type: "emit_inbound",
      frame: {
        kind: "notification",
        method: "session/update",
        params: {
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      },
    });
    const transcript = [
      { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
      update("root"),
      { type: "emit_inbound", frame: { kind: "response", method: "session/prompt", result: {} } },
      update("background"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const turns = parseReplayTurns(transcript);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.frames).toHaveLength(1);
  });

  it("streams text in chunks that rebuild the original", () => {
    const text = "One two three four five\n\n```ts\nx\n```";
    const chunks = streamChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });
});
import { assert } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as DocumentText from "../src/provider/DocumentText.ts";

// The v2 scenarios exist to show subagents and background work in a dev server, which only
// the real adapter decides; this runs the agent process through it.
const layer = Layer.mergeAll(
  DocumentText.layer,
  AcpRegistryRuntimeCoordinator.layer,
  AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

const decodeSettings = Schema.decodeEffect(AcpRegistryDriver.configSchema);

const openReplayV2 = Effect.fn("openReplayV2")(function* (scenario: string) {
  const path = yield* Path.Path;
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-dev-replay-",
  });
  const instanceId = ProviderInstanceId.make("devReplayV2");
  const settings = yield* decodeSettings({
    source: "local",
    commandPath: process.execPath,
    commandArgs: [
      yield* path.fromFileUrl(new URL("./dev-replay-agent.ts", import.meta.url)),
      "--acp-v2",
    ],
  });
  const adapter = yield* makeAcpRegistryAdapter({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings,
    environment: { T3_DEV_REPLAY_MAX_DELAY_MS: "20" },
    continuationRequests: { offer: () => Effect.void },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-dev-replay-${scenario}`),
    providerSessionId: ProviderSessionId.make(`session-dev-replay-${scenario}`),
    modelSelection: { instanceId, model: scenario },
    runtimeMode: "full-access",
    cwd,
  });
  return { harness, thread: yield* harness.ensureThread() };
});

describe("dev-replay-agent --acp-v2", () => {
  it.live("shows subagents, one of them outliving the turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("subagents");
      assert.equal((yield* thread.turn("Split the review")).terminal.status, "completed");
      const statuses = harness.subagents().map((subagent) => subagent.status);
      assert.lengthOf(statuses, 5);
      assert.isTrue(statuses.includes("running"));
      yield* harness.awaitEventOf("subagent.updated", () =>
        harness.subagents().every((subagent) => subagent.status === "completed"),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves a background shell pending after the turn until it exits", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("background-shell");
      assert.equal((yield* thread.turn("Start the dev server")).terminal.status, "completed");
      const pending = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
      );
      assert.equal(
        pending.providerThread.pendingBackgroundTasks?.[0]?.description,
        "pnpm dev --port 4173",
      );
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
