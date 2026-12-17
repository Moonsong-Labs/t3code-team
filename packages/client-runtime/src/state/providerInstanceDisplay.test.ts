import {
  makeTeamAntigravitySeatInstanceId,
  makeTeamMemberCodexInstanceId,
  makeTeamProviderInstanceId,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { shouldShowInstanceBadge } from "./providerInstanceDisplay.ts";
import type { ThreadListProvider } from "./threadListEnvironments.ts";
import { resolveThreadProviderInstance } from "./threadProviderInstance.ts";

const TEAM_A = TeamId.make("team-alpha");
const TEAM_B = TeamId.make("team-beta");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");

function badgeEntry(input: {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: string;
  readonly displayName?: string;
  readonly accentColor?: string;
  readonly enabled?: boolean;
}) {
  return {
    driverKind: input.driverKind,
    instanceId: input.instanceId,
    displayName: input.displayName,
    accentColor: input.accentColor,
    enabled: input.enabled ?? true,
  };
}

function threadShell(
  instanceId: ProviderInstanceId,
): Pick<EnvironmentThreadShell, "runtime" | "modelSelection"> {
  return {
    modelSelection: { instanceId, model: "default" },
    runtime: null,
  };
}

describe("shouldShowInstanceBadge", () => {
  it("hides badges on built-in team seats alongside a personal provider of the same driver", () => {
    const personalAntigravity = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: "antigravity",
      displayName: "Antigravity",
    });
    const teamAntigravitySeat = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamAntigravitySeatInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Antigravity (Shared Seat)",
    });
    const personalCodex = badgeEntry({
      driverKind: CODEX,
      instanceId: "codex",
      displayName: "Codex",
    });
    const teamCodexSeat = badgeEntry({
      driverKind: CODEX,
      instanceId: makeTeamMemberCodexInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Codex (Shared Seat)",
    });
    const entries = [personalAntigravity, teamAntigravitySeat, personalCodex, teamCodexSeat];

    expect(shouldShowInstanceBadge(teamAntigravitySeat, entries)).toBe(false);
    expect(shouldShowInstanceBadge(personalAntigravity, entries)).toBe(false);
    expect(shouldShowInstanceBadge(teamCodexSeat, entries)).toBe(false);
    expect(shouldShowInstanceBadge(personalCodex, entries)).toBe(false);
  });

  it("still shows a badge on built-in team seats when an explicit custom accent color is set", () => {
    const antigravitySeat = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamAntigravitySeatInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Antigravity (Shared Seat)",
      accentColor: "#3b82f6",
    });
    const codexSeat = badgeEntry({
      driverKind: CODEX,
      instanceId: makeTeamMemberCodexInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Codex (Personal ChatGPT)",
      accentColor: "#10b981",
    });

    expect(shouldShowInstanceBadge(antigravitySeat, [antigravitySeat])).toBe(true);
    expect(shouldShowInstanceBadge(codexSeat, [codexSeat])).toBe(true);
  });

  it("keeps a built-in team seat unbadged while disambiguating an extra named team proxy for the same driver", () => {
    const teamSeat = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamAntigravitySeatInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Antigravity (Shared Seat)",
    });
    const teamApiProxy = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("gemini-api")),
      displayName: "Gemini API",
    });
    const entries = [teamSeat, teamApiProxy];

    expect(shouldShowInstanceBadge(teamSeat, entries)).toBe(false);
    expect(shouldShowInstanceBadge(teamApiProxy, entries)).toBe(true);
  });

  it("scopes multi-instance counting by team and personal workspace", () => {
    const personalClaude = badgeEntry({
      driverKind: CLAUDE,
      instanceId: "claudeAgent",
      displayName: "Claude",
    });
    const teamAClaude = badgeEntry({
      driverKind: CLAUDE,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-prod")),
      displayName: "Moonsong Labs · Claude",
    });
    const teamBClaude = badgeEntry({
      driverKind: CLAUDE,
      instanceId: makeTeamProviderInstanceId(TEAM_B, ProviderInstanceId.make("claude-prod")),
      displayName: "Other Team · Claude",
    });
    const singlePerScope = [personalClaude, teamAClaude, teamBClaude];

    expect(shouldShowInstanceBadge(personalClaude, singlePerScope)).toBe(false);
    expect(shouldShowInstanceBadge(teamAClaude, singlePerScope)).toBe(false);
    expect(shouldShowInstanceBadge(teamBClaude, singlePerScope)).toBe(false);

    const personalClaudeWork = badgeEntry({
      driverKind: CLAUDE,
      instanceId: "claude-work",
      displayName: "Claude Work",
    });
    const teamAClaudeStaging = badgeEntry({
      driverKind: CLAUDE,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-staging")),
      displayName: "Claude Staging",
    });
    const multiInSameScope = [...singlePerScope, personalClaudeWork, teamAClaudeStaging];

    expect(shouldShowInstanceBadge(personalClaude, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(personalClaudeWork, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamAClaude, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamAClaudeStaging, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamBClaude, multiInSameScope)).toBe(false);
  });

  it("keeps unlabelled default team providers unbadged even with a sibling in the same team", () => {
    const teamDefault = badgeEntry({
      driverKind: CODEX,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("codex")),
      displayName: "Codex",
    });
    const teamNamed = badgeEntry({
      driverKind: CODEX,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("codex-api")),
      displayName: "Codex API",
    });
    const entries = [teamDefault, teamNamed];

    expect(shouldShowInstanceBadge(teamDefault, entries)).toBe(false);
    expect(shouldShowInstanceBadge(teamNamed, entries)).toBe(true);
  });

  it("respects disabled historical providers within the same scope only", () => {
    const enabledTeamProxy = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("gemini-api")),
      displayName: "Gemini API",
      enabled: true,
    });
    const disabledTeamSeat = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: makeTeamAntigravitySeatInstanceId(TEAM_A),
      displayName: "Moonsong Labs · Antigravity (Shared Seat)",
      enabled: false,
    });
    const disabledPersonal = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: "antigravity",
      displayName: "Antigravity",
      enabled: false,
    });
    const disabledPersonalSecond = badgeEntry({
      driverKind: ANTIGRAVITY,
      instanceId: "antigravity-work",
      displayName: "Work Antigravity",
      enabled: false,
    });

    expect(shouldShowInstanceBadge(enabledTeamProxy, [enabledTeamProxy, disabledTeamSeat])).toBe(
      false,
    );
    expect(shouldShowInstanceBadge(disabledTeamSeat, [enabledTeamProxy, disabledTeamSeat])).toBe(
      false,
    );
    expect(shouldShowInstanceBadge(disabledPersonal, [disabledPersonal, enabledTeamProxy])).toBe(
      false,
    );
    expect(
      shouldShowInstanceBadge(disabledPersonal, [disabledPersonal, disabledPersonalSecond]),
    ).toBe(true);
  });
});

describe("resolveThreadProviderInstance", () => {
  it("preserves candidate instanceIds so personal and team-seat threads stay unbadged", () => {
    const personalId = ProviderInstanceId.make("antigravity");
    const seatId = makeTeamAntigravitySeatInstanceId(TEAM_A);
    const providers: ReadonlyArray<ThreadListProvider> = [
      {
        instanceId: personalId,
        driver: ANTIGRAVITY,
        enabled: true,
        displayName: "Antigravity",
      },
      {
        instanceId: seatId,
        driver: ANTIGRAVITY,
        enabled: true,
        displayName: "Moonsong Labs · Antigravity (Shared Seat)",
      },
    ];

    expect(resolveThreadProviderInstance(providers, threadShell(personalId))?.showBadge).toBe(
      false,
    );
    expect(resolveThreadProviderInstance(providers, threadShell(seatId))?.showBadge).toBe(false);
  });

  it("still badges threads when two named accounts share the same team scope", () => {
    const prodId = makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-prod"));
    const stagingId = makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-staging"));
    const providers: ReadonlyArray<ThreadListProvider> = [
      {
        instanceId: prodId,
        driver: CLAUDE,
        enabled: true,
        displayName: "Claude Prod",
      },
      {
        instanceId: stagingId,
        driver: CLAUDE,
        enabled: true,
        displayName: "Claude Staging",
      },
    ];

    expect(resolveThreadProviderInstance(providers, threadShell(prodId))?.showBadge).toBe(true);
    expect(resolveThreadProviderInstance(providers, threadShell(stagingId))?.showBadge).toBe(true);
  });
});
