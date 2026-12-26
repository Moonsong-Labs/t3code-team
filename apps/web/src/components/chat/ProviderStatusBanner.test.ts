import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  dismissProviderStatusBannerForSession,
  getProviderStatusBannerKey,
  getProviderStatusDismissalKey,
  isProviderStatusBannerDismissedForSession,
  shouldShowProviderStatusBanner,
  welcomeSetupFor,
} from "./ProviderStatusBanner";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex-work"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-22T00:00:00Z",
  models: [],
  skills: [],
  slashCommands: [],
  compatibilityAdvisory: {
    status: "unsupported",
    message: "Unsupported version. Use 2.0.0.",
    recommendedVersion: "2.0.0",
    recommendedRange: null,
  },
};

function shownAfterDismissing(dismissed: ServerProvider, shown: ServerProvider): boolean {
  return shouldShowProviderStatusBanner(
    shown,
    getProviderStatusBannerKey(shown) === getProviderStatusBannerKey(dismissed),
  );
}

describe("compatibility banners", () => {
  it("shows and dismisses a warning on a healthy provider, then clears it after policy relaxation", () => {
    expect(shouldShowProviderStatusBanner(provider, false)).toBe(true);
    expect(shownAfterDismissing(provider, provider)).toBe(false);
    expect(shownAfterDismissing(provider, { ...provider, version: "1.0.1" })).toBe(true);
    const relaxed: ServerProvider = {
      ...provider,
      compatibilityAdvisory: {
        ...provider.compatibilityAdvisory!,
        status: "supported",
        message: null,
      },
    };
    expect(getProviderStatusBannerKey(relaxed)).toBeNull();
    expect(getProviderStatusBannerKey({ ...provider, status: "disabled" })).toBeNull();
    expect(
      getProviderStatusBannerKey({
        ...provider,
        compatibilityAdvisory: { ...provider.compatibilityAdvisory!, status: "graceful" },
      }),
    ).toBeNull();
  });
});

describe("banner dismissal", () => {
  const { compatibilityAdvisory: _advisory, ...healthy } = provider;
  const failing: ServerProvider = {
    ...healthy,
    instanceId: ProviderInstanceId.make("codex-dismissal"),
    status: "error",
    message: "Could not start Codex CLI.",
  };

  it("keeps a dismissed status hidden in other views until the status changes", () => {
    const key = getProviderStatusDismissalKey("environment-a", failing);
    expect(isProviderStatusBannerDismissedForSession(key)).toBe(false);

    dismissProviderStatusBannerForSession(key);

    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", failing),
      ),
    ).toBe(true);
    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", { ...failing, message: "Codex exited." }),
      ),
    ).toBe(false);
  });
});

describe("startup checking suppression", () => {
  const { compatibilityAdvisory: _advisory, ...healthy } = provider;
  const claudeError: ServerProvider = {
    ...healthy,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    status: "error",
    auth: { status: "unauthenticated" },
    message: "Claude Code is not signed in.",
  };

  it("hides stale errors while checking and shows genuine errors once the check finishes", () => {
    expect(getProviderStatusBannerKey({ ...claudeError, checking: true })).toBeNull();
    expect(shouldShowProviderStatusBanner({ ...claudeError, checking: true }, false)).toBe(false);
    expect(getProviderStatusBannerKey(claudeError)).not.toBeNull();
    expect(shouldShowProviderStatusBanner(claudeError, false)).toBe(true);
  });

  it("hides unchecked non-ACP placeholders but keeps unprepared ACP agents actionable", () => {
    const uncheckedClaude: ServerProvider = {
      ...claudeError,
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude provider status has not been checked in this session yet.",
    };
    const unpreparedAcp: ServerProvider = {
      ...uncheckedClaude,
      instanceId: ProviderInstanceId.make("acp-agent"),
      driver: ProviderDriverKind.make("acpRegistry"),
    };
    expect(getProviderStatusBannerKey(uncheckedClaude)).toBeNull();
    expect(getProviderStatusBannerKey(unpreparedAcp)).not.toBeNull();
    expect(getProviderStatusBannerKey({ ...unpreparedAcp, checking: true })).toBeNull();
  });
});

describe("welcomeSetupFor", () => {
  it("sends a CLI that was never installed, or a signed-out one, to Welcome when the server can set it up", () => {
    const canSetUp = { canInstall: true, canAuthenticate: true };
    const missing = { installed: false, status: "error", auth: { status: "unknown" } } as const;
    const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
    expect(welcomeSetupFor({ ...provider, ...missing, setup: canSetUp })).toBe("install");
    expect(welcomeSetupFor({ ...provider, ...signedOut, setup: canSetUp })).toBe("signIn");
    // An older server keeps the usual banner with its PATH advice.
    expect(welcomeSetupFor({ ...provider, ...missing })).toBe(null);
    expect(welcomeSetupFor({ ...provider, ...signedOut })).toBe(null);
    expect(welcomeSetupFor({ ...provider, setup: canSetUp })).toBe(null);
  });

  it("does not offer setup before the provider's first check has finished", () => {
    const notCheckedYet = {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude provider status has not been checked in this session yet.",
      setup: { canInstall: true, canAuthenticate: true },
    } as const;
    expect(welcomeSetupFor({ ...provider, ...notCheckedYet })).toBe(null);
  });
});
