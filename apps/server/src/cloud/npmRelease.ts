import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_REPOSITORY,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { parseForkReleaseDatabaseMigration } from "@t3tools/shared/forkVersion";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const RELEASE_INDEX_MAX_PAGES = 10;
const RELEASE_LOOKUP_TIMEOUT = Duration.seconds(15);

const GitHubReleaseEntry = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeReleaseList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(GitHubReleaseEntry)),
);
const decodeReleaseEntry = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubReleaseEntry));
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

const resolveGithubToken = (
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const token = env["GH_TOKEN"]?.trim() || env["GITHUB_TOKEN"]?.trim();
  return token ? token : undefined;
};

const toServerRelease = (version: string, body: string | null | undefined): ServerNpmRelease => {
  const databaseMigration = parseForkReleaseDatabaseMigration(body);
  return {
    version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  };
};

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const env = yield* HostProcess.Environment;

  const fetchGithub = Effect.fn("NpmRelease.fetchGithub")(function* (url: string) {
    const unreachable = new ServerNpmReleaseError({
      reason: `Could not reach ${CLI_RELEASE_REPOSITORY} releases.`,
    });
    const token = resolveGithubToken(env);
    const baseRequest = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
      HttpClientRequest.setHeader("User-Agent", "t3code-team"),
    );
    const request =
      token === undefined
        ? baseRequest
        : HttpClientRequest.setHeader(baseRequest, "Authorization", `Bearer ${token}`);
    return yield* Effect.gen(function* () {
      const response = yield* http.execute(request);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(RELEASE_LOOKUP_TIMEOUT),
      Effect.mapError(() => unreachable),
    );
  });

  const lookupTrack = Effect.fn("NpmRelease.lookupTrack")(function* (
    channel: "stable" | "nightly",
  ) {
    for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
      const body = yield* fetchGithub(cliReleaseIndexPageUrl(page));
      if (Option.isNone(body)) return null;
      const decoded = Option.getOrUndefined(decodeReleaseList(body.value));
      if (decoded === undefined) {
        return yield* new ServerNpmReleaseError({
          reason: `GitHub returned invalid release metadata for ${CLI_RELEASE_REPOSITORY}.`,
        });
      }
      const version = newestCliReleaseVersion(decoded, channel);
      if (version !== undefined) {
        const matched = decoded.find((entry) => !entry.draft && entry.tag_name === `v${version}`);
        return toServerRelease(version, matched?.body);
      }
      if (decoded.length === 0) break;
    }
    return null;
  });

  const lookupExact = Effect.fn("NpmRelease.lookupExact")(function* (spec: string) {
    const body = yield* fetchGithub(
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${encodeURIComponent(spec)}`,
    );
    if (Option.isNone(body)) return null;
    const decoded = Option.getOrUndefined(decodeReleaseEntry(body.value));
    if (decoded === undefined || decoded.tag_name !== `v${spec}`) {
      return yield* new ServerNpmReleaseError({
        reason: `GitHub returned invalid release metadata for ${CLI_RELEASE_REPOSITORY}.`,
      });
    }
    if (decoded.draft === true) return null;
    return toServerRelease(spec, decoded.body);
  });

  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      if (spec === "latest") return yield* lookupTrack("stable");
      if (spec === "nightly") return yield* lookupTrack("nightly");
      return yield* lookupExact(spec);
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );

  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
