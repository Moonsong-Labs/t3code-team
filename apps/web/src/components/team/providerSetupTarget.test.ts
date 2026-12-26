import type {
  ResolvedProjectTeamAssignment,
  TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeTeamProviderInstanceId, TeamId } from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderSetupNavigationTarget } from "./providerSetupTarget";

function makeTeamState(input: {
  readonly id: TeamId;
  readonly teamType: "professional" | "personal";
}): TeamEnvironmentState {
  return {
    team: {
      id: input.id,
      name: "Acme",
      teamType: input.teamType,
    },
  } as unknown as TeamEnvironmentState;
}

describe("resolveProviderSetupNavigationTarget", () => {
  const localEnvId = EnvironmentId.make("env-local");
  const teamEnvId = EnvironmentId.make("env-team");
  const teamId = TeamId.make("team-acme");

  it("routes virtual team provider instances to Team Settings Providers & GitHub for the owning team environment", () => {
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [teamEnvId, makeTeamState({ id: teamId, teamType: "professional" })],
    ]);
    const instanceId = makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("antigravity"));

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: localEnvId,
        instanceId,
        teamStates,
      }),
    ).toEqual({
      to: "/settings/teams",
      search: { environmentId: teamEnvId, tab: "providers" },
      hash: "teams-providers",
    });
  });

  it("omits environmentId instead of targeting an unrelated team environment when the provider team is absent", () => {
    const otherTeamEnvId = EnvironmentId.make("env-other-team");
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [otherTeamEnvId, makeTeamState({ id: TeamId.make("team-other"), teamType: "professional" })],
    ]);
    const instanceId = makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("antigravity"));

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: otherTeamEnvId,
        instanceId,
        teamStates,
      }),
    ).toEqual({
      to: "/settings/teams",
      search: { tab: "providers" },
      hash: "teams-providers",
    });
  });

  it("routes to Team Settings when the active project is assigned to a professional team", () => {
    const teamState = makeTeamState({ id: teamId, teamType: "professional" });
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([[teamEnvId, teamState]]);
    const teamAssignment = {
      teamEnvironmentId: teamEnvId,
      team: teamState.team!,
      teamState,
    } as unknown as ResolvedProjectTeamAssignment;

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: localEnvId,
        instanceId: ProviderInstanceId.make("antigravity"),
        teamStates,
        teamAssignment,
      }),
    ).toEqual({
      to: "/settings/teams",
      search: { environmentId: teamEnvId, tab: "providers" },
      hash: "teams-providers",
    });
  });

  it("routes to Team Settings when the active environment is a professional team workspace", () => {
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [teamEnvId, makeTeamState({ id: teamId, teamType: "professional" })],
    ]);

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: teamEnvId,
        instanceId: ProviderInstanceId.make("antigravity"),
        teamStates,
      }),
    ).toEqual({
      to: "/settings/teams",
      search: { environmentId: teamEnvId, tab: "providers" },
      hash: "teams-providers",
    });
  });

  it("keeps /settings/providers for personal projects and Personal Teams", () => {
    const personalTeamState = makeTeamState({
      id: TeamId.make("team-personal"),
      teamType: "personal",
    });
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [teamEnvId, personalTeamState],
    ]);
    const personalAssignment = {
      teamEnvironmentId: teamEnvId,
      team: personalTeamState.team!,
      teamState: personalTeamState,
    } as unknown as ResolvedProjectTeamAssignment;

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: localEnvId,
        instanceId: ProviderInstanceId.make("antigravity"),
        teamStates,
      }),
    ).toEqual({
      to: "/settings/providers",
      search: { environmentId: localEnvId, instanceId: ProviderInstanceId.make("antigravity") },
    });

    expect(
      resolveProviderSetupNavigationTarget({
        environmentId: teamEnvId,
        instanceId: ProviderInstanceId.make("antigravity"),
        teamStates,
        teamAssignment: personalAssignment,
      }),
    ).toEqual({
      to: "/settings/providers",
      search: { environmentId: teamEnvId, instanceId: ProviderInstanceId.make("antigravity") },
    });
  });
});
