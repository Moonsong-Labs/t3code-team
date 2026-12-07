#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  UPSTREAM_T3CODE_COMMIT,
  UPSTREAM_T3CODE_VERSION,
  formatForkReleaseName,
  formatForkReleaseUpstreamLine,
} from "@t3tools/shared/forkVersion";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

const ReleaseChannel = Schema.Literals(["stable", "nightly", "preview"]);
const ReleaseVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/));
const ShortCommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/i));

class TeamReleaseGitHubOutputError extends Schema.TaggedError<TeamReleaseGitHubOutputError>()(
  "TeamReleaseGitHubOutputError",
  {
    step: Schema.Literals(["config", "append"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.step} GITHUB_OUTPUT for team release metadata.`;
  }
}

const writeOutputs = Effect.fn("resolveTeamReleaseMetadata.writeOutputs")(function* (
  entries: ReadonlyArray<readonly [string, string]>,
  writeGithubOutput: boolean,
) {
  if (!writeGithubOutput) {
    for (const [key, value] of entries) {
      yield* Console.log(`${key}=${value}`);
    }
    return;
  }

  const fs = yield* FileSystem.FileSystem;
  const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
    Effect.mapError((cause) => new TeamReleaseGitHubOutputError({ step: "config", cause })),
  );
  const serialized = entries.map(([key, value]) => `${key}=${value}\n`).join("");
  yield* fs
    .writeFileString(outputPath, serialized, { flag: "a" })
    .pipe(Effect.mapError((cause) => new TeamReleaseGitHubOutputError({ step: "append", cause })));
});

const command = Command.make(
  "resolve-team-release-metadata",
  {
    channel: Flag.Literals("channel", ReleaseChannel.literals).pipe(
      Flag.withDescription("Release channel (stable, nightly, or preview)."),
    ),
    version: Flag.String("version").pipe(
      Flag.withDescription("Fork release version without leading 'v'."),
      Flag.withSchema(ReleaseVersion),
    ),
    shortSha: Flag.String("short-sha").pipe(
      Flag.withDescription("Short commit SHA included in nightly/preview release titles."),
      Flag.withSchema(ShortCommitSha),
      Flag.optional,
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Append outputs to GITHUB_OUTPUT instead of stdout."),
      Flag.withDefault(false),
    ),
  },
  ({ channel, version, shortSha, githubOutput }) => {
    const name = formatForkReleaseName({
      channel,
      version,
      shortSha: Option.getOrUndefined(shortSha),
    });
    const upstreamLine = formatForkReleaseUpstreamLine();
    return writeOutputs(
      [
        ["name", name],
        ["upstream_version", UPSTREAM_T3CODE_VERSION],
        ["upstream_commit", UPSTREAM_T3CODE_COMMIT],
        ["upstream_line", upstreamLine],
      ],
      githubOutput,
    );
  },
).pipe(Command.withDescription("Resolve T3 Code Team release title and upstream base metadata."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
