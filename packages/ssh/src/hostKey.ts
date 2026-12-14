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
} from "./command.ts";
import { SshCommandError, SshPasswordPromptError } from "./errors.ts";

const changed = /REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|POSSIBLE DNS SPOOFING/u;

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

const handshake = Effect.fn("ssh/hostKey.handshake")(
  function* (
    target: DesktopSshEnvironmentTarget,
    approval?: { readonly prompt: string; readonly answer: string },
  ) {
    const config = yield* runSshCommand(target, { preHostArgs: ["-G"], timeoutMs: 5000 });
    const sshConfig = parseSshConfigOutput(config.stdout);
    const strictPolicy = sshConfig.get("stricthostkeychecking")?.trim().toLowerCase() ?? "";
    if (!INTERACTIVE_HOST_KEY_POLICIES.has(strictPolicy)) return null;
    const proxyJump = sshConfig.get("proxyjump")?.trim().toLowerCase();
    if (proxyJump && proxyJump !== "none") return null;
    const proxyCommand = sshConfig.get("proxycommand")?.trim().toLowerCase();
    if (proxyCommand && proxyCommand !== "none") return null;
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
  Effect.timeout("15 seconds"),
  Effect.orElseSucceed(() => null),
);

export const verifyUnknownHostKey = Effect.fn("ssh/hostKey.verifyUnknownHostKey")(function* (
  target: DesktopSshEnvironmentTarget,
  error: SshCommandError,
) {
  const service = yield* SshHostKeyPrompt;
  if (!service.isAvailable || error.exitCode !== 255 || changed.test(error.stderr))
    return yield* error;
  const inspection = yield* handshake(target);
  if (
    !inspection ||
    inspection.changed ||
    !inspection.stderr.includes("Host key verification failed")
  )
    return yield* error;
  const key = parseHostKeyPrompt(inspection.prompt);
  if (!key) return yield* error;
  const destination = target.alias.trim() || target.hostname.trim();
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
  const trust = yield* handshake(target, { prompt: inspection.prompt, answer: key.answer });
  if (trust?.changed) {
    const hostSpec = yield* buildSshHostSpecEffect(target).pipe(
      Effect.orElseSucceed(() => destination),
    );
    const platform = yield* HostProcess.Platform;
    return yield* new SshCommandError({
      command: ["ssh"],
      exitCode: 255,
      stderr: trust.stderr,
      message:
        hostKeyVerificationMessage({
          target,
          hostSpec,
          stderr: trust.stderr,
          platform,
        }) ?? trust.stderr.trim(),
    });
  }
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
      message: trust.stderr.trim(),
    });
  }
  // With authentication disabled, the expected result after host verification is denial.
  if (
    !trust ||
    trust.stderr.includes("Host key verification failed") ||
    !/Permission denied \([^)]+\)\.?\s*$/u.test(trust.stderr)
  )
    return yield* error;
});
