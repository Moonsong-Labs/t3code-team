import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  makeTeamAntigravitySeatInstanceId,
  makeTeamMemberCodexInstanceId,
  makeTeamProviderInstanceId,
  TeamId,
} from "@t3tools/contracts/team";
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
const ACP_REGISTRY = ProviderDriverKind.make("acpRegistry");

function badgeEntry(
  driverKind: ProviderDriverKind,
  instanceId: string,
  options?: {
    readonly displayName?: string;
    readonly accentColor?: string;
    readonly acpRegistryAgentId?: string;
    readonly enabled?: boolean;
  },
) {
  return {
    driverKind,
    instanceId,
    displayName: options?.displayName,
    accentColor: options?.accentColor,
    acpRegistryAgentId: options?.acpRegistryAgentId,
    enabled: options?.enabled ?? true,
  };
}

function threadShell(
  instanceId: ProviderInstanceId,
): Pick<EnvironmentThreadShell, "runtime" | "modelSelection"> {
  return { modelSelection: { instanceId, model: "default" }, runtime: null };
}

describe("shouldShowInstanceBadge", () => {
  it.each([
    [
      "antigravity seat",
      ANTIGRAVITY,
      "antigravity",
      makeTeamAntigravitySeatInstanceId(TEAM_A),
      "Moonsong Labs · Antigravity (Shared Seat)",
    ],
    [
      "codex seat",
      CODEX,
      "codex",
      makeTeamMemberCodexInstanceId(TEAM_A),
      "Moonsong Labs · Codex (Shared Seat)",
    ],
  ] as const)(
    "hides badges for %s and personal peer, unless a custom accent color is set",
    (_label, driverKind, personalId, seatId, seatName) => {
      const personal = badgeEntry(driverKind, personalId);
      const seat = badgeEntry(driverKind, seatId, { displayName: seatName });
      const accentedSeat = badgeEntry(driverKind, seatId, {
        displayName: seatName,
        accentColor: "#3b82f6",
      });

      expect(shouldShowInstanceBadge(seat, [personal, seat])).toBe(false);
      expect(shouldShowInstanceBadge(personal, [personal, seat])).toBe(false);
      expect(shouldShowInstanceBadge(accentedSeat, [accentedSeat])).toBe(true);
    },
  );

  it("keeps built-in seats and unlabelled team defaults unbadged while disambiguating named team peers", () => {
    const teamSeat = badgeEntry(CODEX, makeTeamMemberCodexInstanceId(TEAM_A), {
      displayName: "Moonsong Labs · Codex (Personal ChatGPT)",
    });
    const teamDefaultFallback = badgeEntry(
      CODEX,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("codex")),
      { displayName: "Moonsong Labs · codex" },
    );
    const teamDefaultPlain = badgeEntry(
      CODEX,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("codex")),
      { displayName: "Codex" },
    );
    const teamNamedProxy = badgeEntry(
      CODEX,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("codex-api")),
      { displayName: "Codex API" },
    );

    expect(shouldShowInstanceBadge(teamSeat, [teamSeat, teamNamedProxy])).toBe(false);
    expect(shouldShowInstanceBadge(teamNamedProxy, [teamSeat, teamNamedProxy])).toBe(true);
    expect(shouldShowInstanceBadge(teamDefaultFallback, [teamSeat, teamDefaultFallback])).toBe(
      false,
    );
    expect(shouldShowInstanceBadge(teamDefaultPlain, [teamDefaultPlain, teamNamedProxy])).toBe(
      false,
    );
  });

  it("scopes multi-instance counting by team and personal workspace", () => {
    const personal = badgeEntry(CLAUDE, "claudeAgent", { displayName: "Claude" });
    const teamAProd = badgeEntry(
      CLAUDE,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-prod")),
      { displayName: "Moonsong Labs · Claude Prod" },
    );
    const teamBProd = badgeEntry(
      CLAUDE,
      makeTeamProviderInstanceId(TEAM_B, ProviderInstanceId.make("claude-prod")),
      { displayName: "Other Team · Claude Prod" },
    );
    const singlePerScope = [personal, teamAProd, teamBProd];

    expect(shouldShowInstanceBadge(personal, singlePerScope)).toBe(false);
    expect(shouldShowInstanceBadge(teamAProd, singlePerScope)).toBe(false);
    expect(shouldShowInstanceBadge(teamBProd, singlePerScope)).toBe(false);

    const personalWork = badgeEntry(CLAUDE, "claude-work", { displayName: "Claude Work" });
    const teamAStaging = badgeEntry(
      CLAUDE,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-staging")),
      { displayName: "Claude Staging" },
    );
    const multiInSameScope = [...singlePerScope, personalWork, teamAStaging];

    expect(shouldShowInstanceBadge(personal, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(personalWork, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamAProd, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamAStaging, multiInSameScope)).toBe(true);
    expect(shouldShowInstanceBadge(teamBProd, multiInSameScope)).toBe(false);
  });

  it("respects disabled historical providers and acpRegistry agent identity within scope", () => {
    const enabledProxy = badgeEntry(
      ANTIGRAVITY,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("gemini-api")),
      { displayName: "Gemini API", enabled: true },
    );
    const disabledSeat = badgeEntry(ANTIGRAVITY, makeTeamAntigravitySeatInstanceId(TEAM_A), {
      displayName: "Moonsong Labs · Antigravity (Shared Seat)",
      enabled: false,
    });
    const disabledPersonal = badgeEntry(ANTIGRAVITY, "antigravity", { enabled: false });
    const disabledPersonalWork = badgeEntry(ANTIGRAVITY, "antigravity-work", { enabled: false });

    expect(shouldShowInstanceBadge(enabledProxy, [enabledProxy, disabledSeat])).toBe(false);
    expect(shouldShowInstanceBadge(disabledSeat, [enabledProxy, disabledSeat])).toBe(false);
    expect(shouldShowInstanceBadge(disabledPersonal, [disabledPersonal, enabledProxy])).toBe(false);
    expect(
      shouldShowInstanceBadge(disabledPersonal, [disabledPersonal, disabledPersonalWork]),
    ).toBe(true);

    const acpPersonalA = badgeEntry(ACP_REGISTRY, "acp-a", { acpRegistryAgentId: "agent-1" });
    const acpPersonalASecond = badgeEntry(ACP_REGISTRY, "acp-a2", {
      acpRegistryAgentId: "agent-1",
    });
    const acpPersonalB = badgeEntry(ACP_REGISTRY, "acp-b", { acpRegistryAgentId: "agent-2" });
    const acpTeamA = badgeEntry(
      ACP_REGISTRY,
      makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("acp-team")),
      { acpRegistryAgentId: "agent-1" },
    );

    expect(shouldShowInstanceBadge(acpPersonalA, [acpPersonalA, acpPersonalB, acpTeamA])).toBe(
      false,
    );
    expect(shouldShowInstanceBadge(acpPersonalA, [acpPersonalA, acpPersonalASecond])).toBe(true);
  });
});

describe("resolveThreadProviderInstance", () => {
  it("preserves candidate instanceIds across personal, seat, and same-team named providers", () => {
    const personalId = ProviderInstanceId.make("antigravity");
    const seatId = makeTeamAntigravitySeatInstanceId(TEAM_A);
    const prodId = makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-prod"));
    const stagingId = makeTeamProviderInstanceId(TEAM_A, ProviderInstanceId.make("claude-staging"));
    const providers: ReadonlyArray<ThreadListProvider> = [
      { instanceId: personalId, driver: ANTIGRAVITY, enabled: true, displayName: "Antigravity" },
      {
        instanceId: seatId,
        driver: ANTIGRAVITY,
        enabled: true,
        displayName: "Moonsong Labs · Antigravity (Shared Seat)",
      },
      { instanceId: prodId, driver: CLAUDE, enabled: true, displayName: "Claude Prod" },
      { instanceId: stagingId, driver: CLAUDE, enabled: true, displayName: "Claude Staging" },
    ];

    expect(resolveThreadProviderInstance(providers, threadShell(personalId))?.showBadge).toBe(
      false,
    );
    expect(resolveThreadProviderInstance(providers, threadShell(seatId))?.showBadge).toBe(false);
    expect(resolveThreadProviderInstance(providers, threadShell(prodId))?.showBadge).toBe(true);
    expect(resolveThreadProviderInstance(providers, threadShell(stagingId))?.showBadge).toBe(true);
  });
});
