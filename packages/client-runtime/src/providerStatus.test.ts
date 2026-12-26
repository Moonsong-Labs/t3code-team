import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { getProviderStatusKey, getProviderSummary } from "./providerStatus.ts";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not signed in",
      detail: "Run codex login.",
    });
  });

  it("shows checking state instead of a stale error while startup check is in flight", () => {
    const checkingError: ServerProvider = {
      ...provider,
      status: "error",
      checking: true,
      message: "Claude Code is not signed in.",
    };
    expect(getProviderStatusKey(checkingError)).toBe("neutral");
    expect(getProviderSummary(checkingError)).toEqual({
      headline: "Checking provider status",
      detail: null,
    });
    expect(
      getProviderSummary({
        ...checkingError,
        availability: "unavailable",
        message: "Reading secrets…",
      }),
    ).toEqual({
      headline: "Checking provider status",
      detail: "Reading secrets…",
    });
    expect(getProviderStatusKey({ ...provider, checking: true })).toBe("ready");
  });
});
