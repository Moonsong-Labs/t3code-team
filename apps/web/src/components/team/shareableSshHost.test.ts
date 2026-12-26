import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemberSignInLinks,
  formatResolvedShareableSshTarget,
  isPersonalSshAlias,
  resetShareableSshHostOverrides,
  resolveEffectiveShareableSshHost,
  setShareableSshHostOverride,
} from "./shareableSshHost";

function stubLocalStorage(): { readonly store: Map<string, string> } & Disposable {
  const store = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
  return {
    store,
    [Symbol.dispose]() {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

describe("shareableSshHost", () => {
  it("detects personal SSH config aliases and formats resolved user@host[:port] targets including IPv6", () => {
    const aliasTarget: DesktopSshEnvironmentTarget = {
      alias: "team-box",
      hostname: "203.0.113.10",
      username: "t3",
      port: 2222,
    };
    const directTarget: DesktopSshEnvironmentTarget = {
      alias: "203.0.113.10",
      hostname: "203.0.113.10",
      username: "t3",
      port: 22,
    };
    const ipv6Target: DesktopSshEnvironmentTarget = {
      alias: "v6-box",
      hostname: "2001:db8::1",
      username: null,
      port: 2200,
    };

    expect(isPersonalSshAlias(aliasTarget)).toBe(true);
    expect(isPersonalSshAlias(directTarget)).toBe(false);
    expect(
      isPersonalSshAlias({ alias: " ", hostname: "203.0.113.10", username: null, port: null }),
    ).toBe(false);

    expect(formatResolvedShareableSshTarget(aliasTarget)).toBe("t3@203.0.113.10:2222");
    expect(formatResolvedShareableSshTarget(directTarget)).toBe("t3@203.0.113.10");
    expect(formatResolvedShareableSshTarget(ipv6Target)).toBe("[2001:db8::1]:2200");
  });

  it("resolves effective shareable SSH host respecting publicServerUrl, trimmed override, and target fallback", () => {
    const sshTarget: DesktopSshEnvironmentTarget = {
      alias: "team-box",
      hostname: "203.0.113.10",
      username: "t3",
      port: null,
    };
    expect(
      resolveEffectiveShareableSshHost({
        publicServerUrl: "https://team.example.com",
        override: "t3@override.example.com",
        sshTarget,
      }),
    ).toBeNull();
    expect(
      resolveEffectiveShareableSshHost({
        publicServerUrl: null,
        override: "  t3@team.example.com  ",
        sshTarget,
      }),
    ).toBe("t3@team.example.com");
    expect(
      resolveEffectiveShareableSshHost({
        publicServerUrl: null,
        override: "   ",
        sshTarget,
      }),
    ).toBe("team-box");
    expect(
      resolveEffectiveShareableSshHost({
        publicServerUrl: null,
        override: null,
        sshTarget: null,
      }),
    ).toBeNull();
  });

  it("persists and clears shareable SSH host overrides in localStorage", () => {
    using storage = stubLocalStorage();
    using _reset = { [Symbol.dispose]: () => resetShareableSshHostOverrides() };
    const envId = EnvironmentId.make("env-ssh-prod");

    setShareableSshHostOverride(envId, "  t3@team.example.com:2222 ");
    expect(JSON.parse(storage.store.get("t3.team.shareable-ssh-hosts")!)).toEqual({
      [envId]: "t3@team.example.com:2222",
    });

    setShareableSshHostOverride(envId, "   ");
    expect(storage.store.has("t3.team.shareable-ssh-hosts")).toBe(false);

    setShareableSshHostOverride(envId, "t3@203.0.113.10");
    resetShareableSshHostOverrides();
    expect(storage.store.has("t3.team.shareable-ssh-hosts")).toBe(false);
  });

  it("builds desktop and web reconnect links for SSH and HTTP servers", () => {
    expect(
      buildMemberSignInLinks({
        sshHost: "t3@203.0.113.10:2222",
        httpUrl: null,
        baseUrl: "http://127.0.0.1:41234",
        token: "t3team_reconnect_bob999",
      }),
    ).toEqual({
      desktopValue:
        "t3code-team://team/join?ssh=t3%40203.0.113.10%3A2222&reconnect=t3team_reconnect_bob999",
      webValue: "http://127.0.0.1:41234/team/join#reconnect=t3team_reconnect_bob999",
    });

    expect(
      buildMemberSignInLinks({
        sshHost: null,
        httpUrl: "https://team.example.com",
        baseUrl: null,
        token: "t3team_reconnect_bob999",
      }),
    ).toEqual({
      desktopValue:
        "t3code-team://team/join?server=https%3A%2F%2Fteam.example.com&reconnect=t3team_reconnect_bob999",
      webValue: "https://team.example.com/team/join#reconnect=t3team_reconnect_bob999",
    });
  });
});
