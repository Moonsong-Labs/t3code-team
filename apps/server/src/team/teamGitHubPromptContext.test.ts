// oxlint-disable effecttsgo/node-builtin-import -- Temporary fixture directory for PATH lookup test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { findHostGhBinary, isGhCliInstalled } from "./ghCliAvailability.ts";
import { formatTeamGitHubCapabilityBlock } from "./teamGitHubPromptContext.ts";

describe("formatTeamGitHubCapabilityBlock", () => {
  it("renders a compact connected summary without pull_request_* when no forge remote exists", () => {
    const block = formatTeamGitHubCapabilityBlock({
      actorLabel: "team member: elois",
      connected: true,
      host: "github.com",
      login: "librelois",
      authMethod: "pat",
      needsReconnect: false,
      projectRepository: null,
      ghCliInstalled: false,
      hasPullRequestTools: false,
    });

    expect(block).toContain("## GitHub (team member: elois)");
    expect(block).toContain("connected to github.com as `librelois` (PAT)");
    expect(block).toContain("GIT_AUTHOR_NAME");
    expect(block).toContain("GIT_COMMITTER_EMAIL");
    expect(block).toContain('pass explicit `repository` ("owner/repo")');
    expect(block).toContain("`gh` is NOT installed on this host");
    expect(block).toContain("`github_status`");
    expect(block).toContain("`create_issue`");
    expect(block).toContain("`unlink_issue`");
    expect(block).toContain("`list_thread_issues`");
    expect(block).not.toContain("`pull_request_create`");
    expect(block).not.toContain("`ci_logs`");
  });

  it("includes pull_request_* and ci_* tools when the project has a forge remote", () => {
    const block = formatTeamGitHubCapabilityBlock({
      actorLabel: "team member: elois",
      connected: true,
      host: "github.com",
      login: "librelois",
      authMethod: "oauth",
      needsReconnect: false,
      projectRepository: "Moonsong-Labs/t3code-team",
      ghCliInstalled: true,
      hasPullRequestTools: true,
    });

    expect(block).toContain("connected to github.com as `librelois` (OAuth)");
    expect(block).toContain("Project repo: `Moonsong-Labs/t3code-team`.");
    expect(block).toContain("`gh` is available and pre-authenticated via T3 wrapper");
    expect(block).toContain("`pull_request_create`");
    expect(block).toContain("`ci_logs`");
    expect(block).toContain("`ci_rerun`");
  });

  it("only advertises MCP tools for an automation account", () => {
    const block = formatTeamGitHubCapabilityBlock({
      automation: true,
      actorLabel: "team automation",
      connected: true,
      host: "github.com",
      login: "bot",
      authMethod: "pat",
      needsReconnect: false,
      projectRepository: "acme/app",
      ghCliInstalled: true,
      hasPullRequestTools: true,
    });
    expect(block).toContain("`pull_request_read`");
    expect(block).not.toContain("pre-authenticated");
    expect(block).not.toContain("injected automatically");
  });

  it("reports disconnected and reconnect states accurately", () => {
    const reconnect = formatTeamGitHubCapabilityBlock({
      actorLabel: "team member: alice",
      connected: false,
      host: "github.com",
      login: "alice",
      authMethod: "oauth",
      needsReconnect: true,
      projectRepository: null,
      ghCliInstalled: false,
      hasPullRequestTools: false,
    });
    expect(reconnect).toContain("GitHub reconnect required");

    const disconnected = formatTeamGitHubCapabilityBlock({
      actorLabel: "team automation",
      connected: false,
      host: null,
      login: null,
      authMethod: null,
      needsReconnect: false,
      projectRepository: null,
      ghCliInstalled: false,
      hasPullRequestTools: false,
    });
    expect(disconnected).toContain("## GitHub (team automation)");
    expect(disconnected).toContain("not connected");
  });
});

describe("ghCliAvailability", () => {
  it.effect("finds executable gh on PATH while honoring excludeDirs", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gh-avail-"));
      try {
        const wrapperDir = NodePath.join(root, "wrapper");
        const binDir = NodePath.join(root, "bin");
        NodeFS.mkdirSync(wrapperDir);
        NodeFS.mkdirSync(binDir);
        const wrapperGh = NodePath.join(wrapperDir, "gh");
        const realGh = NodePath.join(binDir, "gh");
        NodeFS.writeFileSync(wrapperGh, "#!/bin/sh\n", { mode: 0o755 });
        NodeFS.writeFileSync(realGh, "#!/bin/sh\n", { mode: 0o755 });

        expect(
          findHostGhBinary({
            platform: "linux",
            pathEnv: `${wrapperDir}${NodePath.delimiter}${binDir}`,
            excludeDirs: [wrapperDir],
          }),
        ).toBe(realGh);
        expect(
          yield* isGhCliInstalled([wrapperDir]).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, { PATH: wrapperDir }),
          ),
        ).toBe(false);
        expect(
          yield* isGhCliInstalled([wrapperDir]).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              PATH: `${wrapperDir}${NodePath.delimiter}${binDir}`,
            }),
          ),
        ).toBe(true);
        expect(
          yield* isGhCliInstalled().pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, {
              PATH: wrapperDir,
              T3_TEAM_GH_BROKER_ENDPOINT: NodePath.join(wrapperDir, "s"),
            }),
          ),
        ).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
