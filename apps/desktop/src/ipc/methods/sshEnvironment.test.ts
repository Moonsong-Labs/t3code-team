import { assert, describe, it } from "@effect/vitest";
import { SshHttpBridgeError, SshPasswordPromptError } from "@t3tools/ssh/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { DesktopSshEnvironment } from "../../ssh/DesktopSshEnvironment.ts";
import { DesktopSshPromptCancelledError } from "../../ssh/DesktopSshPasswordPrompts.ts";
import {
  ensureSshEnvironment,
  DesktopSshEnvironmentRequestError,
  fetchSshEnvironmentDescriptor,
} from "./sshEnvironment.ts";

function jsonResponse(request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, never>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

describe("SSH environment IPC", () => {
  it.effect("rejects non-loopback HTTP endpoints before issuing a request", () => {
    let requestCount = 0;
    const layer = layerHttpClient((request) =>
      Effect.sync(() => {
        requestCount += 1;
        return jsonResponse(request, {});
      }),
    );

    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        fetchSshEnvironmentDescriptor.handler({
          httpBaseUrl: "http://remote.example.com:41773/",
        }),
      );
      assert(Exit.isFailure(exit));
      const failure = Cause.findErrorOption(exit.cause);
      assert(Option.isSome(failure));
      const error = failure.value;

      assert.instanceOf(error, DesktopSshEnvironmentRequestError);
      assert.instanceOf(error.cause, SshHttpBridgeError);
      assert.equal(requestCount, 0);
    }).pipe(Effect.provide(layer));
  });
});

it.effect("returns the desktop SSH cancellation result when a host key is declined", () =>
  Effect.gen(function* () {
    const cause = new DesktopSshPromptCancelledError({
      requestId: "host-key",
      destination: "devbox",
    });
    const result = yield* ensureSshEnvironment
      .handler({
        target: { alias: "devbox", hostname: "devbox", username: null, port: null },
      })
      .pipe(
        Effect.provideService(DesktopSshEnvironment, {
          discoverHosts: () => Effect.die("unexpected discovery"),
          resolveHost: () => Effect.die("unexpected resolution"),
          finishTunnelClaim: () => Effect.void,
          disconnectEnvironment: () => Effect.void,
          closeAllTunnels: Effect.void,
          ensureEnvironment: () =>
            Effect.fail(new SshPasswordPromptError({ message: cause.message, cause })),
          prewarmEnvironment: () => Effect.die("unexpected prewarm"),
        }),
      );
    assert.deepEqual(result, { type: "ssh-password-prompt-cancelled", message: cause.message });
  }),
);
