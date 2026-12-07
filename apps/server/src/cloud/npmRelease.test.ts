import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CLI_RELEASE_REPOSITORY } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const stableVersion = "0.1.0";
const nightlyVersion = "0.1.1-nightly.20261207.1";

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
    expectedVersion: stableVersion,
    body: JSON.stringify([
      { tag_name: `v${nightlyVersion}`, draft: false },
      { tag_name: "v0.1.0-draft", draft: true },
      { tag_name: `v${stableVersion}`, draft: false },
    ]),
  },
  {
    spec: "nightly",
    expectedVersion: nightlyVersion,
    body: JSON.stringify([
      { tag_name: `v${stableVersion}`, draft: false },
      { tag_name: `v${nightlyVersion}`, draft: false },
    ]),
  },
])("resolves $spec from fork GitHub releases and caches for 1 minute", (fixture) =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(fixture.body)));
      }),
    );
    const expected = { version: fixture.expectedVersion };
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(urls).toEqual([
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=1`,
    ]);
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(urls).toHaveLength(2);
  }),
);

it.effect("resolves exact version tags, ignores drafts, and treats 404 as unpublished", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      HttpClient.make((request) => {
        urls.push(request.url);
        if (request.url.endsWith(`/tags/v${stableVersion}`)) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ tag_name: `v${stableVersion}`, draft: false })),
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
    expect(yield* service.get({ spec: stableVersion })).toEqual({ version: stableVersion });
    expect(yield* service.get({ spec: nightlyVersion })).toBeNull();
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    expect(urls).toEqual([
      `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${stableVersion}`,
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
