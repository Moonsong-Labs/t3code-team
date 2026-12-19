// oxlint-disable effecttsgo/node-builtin-import -- runs the generated launch command with spawnSync to check its real quoting
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  AGENT_OOM_SCORE_ADJ,
  agentScopeCommand,
  agentScopeLauncherScript,
  sanitizeHostEnvForSandboxLaunch,
} from "./AgentScope.ts";
import * as HostProcess from "./HostProcess.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentScopeCommand", () => {
  it("raises the OOM score and execs the command with its arguments in the same process", () => {
    const launch = agentScopeCommand({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s\\n" "$$" "$(cat /proc/self/oom_score_adj)" "$@"',
        "agent",
        "a b",
        "$HOME",
      ],
    });
    const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
      encoding: "utf8",
    });
    const [pid, score, ...args] = child.stdout.trimEnd().split("\n");
    expect(Number(pid)).toBe(child.pid);
    expect(Number(score)).toBe(AGENT_OOM_SCORE_ADJ);
    expect(args).toEqual(["a b", "$HOME"]);

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const launcher = NodePath.join(directory, "launch's");
      NodeFS.writeFileSync(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      const launched = NodeChildProcess.spawnSync(launcher, ["--flag", "it's"], {
        encoding: "utf8",
      });
      const [launchedPid, launchedScore, ...launchedArgs] = launched.stdout.trimEnd().split("\n");
      expect(Number(launchedPid)).toBe(launched.pid);
      expect(Number(launchedScore)).toBe(AGENT_OOM_SCORE_ADJ);
      expect(launchedArgs).toEqual(["a b", "$HOME", "--flag", "it's"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("sanitizeHostEnvForSandboxLaunch", () => {
  it("strips dynamic-linker, shell-startup, and interpreter injection variables while keeping safe ones", () => {
    expect(sanitizeHostEnvForSandboxLaunch(undefined)).toEqual({});
    expect(
      sanitizeHostEnvForSandboxLaunch({
        PATH: "/usr/bin:/bin",
        HOME: "/home/alice",
        XDG_RUNTIME_DIR: "/run/user/1000",
        T3_SAFE_VAR: "ok",
        UNSET_VAR: undefined,
        LD_PRELOAD: "/tmp/evil.so",
        ld_preload: "/tmp/evil-lower.so",
        LD_LIBRARY_PATH: "/tmp/libs",
        "BASH_FUNC_exploit%%": "() { evil; }",
        "bash_func_lower%%": "() { evil; }",
        NODE_OPTIONS: "--require=/tmp/hook.js",
        BASH_ENV: "/tmp/startup.sh",
        ENV: "/tmp/sh-env.sh",
        IFS: ":",
        PYTHONPATH: "/tmp/py",
        ZDOTDIR: "/tmp/zsh",
      }),
    ).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/alice",
      XDG_RUNTIME_DIR: "/run/user/1000",
      T3_SAFE_VAR: "ok",
    });
  });
});
