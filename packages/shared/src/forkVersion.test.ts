import { describe, expect, it } from "vite-plus/test";

import {
  UPSTREAM_T3CODE_COMMIT,
  UPSTREAM_T3CODE_VERSION,
  formatForkCliVersion,
  formatForkReleaseName,
  formatForkReleaseUpstreamLine,
  formatForkVersionLabel,
  parseForkReleaseDatabaseMigration,
} from "./forkVersion.ts";

describe("forkVersion", () => {
  it("tracks a valid upstream semver and commit hash", () => {
    expect(UPSTREAM_T3CODE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(UPSTREAM_T3CODE_COMMIT).toMatch(/^[0-9a-f]{7,40}$/);
  });

  it("formats display and CLI versions without breaking non-interactive callers", () => {
    expect(formatForkVersionLabel("0.1.0", "0.1.14")).toBe("0.1.0 (upstream v0.1.14)");
    expect(formatForkCliVersion("0.1.0", { interactive: false, upstreamVersion: "0.1.14" })).toBe(
      "0.1.0",
    );
    expect(formatForkCliVersion("0.1.0", { upstreamVersion: "0.1.14" })).toBe("0.1.0");
    expect(formatForkCliVersion("0.1.0", { interactive: true, upstreamVersion: "0.1.14" })).toBe(
      "0.1.0 (upstream v0.1.14)",
    );
  });

  it("formats release names and upstream base line across channels", () => {
    expect(
      formatForkReleaseName({
        channel: "stable",
        version: "0.1.0",
        upstreamVersion: "0.1.14",
      }),
    ).toBe("T3 Code Team v0.1.0 (upstream v0.1.14)");

    expect(
      formatForkReleaseName({
        channel: "nightly",
        version: "0.1.1-nightly.20261207.42",
        shortSha: "abcdef123456",
        upstreamVersion: "0.1.14",
      }),
    ).toBe("T3 Code Team Nightly 0.1.1-nightly.20261207.42 (upstream v0.1.14, abcdef123456)");

    expect(
      formatForkReleaseName({
        channel: "preview",
        version: "0.1.1-preview.20261207.42",
        shortSha: "abcdef123456",
        upstreamVersion: "0.1.14",
      }),
    ).toBe(
      "T3 Code Team Preview (maintainer test build, do not install) 0.1.1-preview.20261207.42 (upstream v0.1.14, abcdef123456)",
    );

    expect(formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d")).toBe(
      "#### Based on upstream T3 Code v0.1.14 (`c0eed7328d`).",
    );
    const withMigration = formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d", 130);
    expect(withMigration).toBe(
      "#### Based on upstream T3 Code v0.1.14 (`c0eed7328d`). <!-- t3code:databaseMigration=130 -->",
    );
    expect(parseForkReleaseDatabaseMigration(withMigration)).toBe(130);
    expect(parseForkReleaseDatabaseMigration("No marker here")).toBeUndefined();
    expect(parseForkReleaseDatabaseMigration(null)).toBeUndefined();
  });
});
