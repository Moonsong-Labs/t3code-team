import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLI_RELEASE_REPOSITORY } from "@t3tools/shared/cliRelease";
import { formatForkReleaseUpstreamLine } from "@t3tools/shared/forkVersion";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const stableVersion = "0.1.0";
const nightlyVersion = "0.1.1-nightly.20261207.1";
const stableBody = formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d", 130);
const nightlyBody = formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d", 131);

const makeService = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  env: Readonly<Record<string, string | undefined>> = {},
) {
  return yield* NpmRelease.make().pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.provideService(HostProcess.Environment, env),
  );
});

it.effect.each([
  {
    spec: "latest",
    expected: { version: stableVersion, databaseMigration: 130 },
    body: JSON.stringify([
      { tag_name: `v${nightlyVersion}`, draft: false, body: nightlyBody },
      { tag_name: "v0.1.0-draft", draft: true, body: stableBody },
      { tag_name: `v${stableVersion}`, draft: false, body: stableBody },
    ]),
  },
  {
    spec: "nightly",
    expected: { version: nightlyVersion, databaseMigration: 131 },
    body: JSON.stringify([
      { tag_name: `v${stableVersion}`, draft: false, body: stableBody },
      { tag_name: `v${nightlyVersion}`, draft: false, body: nightlyBody },
    ]),
  },
])(
  "resolves $spec from fork GitHub releases, retains databaseMigration, and caches for 1 minute",
  (fixture) =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const headers: Array<Readonly<Record<string, string>>> = [];
      const service = yield* makeService(
        HttpClient.make((request) => {
          urls.push(request.url);
          headers.push(request.headers);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(fixture.body)));
        }),
        { GH_TOKEN: "test-token" },
      );
      expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
      expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
      expect(urls).toEqual([
        `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=1`,
      ]);
      expect(headers[0]?.["authorization"]).toBe("Bearer test-token");
      expect(headers[0]?.["user-agent"]).toBe("t3code-team");
      yield* TestClock.adjust("1 minute");
      expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
      expect(urls).toHaveLength(2);
    }),
);

it.effect("paginates releases when earlier pages contain only another channel", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        urls.push(request.url);
        const body = request.url.endsWith("page=1")
          ? JSON.stringify([{ tag_name: `v${nightlyVersion}`, draft: false, body: nightlyBody }])
          : JSON.stringify([{ tag_name: `v${stableVersion}`, draft: false, body: stableBody }]);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
      }),
    );
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: stableVersion,
      databaseMigration: 130,
    });
    expect(urls).toEqual([
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=1`,
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=2`,
    ]);
  }),
);

it.effect("resolves exact version tags, retains migration metadata, and ignores drafts/404s", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        urls.push(request.url);
        if (request.url.endsWith(`/tags/v${stableVersion}`)) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ tag_name: `v${stableVersion}`, draft: false, body: stableBody }),
              ),
            ),
          );
        }
        if (request.url.endsWith("/tags/v0.0.9")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ tag_name: "v0.0.9", draft: false, body: null })),
            ),
          );
        }
        if (request.url.endsWith(`/tags/v${nightlyVersion}`)) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ tag_name: `v${nightlyVersion}`, draft: true })),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 })),
        );
      }),
    );
    expect(yield* service.get({ spec: stableVersion })).toEqual({
      version: stableVersion,
      databaseMigration: 130,
    });
    expect(yield* service.get({ spec: "0.0.9" })).toEqual({ version: "0.0.9" });
    expect(yield* service.get({ spec: nightlyVersion })).toBeNull();
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    expect(urls).toEqual([
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${stableVersion}`,
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v0.0.9`,
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${nightlyVersion}`,
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v9.9.9`,
    ]);
  }),
);

it.effect("fails with ServerNpmReleaseError on HTTP error, invalid payload, or timeout", () =>
  Effect.gen(function* () {
    const service = yield* makeService(
      HttpClient.make((request) => {
        if (request.url.includes("tags/v0.1.0")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("rate limited", { status: 403 })),
          );
        }
        if (request.url.includes("tags/v0.1.1")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("not-json")));
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(new ReadableStream())),
        );
      }),
    );
    const forbidden = yield* service.get({ spec: "0.1.0" }).pipe(Effect.result);
    expect(Result.isFailure(forbidden)).toBe(true);
    if (Result.isFailure(forbidden)) {
      expect(forbidden.failure).toBeInstanceOf(ServerNpmReleaseError);
    }

    const malformed = yield* service.get({ spec: "0.1.1" }).pipe(Effect.result);
    expect(Result.isFailure(malformed)).toBe(true);

    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
  }),
);

it.effect("rejects invalid release specs before making HTTP requests", () =>
  Effect.gen(function* () {
    const service = yield* makeService(
      HttpClient.make(() => Effect.die("invalid specs must not call GitHub")),
    );
    const result = yield* service
      .get({ spec: "--registry=https://example.com" })
      .pipe(Effect.result);
    expect(Result.isFailure(result)).toBe(true);
  }),
);
