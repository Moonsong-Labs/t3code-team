import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as EffectAcpErrors from "effect-acp/errors";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { acpMcpContext, acpUnnamedTextEndsInsideCode, makeAcpAdapter } from "./adapter.ts";
import { AcpProviderCapabilities } from "./capabilities.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("makeAcpAdapter teamProtected workspaceEnvironment suppression", () => {
  it.effect(
    "suppresses runtimePolicyEnvironment when teamProtected or Team GitHub sanitization is active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-team-protected-" });
          const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
          const instanceId = ProviderInstanceId.make("acp-test");
          const threadId = ThreadId.make("thread-acp-team");
          const relayEnvs: Array<NodeJS.ProcessEnv> = [];
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.set({
            environmentId: EnvironmentId.make("environment"),
            threadId,
            providerSessionId: "session-acp-team",
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:3773/mcp",
            authorizationHeader: "Bearer session",
            browserToolsAvailable: false,
            relayCommands: (session, host) => {
              relayEnvs.push(host.environment);
              return Effect.succeed(session);
            },
          });
          const adapter = yield* makeAcpAdapter({
            instanceId,
            environment: { GH_TOKEN: "ambient" },
            selfInvocation: { command: process.execPath, entrypoint: undefined },
            flavor: {
              driver: ProviderDriverKind.make("fx"),
              capabilities: AcpProviderCapabilities,
              makeRuntime: (input) => {
                capturedEnvs.push(input.processEnvironment);
                return Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    method: "initialize",
                    code: -32000,
                    errorMessage: "captured",
                  }),
                );
              },
            },
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                IdAllocator.layer,
                Layer.succeed(ProviderHost.ProviderHost, {
                  paths: { stateDir, cwd: stateDir, attachmentsDir: stateDir, logsDir: stateDir },
                  compatibility: () => Effect.undefined,
                } as unknown as ProviderHost.ProviderHost["Service"]),
              ),
            ),
          );

          const baseInput = {
            threadId,
            providerSessionId: ProviderSessionId.make("session-acp-team"),
            modelSelection: { instanceId, model: "default" },
          };
          const policyEnv = { GH_TOKEN: Redacted.make("host-workspace-gh-token") };

          // Non-team session forwards runtimePolicy.environment into processEnvironment.
          yield* Effect.flip(
            adapter.openSession({
              ...baseInput,
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: stateDir,
                environment: policyEnv,
              },
            }),
          );
          // runtimePolicy.teamProtected suppresses runtimePolicyEnvironment.
          yield* Effect.flip(
            adapter.openSession({
              ...baseInput,
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: stateDir,
                environment: policyEnv,
                teamProtected: true,
              },
            }),
          );
          // T3_TEAM_GH_SANITIZE sessionEnvironmentOverride also suppresses runtimePolicyEnvironment.
          yield* Effect.flip(
            adapter.openSession({
              ...baseInput,
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: stateDir,
                environment: policyEnv,
              },
              sessionEnvironmentOverride: { T3_TEAM_GH_SANITIZE: "1" },
            }),
          );

          for (const environments of [capturedEnvs, relayEnvs]) {
            expect(environments.map((env) => env?.GH_TOKEN)).toEqual([
              "host-workspace-gh-token",
              undefined,
              undefined,
            ]);
          }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, McpProviderSessions.layer),
        ),
      ),
  );
});
