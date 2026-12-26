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
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

const ReleaseChannel = Schema.Literals(["stable", "nightly", "preview"]);
const ReleaseVersion = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/,
  ),
);
const ShortCommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/i));

class TeamReleaseMigrationLookupError extends Schema.TaggedError<TeamReleaseMigrationLookupError>()(
  "TeamReleaseMigrationLookupError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to resolve highest server database migration id.";
  }
}

const latestServerMigrationId = Effect.fn("resolveTeamReleaseMetadata.latestServerMigrationId")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* path
      .fromFileUrl(new URL("../apps/server/src/persistence/Migrations/", import.meta.url))
      .pipe(Effect.mapError((cause) => new TeamReleaseMigrationLookupError({ cause })));
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError((cause) => new TeamReleaseMigrationLookupError({ cause })));
    const ids = entries.flatMap((name) => {
      const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
      return id === undefined ? [] : [Number(id)];
    });
    const head = Math.max(0, ...ids);
    if (head <= 0) {
      return yield* new TeamReleaseMigrationLookupError({});
    }
    return head;
  },
);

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
  ({ channel, version, shortSha, githubOutput }) =>
    Effect.gen(function* () {
      const databaseMigration = yield* latestServerMigrationId();
      const name = formatForkReleaseName({
        channel,
        version,
        shortSha: Option.getOrUndefined(shortSha),
      });
      const upstreamLine = formatForkReleaseUpstreamLine(
        UPSTREAM_T3CODE_VERSION,
        UPSTREAM_T3CODE_COMMIT,
        databaseMigration,
      );
      yield* writeOutputs(
        [
          ["name", name],
          ["upstream_version", UPSTREAM_T3CODE_VERSION],
          ["upstream_commit", UPSTREAM_T3CODE_COMMIT],
          ["upstream_line", upstreamLine],
          ["database_migration", String(databaseMigration)],
        ],
        githubOutput,
      );
    }),
).pipe(Command.withDescription("Resolve T3 Code Team release title and upstream base metadata."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
