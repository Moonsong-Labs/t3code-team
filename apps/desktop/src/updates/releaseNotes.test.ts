import { formatForkReleaseUpstreamLine } from "@t3tools/shared/forkVersion";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("preserves version and threshold comparisons mixed with HTML", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Warn on Node < 24\n- Allow files > 1 MB\n- <b>Fix</b> flags",
      "1.2.3",
      "latest",
    );
    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.3",
        items: ["Fix flags", "Allow files > 1 MB", "Warn on Node < 24"],
        totalItems: 3,
      },
    ]);
  });

  it("shows the newest changes and counts all real changes", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/Moonsong-Labs/t3code-team/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.0.36-nightly.20260828.1213",
          releasedAt: "2026-08-28",
          items: [
            "fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
            "fix(web): keep long task drawers usable on small screens by @human in #8313",
            "fix: eighth change",
            "fix: seventh change",
            "fix: sixth change",
            "fix: fifth change",
            "fix: fourth change",
            "fix: third change",
          ],
          totalItems: 10,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Newer fix", "Older fix"], totalItems: 2 }],
      omittedReleaseCount: 0,
    });
  });

  it("reads a generated summary as a note and skips the folded full list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/Moonsong-Labs/t3code-team/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });

  it("keeps generated highlights when prefixed with the fork upstream heading", () => {
    const markdown = [
      formatForkReleaseUpstreamLine("0.1.14", "c0eed7328d", 130),
      "",
      "**v0.1.0** · 4 changes from 2 contributors",
      "- Fix team sync (#1)",
      "- Add upstream version indicator (#5)",
      "<details>",
      "<summary>Full changelog</summary>",
      "* raw entry",
      "</details>",
    ].join("\n");

    const fromMarkdown = normalizeDesktopUpdateReleaseNotes(
      markdown,
      "0.1.0",
      "latest",
      "2026-12-07T12:00:00.000Z",
    );
    expect(fromMarkdown.releaseNotes).toEqual([
      {
        version: "0.1.0",
        releasedAt: "2026-12-07T12:00:00.000Z",
        stats: "4 changes from 2 contributors",
        items: ["Fix team sync", "Add upstream version indicator"],
        totalItems: 2,
      },
    ]);

    const fromHtml = normalizeDesktopUpdateReleaseNotes(
      "<h4>Based on upstream T3 Code v0.1.14 (<code>c0eed7328d</code>).</h4>" +
        "<p><strong>v0.1.0</strong> · 4 changes from 2 contributors</p>" +
        "<ul><li>Fix team sync (#1)</li><li>Add upstream version indicator (#5)</li></ul>" +
        "<details><summary>Full changelog</summary><ul><li>raw entry</li></ul></details>",
      "0.1.0",
      "latest",
      "2026-12-07T12:00:00.000Z",
    );
    expect(fromHtml.releaseNotes).toEqual(fromMarkdown.releaseNotes);
  });

  it("does not confuse an upstream base version annotation with the offered fork version", () => {
    expect(
      releaseNotesOfOfferedVersion({
        version: "0.1.14",
        releaseName: "T3 Code Team v0.1.0 (upstream v0.1.14)",
        releaseNotes: "Old 0.1.0 notes",
      }),
    ).toBeUndefined();
    expect(
      releaseNotesOfOfferedVersion({
        version: "0.1.0",
        releaseName: "T3 Code Team v0.1.0 (upstream v0.1.14)",
        releaseNotes: "Current 0.1.0 notes",
      }),
    ).toBe("Current 0.1.0 notes");
  });
});
