import type {
  ResolvedProjectTeamAssignment,
  TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  type EnvironmentId,
  parseTeamProviderInstanceId,
  type ProviderInstanceId,
} from "@t3tools/contracts";

export type ProviderSetupNavigationTarget =
  | {
      readonly to: "/settings/teams";
      readonly search: {
        readonly environmentId?: EnvironmentId;
        readonly tab: "providers";
      };
      readonly hash: "teams-providers";
    }
  | {
      readonly to: "/settings/providers";
      readonly search: {
        readonly environmentId: EnvironmentId;
        readonly instanceId: ProviderInstanceId;
      };
    };

function findTeamEnvironmentId(input: {
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
  readonly teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
  readonly teamAssignment?: ResolvedProjectTeamAssignment | null | undefined;
}): EnvironmentId | undefined {
  for (const [candidateEnvId, state] of input.teamStates) {
    if (state.team?.id === input.teamId) {
      return candidateEnvId;
    }
  }
  if (input.teamAssignment?.team.id === input.teamId) {
    return input.teamAssignment.teamEnvironmentId;
  }
  if (input.teamStates.get(input.environmentId)?.team != null) {
    return input.environmentId;
  }
  return undefined;
}

export function resolveProviderSetupNavigationTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
  readonly teamAssignment?: ResolvedProjectTeamAssignment | null | undefined;
}): ProviderSetupNavigationTarget {
  const parsedTeamProvider = parseTeamProviderInstanceId(input.instanceId);
  if (parsedTeamProvider !== null) {
    const teamEnvironmentId = findTeamEnvironmentId({
      environmentId: input.environmentId,
      teamId: parsedTeamProvider.teamId,
      teamStates: input.teamStates,
      teamAssignment: input.teamAssignment,
    });
    return {
      to: "/settings/teams",
      search: {
        ...(teamEnvironmentId !== undefined ? { environmentId: teamEnvironmentId } : {}),
        tab: "providers",
      },
      hash: "teams-providers",
    };
  }

  if (input.teamAssignment != null && input.teamAssignment.team.teamType === "professional") {
    return {
      to: "/settings/teams",
      search: {
        environmentId: input.teamAssignment.teamEnvironmentId,
        tab: "providers",
      },
      hash: "teams-providers",
    };
  }

  const environmentTeam = input.teamStates.get(input.environmentId)?.team ?? null;
  if (environmentTeam !== null && environmentTeam.teamType === "professional") {
    return {
      to: "/settings/teams",
      search: {
        environmentId: input.environmentId,
        tab: "providers",
      },
      hash: "teams-providers",
    };
  }

  return {
    to: "/settings/providers",
    search: {
      environmentId: input.environmentId,
      instanceId: input.instanceId,
    },
  };
}
