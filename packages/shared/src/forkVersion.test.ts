import { describe, expect, it } from "vite-plus/test";

import {
  formatForkCliVersion,
  formatForkReleaseUpstreamLine,
  parseForkReleaseDatabaseMigration,
} from "./forkVersion.ts";

describe("forkVersion", () => {
  it("formats CLI versions without breaking non-interactive callers", () => {
    expect(formatForkCliVersion("0.1.0", { interactive: false, upstreamVersion: "0.1.14" })).toBe(
      "0.1.0",
    );
    expect(formatForkCliVersion("0.1.0", { upstreamVersion: "0.1.14" })).toBe("0.1.0");
    expect(formatForkCliVersion("0.1.0", { interactive: true, upstreamVersion: "0.1.14" })).toBe(
      "0.1.0 (upstream v0.1.14)",
    );
  });

  it("round-trips database migration markers in release notes and ignores absent markers", () => {
    const withMigration = formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d", 130);
    expect(parseForkReleaseDatabaseMigration(withMigration)).toBe(130);
    expect(parseForkReleaseDatabaseMigration("No marker here")).toBeUndefined();
    expect(parseForkReleaseDatabaseMigration(null)).toBeUndefined();
  });
});
