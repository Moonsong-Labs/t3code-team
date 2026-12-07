import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});
describe("Codex team turn instructions", () => {
  it("chunks multi-byte UTF-8 team turn instructions within Codex's 4,000-byte per-entry cap", () => {
    const longEmojiRule = `${"🚀 Keep every secret on the server. ".repeat(220)}\n${"🔒 Always verify isolation.\n".repeat(160)}`;
    const context = buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: false },
      longEmojiRule,
    );
    const teamKeys = Object.keys(context)
      .filter((key) => key.startsWith("t3_team_turn_instructions_"))
      .toSorted();

    NodeAssert.ok(teamKeys.length >= 2, `Expected >= 2 chunks, got ${teamKeys.length}`);
    let reconstructed = "";
    for (const key of teamKeys) {
      const value = context[key]!.value;
      const bytes = Buffer.byteLength(value, "utf8");
      NodeAssert.ok(
        bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key}: ${bytes} bytes exceeds cap ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}`,
      );
      reconstructed += value;
    }
    NodeAssert.ok(reconstructed.includes("🚀 Keep every secret on the server."));
    NodeAssert.ok(reconstructed.includes("🔒 Always verify isolation."));
  });
});
