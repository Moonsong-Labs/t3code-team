import { describe, expect, it } from "vite-plus/test";

import { shouldDeferElectronClerkMount } from "./shouldDeferElectronClerkMount";

describe("shouldDeferElectronClerkMount", () => {
  it("defers Clerk mount on fresh desktop boot with no persisted Clerk tokens", () => {
    expect(
      shouldDeferElectronClerkMount({
        isElectron: true,
        hasPersistedClerkTokens: () => false,
      }),
    ).toBe(true);
  });

  it("mounts Clerk immediately on desktop when persisted Clerk tokens exist", () => {
    expect(
      shouldDeferElectronClerkMount({
        isElectron: true,
        hasPersistedClerkTokens: () => true,
      }),
    ).toBe(false);
  });

  it("does not defer Clerk mount on web browsers", () => {
    expect(
      shouldDeferElectronClerkMount({
        isElectron: false,
        hasPersistedClerkTokens: () => false,
      }),
    ).toBe(false);
  });
});
