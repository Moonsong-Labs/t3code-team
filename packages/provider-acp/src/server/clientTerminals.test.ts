import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ProcessSandbox, type ProcessSandboxWrapInput } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";

class SandboxBlockedError extends Schema.TaggedError<SandboxBlockedError>()("SandboxBlockedError", {
  message: Schema.String,
}) {}

const withTerminals = <A, E>(use: (terminals: AcpClientTerminals) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
    });
    return yield* use(terminals).pipe(Effect.ensuring(terminals.disposeAll));
  }).pipe(Effect.provide(NodeServices.layer));

describe("AcpClientTerminals", () => {
  it.live("runs a command, buffers output, and reports the exit status", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "console.log('hello from acp'); process.exit(3);"],
        });

        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(3);

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.output).toContain("hello from acp");
        expect(output.truncated).toBe(false);
        expect(output.exitStatus?.exitCode).toBe(3);
      }),
    ),
  );

  it.live("resolves terminal environment from the requesting ACP session", () =>
    Effect.gen(function* () {
      const inheritedEnvironment = yield* HostProcess.Environment;
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environmentForSession: (sessionId) =>
          sessionId === "unknown"
            ? undefined
            : {
                T3_ACP_MCP_AUTHORIZATION: sessionId === "session-a" ? "token-a" : "token-b",
                T3CODE_THREAD_ID: sessionId,
              },
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      inheritedEnvironment.T3_TEST_INHERITED = "refreshed";

      for (const [sessionId, expected] of [
        ["session-a", "token-a||session-a|refreshed|T3_TEST_OVERRIDE=request"],
        ["session-b", "token-b||session-b|refreshed|T3_TEST_OVERRIDE=request"],
        ["unknown", "|||refreshed|T3_TEST_OVERRIDE=inherited"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: [
            "-e",
            "const env = process.env; process.stdout.write([env.T3_ACP_MCP_AUTHORIZATION ?? '', env.t3_Acp_Mcp_Endpoint ?? '', env.T3CODE_THREAD_ID ?? '', env.T3_TEST_INHERITED, ...Object.keys(env).filter((name) => name.toUpperCase() === 'T3_TEST_OVERRIDE').map((name) => name + '=' + env[name])].join('|'))",
          ],
          ...(sessionId === "unknown"
            ? {}
            : {
                env: [
                  { name: "T3_TEST_OVERRIDE", value: "first" },
                  { name: "t3_Test_Override", value: "second" },
                  { name: "T3_TEST_OVERRIDE", value: "request" },
                ],
              }),
        });
        yield* terminals.waitForExit({ sessionId, terminalId: created.terminalId });
        const output = yield* terminals.output({ sessionId, terminalId: created.terminalId });
        expect(output.output).toBe(expected);
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3_ACP_MCP_AUTHORIZATION: "launching-thread-token",
        t3_Acp_Mcp_Endpoint: "launching-thread-endpoint",
        T3CODE_THREAD_ID: "launching-thread",
        T3_TEST_INHERITED: "kept",
        T3_TEST_OVERRIDE: "inherited",
      }),
      // Exercise Windows' case-insensitive variable names on every OS.
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("runs Devin shell source with arguments, pipes, and session fallback variables", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environmentForSession: () => ({ T3_ACP_MCP_NODE: "mailbox-probe" }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: 'printf "%s\\n" "$T3_ACP_MCP_NODE" | tr a-z A-Z',
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("MAILBOX-PROBE");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([{ text: "a".repeat(64) + "TAIL", limit: 16 }])(
    "truncates buffered output from the beginning at the $limit byte limit",
    ({ text, limit }) =>
      withTerminals((terminals) =>
        Effect.gen(function* () {
          const created = yield* terminals.create({
            sessionId: "session",
            command: process.execPath,
            // One write per timer tick so the buffer trims across many chunks.
            args: [
              "-e",
              `const t = ${JSON.stringify(text)}; let i = 0; const w = () => { if (i < t.length) { process.stdout.write(t[i++]); setTimeout(w); } }; w();`,
            ],
            outputByteLimit: limit,
          });
          yield* terminals.waitForExit({ sessionId: "session", terminalId: created.terminalId });

          const output = yield* terminals.output({
            sessionId: "session",
            terminalId: created.terminalId,
          });
          expect(output.truncated).toBe(true);
          expect(output.output).toBe(text.slice(-limit));
        }),
      ),
  );

  it.live("kills long-running commands and rejects released terminal handles", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
        });
        yield* terminals.kill({ sessionId: "session", terminalId: created.terminalId });
        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode === 0 ? null : exit.exitCode).not.toBe(0);
        // Windows has no signals: a killed process only reports an exit code.
        if (yield* HostProcess.isWindows) {
          expect(exit.signal).toBeNull();
        } else {
          expect(exit.signal).toBe("SIGTERM");
        }

        yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
        const rejected = yield* Effect.flip(
          terminals.output({ sessionId: "session", terminalId: created.terminalId }),
        );
        expect(rejected.message).toContain("unknown terminal ID");

        expect(terminals.readOutputSnapshot("session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.effect("answers wait_for_exit when a background child keeps the output pipes open", () =>
    Effect.gen(function* () {
      // Models `sh -c "setsid server & echo done"`: sh exits, the orphan inherits stdout/stderr.
      const orphanExited = yield* Deferred.make<void>();
      const heldOpen = Stream.fromEffectDrain(Deferred.await(orphanExited));
      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode("done\n")).pipe(Stream.concat(heldOpen)),
        stderr: heldOpen,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(orphanExited, undefined).pipe(Effect.andThen(terminals.disposeAll)),
      );
      const terminal = yield* terminals.create({ sessionId: "session", command: "fixture" });
      const request = { sessionId: "session", ...terminal };
      const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

      yield* TestClock.adjust("5 seconds");
      expect(waiting.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 0, signal: null });
      const output = yield* terminals.output(request);
      expect(output.output).toBe("done\n");
      expect(output.exitStatus).toEqual({ exitCode: 0, signal: null });
    }),
  );

  it.effect.each([{ deadline: "default", forceKillAfter: undefined, deadlineMillis: 5000 }])(
    "waits for the $deadline deadline before force-killing a SIGTERM-ignoring terminal",
    ({ forceKillAfter, deadlineMillis }) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          // Model a process that only exits when the spawner escalates after its deadline.
          kill: (options) =>
            options?.forceKillAfter === undefined
              ? Deferred.await(exited).pipe(Effect.asVoid)
              : Effect.sleep(options.forceKillAfter).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137))),
                  Effect.asVoid,
                ),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: process.cwd(),
          ...(forceKillAfter === undefined ? {} : { forceKillAfter }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(child)),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137)).pipe(
            Effect.andThen(terminals.disposeAll),
          ),
        );
        const terminal = yield* terminals.create({
          sessionId: "session",
          command: "ignores-SIGTERM",
        });
        const request = { sessionId: "session", ...terminal };
        const killing = yield* terminals.kill(request).pipe(Effect.forkChild);
        const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

        yield* TestClock.adjust(deadlineMillis - 1);
        expect(yield* child.isRunning).toBe(true);
        expect(killing.pollUnsafe()).toBeUndefined();
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* child.isRunning).toBe(false);
        yield* Fiber.join(killing);
        expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 137, signal: null });
      }),
  );

  it.live("rejects terminal handles from a different ACP session", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "owner-session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned');"],
        });
        const foreignRequest = {
          sessionId: "foreign-session",
          terminalId: created.terminalId,
        };
        const results = yield* Effect.forEach(
          [
            terminals.output(foreignRequest),
            terminals.waitForExit(foreignRequest),
            terminals.kill(foreignRequest),
            terminals.release(foreignRequest),
          ],
          (effect) => effect.pipe(Effect.result),
          { concurrency: "unbounded" },
        );

        expect(results.every(Result.isFailure)).toBe(true);
        expect(terminals.readOutputSnapshot("foreign-session", created.terminalId)).toBeUndefined();
        expect(terminals.readOutputSnapshot("owner-session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.live(
    "strips ambient GitHub credentials and applies team broker env inside ACP client terminals",
    () =>
      Effect.gen(function* () {
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: process.cwd(),
          environment: {
            ...process.env,
            GH_TOKEN: "HOST_LEAKED_GH_TOKEN",
            T3_TEAM_GH_BROKER_TOKEN: "other-session",
            GITHUB_TOKEN: "HOST_LEAKED_GITHUB_TOKEN",
            GH_ENTERPRISE_TOKEN: "HOST_LEAKED_GHE_TOKEN",
            GITHUB_ENTERPRISE_TOKEN: "HOST_LEAKED_GITHUB_GHE_TOKEN",
            GH_HOST: "leaked.ghe.local",
          },
          teamProtected: true,
          environmentForSession: (sessionId) =>
            sessionId === "team-session"
              ? {
                  T3_TEAM_GH_SANITIZE: "1",
                  T3_TEAM_GH_BROKER_TOKEN: "t3ghs_session_token",
                  GIT_TERMINAL_PROMPT: "0",
                  GIT_AUTHOR_NAME: "Alice Team",
                }
              : undefined,
        });
        yield* Effect.addFinalizer(() => terminals.disposeAll);

        const created = yield* terminals.create({
          sessionId: "team-session",
          command: process.execPath,
          args: [
            "-e",
            "console.log(JSON.stringify({ gh: process.env.GH_TOKEN ?? null, github: process.env.GITHUB_TOKEN ?? null, ghe: process.env.GH_ENTERPRISE_TOKEN ?? null, githubGhe: process.env.GITHUB_ENTERPRISE_TOKEN ?? null, ghHost: process.env.GH_HOST ?? null, broker: process.env.T3_TEAM_GH_BROKER_TOKEN ?? null, author: process.env.GIT_AUTHOR_NAME ?? null }))",
          ],
        });
        const exit = yield* terminals.waitForExit({
          sessionId: "team-session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(0);
        const out = yield* terminals.output({
          sessionId: "team-session",
          terminalId: created.terminalId,
        });
        expect(JSON.parse(out.output.trim())).toEqual({
          gh: null,
          github: null,
          ghe: null,
          githubGhe: null,
          ghHost: null,
          broker: "t3ghs_session_token",
          author: "Alice Team",
        });
        const unknown = yield* terminals.create({
          sessionId: "unknown",
          command: process.execPath,
          args: [
            "-e",
            "console.log(JSON.stringify([process.env.GH_TOKEN, process.env.GITHUB_TOKEN, process.env.T3_TEAM_GH_BROKER_TOKEN]))",
          ],
        });
        const request = { sessionId: "unknown", terminalId: unknown.terminalId };
        yield* terminals.waitForExit(request);
        expect(JSON.parse((yield* terminals.output(request)).output.trim())).toEqual([
          null,
          null,
          null,
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates untrusted request.env into sandboxEnv, disables external executable binds, and maps cwd to chdir under ProcessSandbox",
    () =>
      Effect.gen(function* () {
        const wrapInputs: Array<ProcessSandboxWrapInput> = [];
        const spawnedCommands: Array<ChildProcess.StandardCommand> = [];
        const exitedHandle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(42),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: "/workspace/root",
          shellCommands: true,
          environment: {
            PATH: "/usr/bin:/bin",
            TRUSTED_HOST_VAR: "trusted",
            LD_PRELOAD: "/host/unsafe.so",
          },
          environmentForSession: () => ({ SESSION_VAR: "session-val" }),
        }).pipe(
          Effect.provideService(ProcessSandbox, {
            enabled: true,
            wrap: (input) => {
              wrapInputs.push(input);
              if (input.command === "reject-me") {
                return Effect.fail(new SandboxBlockedError({ message: "blocked by sandbox" }));
              }
              return Effect.succeed({
                command: "/usr/bin/bwrap",
                args: ["--", input.command, ...input.args],
              });
            },
          }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) spawnedCommands.push(command);
              return Effect.succeed(exitedHandle);
            }),
          ),
        );
        yield* Effect.addFinalizer(() => terminals.disposeAll);

        yield* terminals.create({
          sessionId: "sandbox-session",
          command: "echo",
          args: ["hello"],
          cwd: "/workspace/root/subdir",
          env: [
            { name: "LD_PRELOAD", value: "/tmp/untrusted.so" },
            { name: "UNTRUSTED_REQ_VAR", value: "from-agent" },
          ],
        });

        expect(wrapInputs).toHaveLength(1);
        expect(wrapInputs[0]).toMatchObject({
          command: "echo",
          args: ["hello"],
          cwd: "/workspace/root",
          chdir: "/workspace/root/subdir",
          allowExternalExecutableBind: false,
          sandboxEnv: {
            LD_PRELOAD: "/tmp/untrusted.so",
            UNTRUSTED_REQ_VAR: "from-agent",
          },
        });
        // Untrusted request.env must never bleed into trusted wrap.env or host bwrap env.
        expect(wrapInputs[0]!.env?.TRUSTED_HOST_VAR).toBe("trusted");
        expect(wrapInputs[0]!.env?.SESSION_VAR).toBe("session-val");
        expect(wrapInputs[0]!.env?.UNTRUSTED_REQ_VAR).toBeUndefined();
        expect(wrapInputs[0]!.env?.LD_PRELOAD).toBe("/host/unsafe.so");

        expect(spawnedCommands).toHaveLength(1);
        expect(spawnedCommands[0]!.command).toBe("/usr/bin/bwrap");
        expect(spawnedCommands[0]!.options.env?.TRUSTED_HOST_VAR).toBe("trusted");
        expect(spawnedCommands[0]!.options.env?.UNTRUSTED_REQ_VAR).toBeUndefined();
        expect(spawnedCommands[0]!.options.env?.LD_PRELOAD).toBeUndefined();

        // Rejected sandbox wrap fails closed.
        const rejected = yield* Effect.flip(
          terminals.create({
            sessionId: "sandbox-session",
            command: "reject-me",
            args: ["arg"],
          }),
        );
        expect(rejected.message).toContain("rejected");
      }),
  );
});

describe("resolveEmbeddedTerminalContent", () => {
  it("rewrites terminal content into text from the buffered snapshot", () => {
    const notification = {
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "call-1",
        content: [
          { type: "content" as const, content: { type: "text" as const, text: "before" } },
          { type: "terminal" as const, terminalId: "t3-term-1" },
          { type: "terminal" as const, terminalId: "t3-term-unknown" },
        ],
      },
    };

    const resolved = resolveEmbeddedTerminalContent(notification, (sessionId, terminalId) =>
      sessionId === "session" && terminalId === "t3-term-1"
        ? { output: "compiled 3 files", truncated: false, exitStatus: undefined }
        : undefined,
    );

    expect(resolved.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: { type: "text", text: "compiled 3 files" } },
        { type: "content", content: { type: "text", text: "[terminal t3-term-unknown]" } },
      ],
    });
  });
});
