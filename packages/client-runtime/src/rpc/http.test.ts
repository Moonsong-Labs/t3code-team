import { describe, expect, it } from "@effect/vitest";
import {
  TEAM_CLIENT_CAPABILITY_HEADER,
  TEAM_CLIENT_CAPABILITY_VALUE,
} from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makeEnvironmentHttpApiClient,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
  TeamsClientCapability,
} from "./http.ts";

const recordingClient = (requested: Array<string>, headers?: Array<Record<string, string>>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    headers?.push({ ...request.headers });
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );

  it.effect(
    "sends X-T3-Teams-Client when TeamsClientCapability is enabled and separates plain vs teams group cache keys",
    () =>
      Effect.gen(function* () {
        const urls: Array<string> = [];
        const capturedHeaders: Array<Record<string, string>> = [];
        const httpClient = recordingClient(urls, capturedHeaders);
        const headerKey = TEAM_CLIENT_CAPABILITY_HEADER.toLowerCase();

        const plainGroup = yield* metadataClient(httpClient, "https://team.test/");
        const teamsGroup = yield* metadataClient(httpClient, "https://team.test/").pipe(
          Effect.provideService(TeamsClientCapability, true),
        );
        expect(teamsGroup).not.toBe(plainGroup);
        expect(
          yield* metadataClient(httpClient, "https://team.test/").pipe(
            Effect.provideService(TeamsClientCapability, true),
          ),
        ).toBe(teamsGroup);

        yield* Effect.ignore(plainGroup.descriptor());
        yield* Effect.ignore(teamsGroup.descriptor());

        const plainApi = yield* makeEnvironmentHttpApiClient("https://team.test/").pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
        const teamsApi = yield* makeEnvironmentHttpApiClient("https://team.test/").pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(TeamsClientCapability, true),
        );
        yield* Effect.ignore(plainApi.metadata.descriptor());
        yield* Effect.ignore(teamsApi.metadata.descriptor());

        expect(capturedHeaders.map((h) => h[headerKey] ?? null)).toEqual([
          null,
          TEAM_CLIENT_CAPABILITY_VALUE,
          null,
          TEAM_CLIENT_CAPABILITY_VALUE,
        ]);
      }),
  );
});
