import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { askpassEnvironment, SshHostKeyPrompt } from "./auth.ts";
import {
  HOST_KEY_CHANGED_PATTERN,
  baseSshArgs,
  buildSshHostSpecEffect,
  hostKeyVerificationMessage,
  parseSshConfigOutput,
  resolveSshCommand,
  runSshCommand,
  strictHostKeyVerificationMessage,
} from "./command.ts";
import { SshCommandError, SshPasswordPromptError } from "./errors.ts";

const changed = HOST_KEY_CHANGED_PATTERN;
const authenticationDenied = /(?:^|\r?\n)[^\r\n]*Permission denied \([^)\r\n]+\)\.?\s*$/u;

export function parseHostKeyPrompt(prompt: string) {
  const match =
    /^The authenticity of host '([^'\r\n]+)' can't be established\.\r?\n(ED25519|ECDSA|RSA|ED25519-SK|ECDSA-SK) key fingerprint is:? (SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048])\.?\r?\n([\s\S]*?)Are you sure you want to continue connecting \(yes\/no(\/\[fingerprint\])?\)\?\s*$/u.exec(
      prompt,
    );
  if (!match || changed.test(prompt) || match[4]?.includes("SHA256:")) return null;
  const [, host, algorithm, fingerprint, note, acceptsFingerprint] = match;
  if (!host || !algorithm || !fingerprint) return null;
  return {
    host,
    algorithm,
    fingerprint,
    note: note?.trim(),
    answer: acceptsFingerprint ? fingerprint : "yes",
  };
}

// Compare the entire inspected prompt, including the host and fingerprint. A jump
// host or a second askpass invocation must never inherit the user's approval.
const posixHelper = `#!/bin/sh
umask 077
set -C
printf '%s' "$1" > "$T3_SSH_CAPTURE" || exit 1
[ -n "$T3_SSH_EXPECTED" ] && [ "$1" = "$T3_SSH_EXPECTED" ] || exit 1
printf '%s\\n' "$T3_SSH_ANSWER"
`;

const windowsHelper = `const fs = require("node:fs");
const prompt = process.argv[2];
fs.writeFileSync(process.env.T3_SSH_CAPTURE, prompt, { flag: "wx", mode: 0o600 });
if (!prompt || prompt !== process.env.T3_SSH_EXPECTED) process.exit(1);
fs.writeSync(1, process.env.T3_SSH_ANSWER + "\\n");
process.exit(0);
`;

const INTERACTIVE_HOST_KEY_POLICIES = new Set(["ask", "accept-new", "no", "false"]);
const HOST_IDENTITY_CONFIG_KEYS = [
  "hostname",
  "port",
  "hostkeyalias",
  "userknownhostsfile",
  "globalknownhostsfile",
] as const;

function extractRemoteCommandArgs(command: ReadonlyArray<string>): ReadonlyArray<string> {
  const separatorIndex = command.indexOf("--");
  if (separatorIndex === -1 || separatorIndex + 2 >= command.length) return [];
  return command.slice(separatorIndex + 2);
}

const inspectHostKeyPolicy = Effect.fn("ssh/hostKey.inspectHostKeyPolicy")(function* (
  target: DesktopSshEnvironmentTarget,
  failedCommand: ReadonlyArray<string>,
) {
  const remoteCommandArgs = extractRemoteCommandArgs(failedCommand);
  // Match sessiontype / Match command can apply different policies, proxies, or destinations to
  // the failing operation vs. the -N probe. Inspect both effective configurations.
  const queries: ReadonlyArray<{
    readonly preHostArgs: ReadonlyArray<string>;
    readonly remoteCommandArgs?: ReadonlyArray<string>;
  }> = [
    remoteCommandArgs.length > 0
      ? { preHostArgs: ["-G"], remoteCommandArgs }
      : { preHostArgs: ["-G"] },
    { preHostArgs: ["-G", "-N"] },
  ];
  const configs = yield* Effect.forEach(queries, (query) =>
    runSshCommand(target, { ...query, timeoutMs: 5000 }).pipe(
      Effect.map(({ stdout }) => parseSshConfigOutput(stdout)),
      Effect.orElseSucceed(() => null),
    ),
  );
  const [operationConfig, probeConfig] = configs;
  if (!operationConfig || !probeConfig) return "lookup-failed" as const;
  let interactive = true;
  for (const config of [operationConfig, probeConfig]) {
    const policy = config.get("stricthostkeychecking")?.toLowerCase() ?? "";
    if (policy === "true" || policy === "yes") return "strict" as const;
    if (!INTERACTIVE_HOST_KEY_POLICIES.has(policy)) interactive = false;
    for (const option of ["proxyjump", "proxycommand"]) {
      const proxy = config.get(option)?.toLowerCase();
      if (proxy && proxy !== "none") interactive = false;
    }
  }
  for (const key of HOST_IDENTITY_CONFIG_KEYS) {
    const operationValue = operationConfig.get(key)?.trim().toLowerCase() ?? "";
    const probeValue = probeConfig.get(key)?.trim().toLowerCase() ?? "";
    if (operationValue !== probeValue) interactive = false;
  }
  return interactive ? ("interactive" as const) : ("disallowed" as const);
});

interface HostKeyApproval {
  readonly prompt: string;
  readonly answer: string;
}

const probeHostKey = Effect.fn("ssh/hostKey.probeHostKey")(
  function* (target: DesktopSshEnvironmentTarget, approval?: HostKeyApproval) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-host-" });
    const shell = path.join(directory, "askpass.sh");
    const capture = path.join(directory, "prompt");
    yield* fs.writeFileString(shell, posixHelper, { mode: 0o700 });
    const windows = (yield* HostProcess.Platform) === "win32";
    const helper = windows ? path.join(directory, "askpass.cjs") : shell;
    if (windows) yield* fs.writeFileString(helper, windowsHelper, { mode: 0o600 });
    const env = yield* askpassEnvironment(helper);
    const args = [
      ...baseSshArgs(target, { batchMode: "no" }),
      "-o",
      "StrictHostKeyChecking=ask",
      "-o",
      "PreferredAuthentications=none",
      "-o",
      "NumberOfPasswordPrompts=0",
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "PermitLocalCommand=no",
      "-o",
      "UpdateHostKeys=no",
      "-o",
      approval ? "LogLevel=INFO" : "LogLevel=ERROR",
      "-N",
      "--",
      yield* buildSshHostSpecEffect(target),
    ];
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(yield* resolveSshCommand, args, {
        env: {
          ...env,
          T3_SSH_CAPTURE: capture,
          T3_SSH_EXPECTED: approval?.prompt ?? "",
          T3_SSH_ANSWER: approval?.answer ?? "",
        },
        extendEnv: true,
        forceKillAfter: "1 second",
        stdin: "ignore",
      }),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
        Stream.runDrain(child.stdout),
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 255) return null;
    if (changed.test(stderr)) {
      return { prompt: null, stderr, changed: true as const };
    }
    const prompt = yield* fs.readFileString(capture).pipe(Effect.orElseSucceed(() => null));
    if (prompt === null) return null;
    return { prompt, stderr, changed: false as const };
  },
  Effect.scoped,
  Effect.orElseSucceed(() => null),
);

const changedHostKeyError = Effect.fn("ssh/hostKey.changedHostKeyError")(function* (
  target: DesktopSshEnvironmentTarget,
  destination: string,
  stderr: string,
  strictPolicy = false,
) {
  const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
    Effect.orElseSucceed(() => destination),
  );
  const platform = yield* HostProcess.Platform;
  return yield* new SshCommandError({
    command: ["ssh"],
    exitCode: 255,
    stderr,
    message:
      hostKeyVerificationMessage({ target, hostSpec, stderr, platform, strictPolicy }) ??
      stderr.trim(),
  });
});

const handshake = Effect.fn("ssh/hostKey.handshake")(
  function* (
    target: DesktopSshEnvironmentTarget,
    error: SshCommandError,
    approval?: HostKeyApproval,
  ) {
    const policy = yield* inspectHostKeyPolicy(target, error.command);
    const destination = target.alias.trim() || target.hostname.trim();
    if (changed.test(error.stderr)) {
      return yield* changedHostKeyError(
        target,
        destination,
        error.stderr,
        policy === "strict" || policy === "lookup-failed",
      );
    }
    if (policy === "strict") {
      const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
        Effect.orElseSucceed(() => destination),
      );
      return yield* new SshCommandError({
        command: error.command,
        exitCode: error.exitCode,
        stderr: error.stderr,
        message: strictHostKeyVerificationMessage(hostSpec, error.stderr),
      });
    }
    if (policy === "lookup-failed") {
      const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
        Effect.orElseSucceed(() => destination),
      );
      const platform = yield* HostProcess.Platform;
      return yield* new SshCommandError({
        command: error.command,
        exitCode: error.exitCode,
        stderr: error.stderr,
        message:
          hostKeyVerificationMessage({
            target,
            hostSpec,
            stderr: error.stderr,
            platform,
            strictPolicy: true,
          }) ?? error.stderr.trim(),
      });
    }
    if (policy !== "interactive") return null;
    return yield* probeHostKey(target, approval);
  },
  Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.succeed(null) }),
);

export const verifyUnknownHostKey = Effect.fn("ssh/hostKey.verifyUnknownHostKey")(function* (
  target: DesktopSshEnvironmentTarget,
  error: SshCommandError,
) {
  const service = yield* SshHostKeyPrompt;
  if (!service.isAvailable || error.exitCode !== 255) return yield* error;
  const destination = target.alias.trim() || target.hostname.trim();
  const inspection = yield* handshake(target, error);
  if (inspection?.changed)
    return yield* changedHostKeyError(target, destination, inspection.stderr);
  if (!inspection?.stderr.includes("Host key verification failed")) return yield* error;
  const key = parseHostKeyPrompt(inspection.prompt);
  if (!key) return yield* error;
  const approved = yield* service.request({
    destination,
    username: target.username,
    port: target.port,
    host: key.host,
    algorithm: key.algorithm,
    fingerprint: key.fingerprint,
  });
  if (!approved)
    return yield* new SshPasswordPromptError({
      message: `SSH verification cancelled for ${destination}.`,
    });
  const trust = yield* handshake(target, error, { prompt: inspection.prompt, answer: key.answer });
  if (trust?.changed) return yield* changedHostKeyError(target, destination, trust.stderr);
  if (trust && trust.prompt !== inspection.prompt) {
    return yield* new SshCommandError({
      command: ["ssh"],
      exitCode: 255,
      stderr: trust.stderr,
      message:
        "The SSH host or fingerprint changed during verification. The key was not trusted. Check with your server administrator.",
    });
  }
  if (trust && /Failed to add the host|Could not create directory/u.test(trust.stderr)) {
    return yield* new SshCommandError({
      command: ["ssh"],
      exitCode: 255,
      stderr: trust.stderr,
      message: trust.stderr.replace(authenticationDenied, "").trim() || trust.stderr.trim(),
    });
  }
  // With authentication disabled, the expected result after host verification is denial.
  if (
    !trust ||
    trust.stderr.includes("Host key verification failed") ||
    !authenticationDenied.test(trust.stderr)
  )
    return yield* error;
});
