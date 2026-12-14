import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  SSH_HOST_KEY_PROMPT_CHANNEL,
  SSH_PASSWORD_PROMPT_CHANNEL,
  SSH_PASSWORD_PROMPT_SETTLED_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

interface SentMessage {
  readonly channel: string;
  readonly args: readonly unknown[];
}

function makeTestWindow(
  options: {
    readonly isDestroyedError?: unknown;
    readonly isMinimizedError?: unknown;
    readonly sendError?: unknown;
    readonly onSend?: (message: SentMessage) => void;
  } = {},
) {
  const listeners = new Map<string, Set<() => void>>();
  const sentMessages: SentMessage[] = [];
  let destroyed = false;
  let minimized = true;
  let restored = false;
  let focused = false;

  const window = {
    isDestroyed: () => {
      if (options.isDestroyedError !== undefined) {
        throw options.isDestroyedError;
      }
      return destroyed;
    },
    isMinimized: () => {
      if (options.isMinimizedError !== undefined) {
        throw options.isMinimizedError;
      }
      return minimized;
    },
    restore: () => {
      restored = true;
      minimized = false;
    },
    focus: () => {
      focused = true;
    },
    once: (eventName: string, listener: () => void) => {
      const eventListeners = listeners.get(eventName) ?? new Set<() => void>();
      eventListeners.add(listener);
      listeners.set(eventName, eventListeners);
    },
    removeListener: (eventName: string, listener: () => void) => {
      listeners.get(eventName)?.delete(listener);
    },
    webContents: {
      send: (channel: string, ...args: readonly unknown[]) => {
        const message = { channel, args };
        sentMessages.push(message);
        options.onSend?.(message);
        if (options.sendError !== undefined) {
          throw options.sendError;
        }
      },
    },
  };

  return {
    window,
    sentMessages,
    isRestored: () => restored,
    isFocused: () => focused,
    closedListenerCount: () => listeners.get("closed")?.size ?? 0,
    close: () => {
      destroyed = true;
      const closedListeners = [...(listeners.get("closed") ?? [])];
      listeners.delete("closed");
      for (const listener of closedListeners) {
        listener();
      }
    },
  };
}

function layerElectronWindow(window: ReturnType<typeof makeTestWindow>["window"]) {
  return Layer.succeed(
    ElectronWindow.ElectronWindow,
    ElectronWindow.ElectronWindow.of({
      create: () => Effect.die("unexpected BrowserWindow creation"),
      main: Effect.succeedSome(window as Electron.BrowserWindow),
      currentMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      focusedMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      setMain: () => Effect.void,
      clearMain: () => Effect.void,
      prepareReveal: () => Effect.succeed(false),
      reveal: () => Effect.void,
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: () => Effect.void,
    }),
  );
}

function layer(window: ReturnType<typeof makeTestWindow>["window"]) {
  return DesktopSshPasswordPrompts.layer({ passwordPromptTimeoutMs: 1_000 }).pipe(
    Layer.provide(layerElectronWindow(window)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(TestClock.layer()),
  );
}

describe("DesktopSshPasswordPrompts", () => {
  it.effect("sends renderer prompts and resolves them by request id", () => {
    const testWindow = makeTestWindow();

    return Effect.gen(function* () {
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
      const fiber = yield* prompts
        .request({
          destination: "devbox",
          username: "julius",
          prompt: "Enter the SSH password.",
          attempt: 1,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(testWindow.sentMessages.length, 1);
      const sent = testWindow.sentMessages[0];
      assert.ok(sent);
      assert.equal(sent.channel, SSH_PASSWORD_PROMPT_CHANNEL);
      const request = sent.args[0] as { readonly requestId: string; readonly destination: string };
      assert.equal(request.destination, "devbox");
      assert.equal(testWindow.isRestored(), true);
      assert.equal(testWindow.isFocused(), true);

      yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
      assert.equal(yield* Fiber.join(fiber), "secret");
    }).pipe(Effect.provide(layer(testWindow.window)));
  });

  it.effect.each(["answered", "cancelled", "timed out", "interrupted"] as const)(
    "tells the window a prompt ended when it is %s",
    (outcome) => {
      const testWindow = makeTestWindow();

      return Effect.gen(function* () {
        const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
        const fiber = yield* prompts
          .request({
            destination: "devbox",
            username: "julius",
            prompt: "Enter the SSH password.",
            attempt: 1,
          })
          .pipe(Effect.exit, Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const request = testWindow.sentMessages[0]?.args[0] as { readonly requestId: string };
        assert.ok(request);
        switch (outcome) {
          case "answered":
            yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
            break;
          case "cancelled":
            yield* prompts.resolve({ requestId: request.requestId, password: null });
            break;
          case "timed out":
            yield* TestClock.adjust("1 second");
            break;
          case "interrupted":
            yield* Fiber.interrupt(fiber);
            break;
        }
        yield* Fiber.await(fiber);

        assert.deepEqual(
          testWindow.sentMessages
            .filter((message) => message.channel === SSH_PASSWORD_PROMPT_SETTLED_CHANNEL)
            .map((message) => message.args),
          [[request.requestId]],
        );
      }).pipe(Effect.provide(layer(testWindow.window)));
    },
  );
});

describe("DesktopSshHostKeyPrompts", () => {
  it.effect.each(["approve", "cancel", "timeout", "close"] as const)(
    "settles a host key request on %s",
    (outcome) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<SentMessage>();
        const testWindow = makeTestWindow({
          onSend: (message) => Deferred.doneUnsafe(sent, Effect.succeed(message)),
        });
        yield* Effect.gen(function* () {
          const prompts = yield* DesktopSshPasswordPrompts.DesktopSshHostKeyPrompts;
          const passwords = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
          const request = {
            destination: "devbox",
            username: "alice",
            port: 2222,
            host: "devbox (203.0.113.42)",
            algorithm: "ED25519",
            fingerprint: "SHA256:tdAqLZcqbLo7E2/kxSlhWKMugfZg/P5YYUOg0F/7KUM",
          };
          const fiber = yield* prompts.request(request).pipe(Effect.result, Effect.forkScoped);
          const message = yield* Deferred.await(sent);
          assert.equal(message.channel, SSH_HOST_KEY_PROMPT_CHANNEL);
          const { requestId } = message.args[0] as { requestId: string };
          assert.include(message.args[0], request);
          yield* Effect.flip(passwords.resolve({ requestId, password: "yes" }));
          if (outcome === "close") testWindow.close();
          else if (outcome === "timeout") yield* TestClock.adjust("1 second");
          else yield* prompts.resolve({ requestId, approved: outcome === "approve" });
          const result = yield* Fiber.join(fiber);
          if (result._tag === "Success") {
            assert.equal(outcome, "approve");
            assert.isTrue(result.success);
          } else {
            assert.equal(
              result.failure._tag,
              outcome === "timeout"
                ? "DesktopSshPromptTimedOutError"
                : outcome === "close"
                  ? "DesktopSshPromptWindowClosedError"
                  : "DesktopSshPromptCancelledError",
            );
            assert.notEqual(outcome, "approve");
          }
          assert.equal(testWindow.closedListenerCount(), 0);
          assert.equal(
            (yield* Effect.flip(prompts.resolve({ requestId, approved: true })))._tag,
            "DesktopSshPromptExpiredError",
          );
        }).pipe(Effect.provide(layer(testWindow.window)));
      }),
  );
});
