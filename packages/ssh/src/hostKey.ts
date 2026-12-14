import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { askpassEnvironment, SshHostKeyPrompt } from "./auth.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  hostKeyVerificationMessage,
  parseSshConfigOutput,
  resolveSshCommand,
  runSshCommand,
  strictHostKeyVerificationMessage,
} from "./command.ts";
import { SshCommandError, SshPasswordPromptError } from "./errors.ts";

const changed = /REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|POSSIBLE DNS SPOOFING/u;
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

const inspectHostKeyPolicy = Effect.fn("ssh/hostKey.inspectHostKeyPolicy")(function* (
  target: DesktopSshEnvironmentTarget,
) {
  // Match sessiontype can apply different policies to the original command and the -N probe.
  const configs = yield* Effect.forEach([["-G"], ["-G", "-N"]], (preHostArgs) =>
    runSshCommand(target, { preHostArgs, timeoutMs: 5000 }).pipe(
      Effect.map(({ stdout }) => parseSshConfigOutput(stdout)),
      Effect.orElseSucceed(() => null),
    ),
  );
  let interactive = true;
  for (const config of configs) {
    const policy = config?.get("stricthostkeychecking")?.toLowerCase() ?? "";
    if (policy === "true" || policy === "yes") return "strict" as const;
    if (!INTERACTIVE_HOST_KEY_POLICIES.has(policy)) interactive = false;
    for (const option of ["proxyjump", "proxycommand"]) {
      const proxy = config?.get(option)?.toLowerCase();
      if (proxy && proxy !== "none") interactive = false;
    }
  }
  return interactive ? ("interactive" as const) : null;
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

const handshake = Effect.fn("ssh/hostKey.handshake")(
  function* (
    target: DesktopSshEnvironmentTarget,
    error: SshCommandError,
    approval?: HostKeyApproval,
  ) {
    const policy = yield* inspectHostKeyPolicy(target);
    if (policy === "strict") {
      const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
        Effect.orElseSucceed(() => target.alias.trim() || target.hostname.trim()),
      );
      return yield* new SshCommandError({
        command: error.command,
        exitCode: error.exitCode,
        stderr: error.stderr,
        message: strictHostKeyVerificationMessage(hostSpec, error.stderr),
      });
    }
    if (!policy || changed.test(error.stderr)) return null;
    return yield* probeHostKey(target, approval);
  },
  Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.succeed(null) }),
);

const changedHostKeyError = Effect.fn("ssh/hostKey.changedHostKeyError")(function* (
  target: DesktopSshEnvironmentTarget,
  destination: string,
  stderr: string,
) {
  const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
    Effect.orElseSucceed(() => destination),
  );
  const platform = yield* HostProcess.Platform;
  return yield* new SshCommandError({
    command: ["ssh"],
    exitCode: 255,
    stderr,
    message: hostKeyVerificationMessage({ target, hostSpec, stderr, platform }) ?? stderr.trim(),
  });
});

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
