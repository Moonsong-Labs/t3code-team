import {
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  handoffChangesModel,
  handoffEndpointFallbackDisplayName,
  handoffEndpointFallbackDriverKind,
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

  it("is none for a fresh session until its run starts", () => {
    const selection = { instanceId: to, model: "first" };
    // Armed by /clear, before the send.
    expect(resolvePendingHandoff(projection, selection, [], true)).toBeNull();
    const fresh = {
      ...run("fresh", 2, to, "first"),
      status: "starting",
      contextHandoffId: null,
      startedAt: null,
      freshContext: true,
    };
    const sent = {
      ...projection,
      runs: [...projection.runs, fresh],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(sent, selection, [])).toBeNull();
    // Cancelled before it started, it sent nothing, so the old conversation is still handed off.
    const cancelled = {
      ...projection,
      runs: [...projection.runs, { ...fresh, status: "cancelled" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(cancelled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // A scheduled task's fresh run leaves the thread's conversation to hand off.
    const scheduled = {
      runs: sent.runs,
      visibleTurnItems: [
        ...projection.visibleTurnItems,
        { item: { type: "user_message", runId: fresh.id, scheduledTaskId: "task" } },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(scheduled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // Once it starts, a switch away from it hands its conversation off as usual.
    const started = {
      ...projection,
      runs: [...projection.runs, { ...fresh, startedAt: "2026-10-11T00:01:00Z" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(started, { instanceId: from, model: "source" }, [])?.from).toEqual(
      [{ instanceId: to, model: "first" }],
    );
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

  it("names a driver and display label for endpoints missing from the provider list", () => {
    const teamClaude = ProviderInstanceId.make("team:team_123:claudeAgent");
    const teamRetiredAntigravity = ProviderInstanceId.make("team:team_123:antigravity");
    const teamAntigravitySeat = ProviderInstanceId.make("team:team_123:seat-antigravity");
    const teamMemberCodex = ProviderInstanceId.make("team:team_123:member-codex");
    const teamCustom = ProviderInstanceId.make("team:team_123:company-api");
    const teamProtoKey = ProviderInstanceId.make("team:team_123:constructor");

    expect(handoffEndpointFallbackDriverKind(from)).toBe("codex_personal");
    expect(handoffEndpointFallbackDriverKind(teamClaude)).toBe("claudeAgent");
    expect(handoffEndpointFallbackDriverKind(teamRetiredAntigravity)).toBe("antigravity");
    expect(handoffEndpointFallbackDriverKind(teamAntigravitySeat)).toBe("antigravity");
    expect(handoffEndpointFallbackDriverKind(teamMemberCodex)).toBe("codex");
    expect(handoffEndpointFallbackDriverKind(teamCustom)).toBe("company-api");
    expect(handoffEndpointFallbackDriverKind("bad:legacy:id" as ProviderInstanceId)).toBe(
      "unknown",
    );

    expect(
      handoffEndpointFallbackDisplayName(
        teamRetiredAntigravity,
        handoffEndpointFallbackDriverKind(teamRetiredAntigravity),
      ),
    ).toBe("Antigravity");
    expect(
      handoffEndpointFallbackDisplayName(
        teamAntigravitySeat,
        handoffEndpointFallbackDriverKind(teamAntigravitySeat),
      ),
    ).toBe("Antigravity");
    expect(
      handoffEndpointFallbackDisplayName(
        teamMemberCodex,
        handoffEndpointFallbackDriverKind(teamMemberCodex),
      ),
    ).toBe("Codex");
    expect(
      handoffEndpointFallbackDisplayName(teamCustom, handoffEndpointFallbackDriverKind(teamCustom)),
    ).toBe("Company Api");
    expect(
      handoffEndpointFallbackDisplayName(
        teamProtoKey,
        handoffEndpointFallbackDriverKind(teamProtoKey),
      ),
    ).toBe("Constructor");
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

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveModelSwitchChange(
        {
          from: selection("retired", { variant: "t3:default" }),
          to: selection("retired", { variant: "high" }),
        },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Default", to: "high" } });
  });
});
