import "~/index.css";
import type {
  DesktopSshPasswordPromptRequest,
  DesktopSshHostKeyPromptRequest,
} from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { SshPromptDialog, startSshPromptQueue } from "./SshPasswordPromptDialog";

function stubPromptBridge() {
  const listeners: Array<(request: DesktopSshPasswordPromptRequest) => void> = [];
  const settledListeners: Array<(requestId: string) => void> = [];
  const hostListeners = new Set<(request: DesktopSshHostKeyPromptRequest) => void>();
  const resolveHost = vi.fn(async () => undefined);
  const bridge = stubGlobal("desktopBridge", {
    onSshHostKeyPrompt: (listener: (request: DesktopSshHostKeyPromptRequest) => void) => {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    resolveSshHostKeyPrompt: resolveHost,
    onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshPasswordPromptSettled: (listener: (requestId: string) => void) => {
      settledListeners.push(listener);
      return () => settledListeners.splice(settledListeners.indexOf(listener), 1);
    },
    resolveSshPasswordPrompt: async () => undefined,
  });
  return {
    resolveHost,
    host: (requestId: string, expiresAt = "2999-01-01T00:00:00.000Z") => {
      for (const listener of hostListeners)
        listener({
          requestId,
          destination: "devbox",
          username: "alice",
          port: 2222,
          host: "dev.example.org (203.0.113.10)",
          algorithm: "ED25519",
          fingerprint: "SHA256:tdAqLZcqbLo7E2/kxSlhWKMugfZg/P5YYUOg0F/7KUM",
          expiresAt,
        });
    },
    prompt: (requestId: string, destination: string) => {
      for (const listener of listeners) {
        listener({
          requestId,
          destination,
          username: "julius",
          prompt: `julius@${destination}'s password:`,
          expiresAt: "2999-01-01T00:00:00.000Z",
        });
      }
    },
    settle: (requestId: string) => {
      for (const listener of settledListeners) listener(requestId);
    },
    [Symbol.dispose]: () => bridge[Symbol.dispose](),
  };
}

it("drops a prompt the desktop ended, whether it is on screen or still waiting", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using screen = await render(<SshPromptDialog />);

  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-2", "second-host");
  bridge.prompt("ssh-3", "third-host");
  await expect.element(screen.getByText("julius@first-host")).toBeVisible();

  // ssh-2 ended while it waited behind ssh-1, and ssh-1 ended on screen.
  bridge.settle("ssh-2");
  bridge.settle("ssh-1");
  await expect.element(screen.getByText("julius@third-host")).toBeVisible();

  bridge.settle("ssh-3");
  await expect.element(screen.getByText("SSH verification required")).not.toBeInTheDocument();
});

it("queues host verification, binds approval to the visible key and rejects expired requests", async () => {
  using bridge = stubPromptBridge();
  using _queue = { [Symbol.dispose]: startSshPromptQueue() };
  bridge.host("first");
  bridge.host("second");
  bridge.host("expired", "2000-01-01T00:00:00.000Z");
  await using screen = await render(<SshPromptDialog />);
  await expect.element(screen.getByText("alice@devbox:2222")).toBeVisible();
  await expect.element(screen.getByText("dev.example.org (203.0.113.10)")).toBeVisible();
  await expect
    .element(screen.getByText("SHA256:tdAqLZcqbLo7E2/kxSlhWKMugfZg/P5YYUOg0F/7KUM"))
    .toBeVisible();
  const trust = screen.getByRole("button", { name: "Trust host & continue" });
  await trust.click();
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(trust).toBeDisabled();
  await screen.getByRole("button", { name: "Dismiss" }).click();
  expect(bridge.resolveHost.mock.calls).toEqual([
    ["first", true],
    ["second", false],
  ]);
});
