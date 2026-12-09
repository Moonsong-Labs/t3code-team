import {
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  handoffChangesModel,
  resolveModelSwitchChange,
  resolvePendingHandoff,
  resolveVisibleHandoffEndpoints,
  type HandoffTimelineRun,
} from "./handoff.ts";

const from = ProviderInstanceId.make("codex_personal");
const to = ProviderInstanceId.make("claudeAgent");
const run = (
  id: string,
  ordinal: number,
  instanceId: ProviderInstanceId,
  model: string,
): HandoffTimelineRun => ({
  id: RunId.make(id),
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model },
});

const projection = {
  runs: [
    {
      ...run("source", 1, from, "source"),
      status: "completed",
      contextHandoffId: null,
      startedAt: "2026-10-11T00:00:00Z",
    },
  ],
  visibleTurnItems: [{ item: { type: "user_message" } }],
} as unknown as OrchestrationV2ThreadProjection;

describe("pending context handoff", () => {
  it("appears on selection, updates the destination, and disappears on returning", () => {
    expect(resolvePendingHandoff(projection, { instanceId: to, model: "first" }, [])).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "first" },
    });
    expect(
      resolvePendingHandoff(projection, { instanceId: to, model: "second" }, [])?.to.model,
    ).toBe("second");
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "source" }, [])).toBeNull();
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "other" }, [])).toBeNull();
  });
});

describe("visible context handoff", () => {
  const antigravity = ProviderInstanceId.make("antigravity");
  const teamAntigravity = ProviderInstanceId.make("team:team-1:antigravity");

  it("hides same-model handoffs and shows handoffs when the model changes", () => {
    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("fork-run"),
          fromProviderInstanceIds: [antigravity],
          fromModelSelections: [{ instanceId: antigravity, model: "gemini-4-neon" }],
          toProviderInstanceId: antigravity,
          toModel: "gemini-4-neon",
        },
        [],
      ),
    ).toBeNull();

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("team-handoff-run"),
          fromProviderInstanceIds: [antigravity],
          fromModelSelections: [{ instanceId: antigravity, model: "gemini-4-neon" }],
          toProviderInstanceId: teamAntigravity,
          toModel: "gemini-4-neon",
        },
        [],
      ),
    ).toBeNull();

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("import-run"),
          fromProviderInstanceIds: [],
          fromModelSelections: [],
          toProviderInstanceId: antigravity,
          toModel: "gemini-4-neon",
        },
        [],
      ),
    ).toBeNull();

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("model-change-run"),
          fromProviderInstanceIds: [antigravity],
          fromModelSelections: [{ instanceId: antigravity, model: "gemini-4-neon" }],
          toProviderInstanceId: antigravity,
          toModel: "gemini-4-flash",
        },
        [],
      ),
    ).toEqual({
      from: [{ instanceId: antigravity, model: "gemini-4-neon" }],
      to: { instanceId: antigravity, model: "gemini-4-flash" },
    });

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("multi-source-run"),
          fromProviderInstanceIds: [from, to],
          fromModelSelections: [
            { instanceId: from, model: "gpt-5" },
            { instanceId: to, model: "claude-sonnet-4-6" },
          ],
          toProviderInstanceId: from,
          toModel: "gpt-5",
        },
        [],
      ),
    ).not.toBeNull();

    expect(
      handoffChangesModel({
        from: [{ instanceId: antigravity, model: "gemini-4-neon" }],
        to: { instanceId: teamAntigravity, model: "gemini-4-neon" },
      }),
    ).toBe(false);
    expect(
      handoffChangesModel({
        from: [{ instanceId: from, model: "gpt-5" }],
        to: { instanceId: to, model: "claude-sonnet-4-6" },
      }),
    ).toBe(true);
  });

  it("falls back to runs and provider instance ids for legacy handoff items without models", () => {
    const runs = [
      run("run-1", 1, antigravity, "gemini-4-neon"),
      run("run-2", 2, antigravity, "gemini-4-neon"),
    ];
    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("run-2"),
          fromProviderInstanceIds: [antigravity],
          toProviderInstanceId: antigravity,
        },
        runs,
      ),
    ).toBeNull();

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("run-2"),
          fromProviderInstanceIds: [antigravity],
          toProviderInstanceId: antigravity,
          toModel: "   ",
        },
        [
          run("run-1", 1, antigravity, "gemini-4-neon"),
          run("run-2", 2, antigravity, "gemini-4-flash"),
        ],
      ),
    ).toEqual({
      from: [{ instanceId: antigravity, model: "gemini-4-neon" }],
      to: { instanceId: antigravity, model: "gemini-4-flash" },
    });

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("run-2"),
          fromProviderInstanceIds: [from],
          toProviderInstanceId: to,
        },
        [],
      ),
    ).toEqual({
      from: [{ instanceId: from, model: undefined }],
      to: { instanceId: to, model: undefined },
    });

    expect(
      resolveVisibleHandoffEndpoints(
        {
          runId: RunId.make("run-2"),
          fromProviderInstanceIds: [antigravity],
          toProviderInstanceId: antigravity,
        },
        [],
      ),
    ).toBeNull();
  });
});

describe("model switch change", () => {
  const selection = (model: string, options?: Record<string, string>) => ({
    instanceId: from,
    model,
    ...(options === undefined
      ? {}
      : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
  });
  const providers = [
    {
      instanceId: from,
      models: ["gpt", "mini"].map((slug) => ({
        slug,
        capabilities: {
          optionDescriptors: [
            { id: "serviceTier", type: "select", options: [{ id: "fast", label: "Fast" }] },
            {
              id: "thought_level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ServerProvider[];

  it("shows only what changed, reading an unset effort as the default", () => {
    expect(
      resolveModelSwitchChange(
        { from: selection("gpt"), to: selection("gpt", { thought_level: "high" }) },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Medium", to: "High" } });
    expect(
      resolveModelSwitchChange({ from: selection("gpt"), to: selection("mini") }, providers),
    ).toEqual({ modelChanged: true, effort: null });
  });
});
