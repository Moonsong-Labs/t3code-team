import { connectionRoutes } from "@t3tools/client-runtime/connection";
import type { TeamEnvironmentState } from "@t3tools/client-runtime/team";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import type { EnvironmentPresentation } from "~/state/environments";

export interface KnownTeamSnapshotState {
  readonly environmentIds: ReadonlySet<EnvironmentId>;
  readonly resolvedEnvironmentIds: ReadonlySet<EnvironmentId>;
}

export type TeamUsageModeGateDecision =
  | { readonly kind: "hidden" }
  | {
      readonly kind: "connection";
      readonly environment: EnvironmentPresentation;
      readonly unconfigured: boolean;
    }
  | {
      readonly kind: "setup";
      readonly unconfigured: boolean;
      readonly savedTeam: EnvironmentPresentation | undefined;
    };

export function resolveTeamUsageModeGateDecision(input: {
  readonly directTeamWeb: boolean;
  readonly primaryTeamPending: boolean;
  readonly hydrated: boolean;
  readonly isReady: boolean;
  readonly usageModeConfiguredAt: string | null;
  readonly personalWorkspaceEnabled: boolean;
  readonly hasTeams: boolean;
  readonly joining: boolean;
  readonly switching: boolean;
  readonly hasPendingInvite: boolean;
  readonly requireConnectedEnvironment: boolean;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
  readonly knownTeams: KnownTeamSnapshotState;
}): TeamUsageModeGateDecision {
  if (input.directTeamWeb || input.primaryTeamPending || !input.hydrated || !input.isReady) {
    return { kind: "hidden" };
  }
  const unconfigured = input.usageModeConfiguredAt === null;
  if (
    !unconfigured &&
    !input.joining &&
    !input.switching &&
    (input.personalWorkspaceEnabled || input.hasTeams)
  ) {
    return { kind: "hidden" };
  }

  const requestedSetup = input.switching || input.hasPendingInvite || input.joining;
  const pending = input.environments.filter(
    ({ connection, entry, environmentId }) =>
      connection.phase !== "connected" &&
      entry.enabled &&
      (input.knownTeams.environmentIds.has(environmentId) ||
        !input.knownTeams.resolvedEnvironmentIds.has(environmentId)),
  );
  const boundTeam = pending.find(
    ({ entry, environmentId, serverConfig, connection }) =>
      input.knownTeams.environmentIds.has(environmentId) ||
      (!unconfigured &&
        (serverConfig?.environment.teamConfigured === true || connection.teamSignInRequired)) ||
      connectionRoutes(entry).some(
        ({ profile }) => Option.isSome(profile) && profile.value.teamMember,
      ),
  );
  // Relay routes have no profile, and older URL invitations did not record membership.
  const savedTeam =
    boundTeam ??
    (!unconfigured
      ? pending.find(({ entry }) =>
          connectionRoutes(entry).some(
            ({ target, profile }) =>
              target._tag === "RelayConnectionTarget" ||
              (Option.isSome(profile) &&
                (profile.value._tag === "SshConnectionProfile" ||
                  (!isDesktopLocalConnectionTarget(target) &&
                    !profile.value.learned &&
                    !profile.value.authorization))),
          ),
        )
      : undefined);

  if (!requestedSetup) {
    if (savedTeam && !input.hasTeams) {
      if (
        input.environments.some(
          ({ connection, entry, environmentId, serverConfig }) =>
            entry.enabled &&
            connection.phase === "connected" &&
            serverConfig?.environment.teamConfigured !== false &&
            !input.knownTeams.resolvedEnvironmentIds.has(environmentId) &&
            !input.teamStates.has(environmentId),
        )
      ) {
        return { kind: "hidden" };
      }
      return { kind: "connection", environment: savedTeam, unconfigured };
    }
    if (
      input.requireConnectedEnvironment &&
      !input.environments.some(({ connection }) => connection.phase === "connected")
    ) {
      return { kind: "hidden" };
    }
    const loading = input.environments.some(({ entry, environmentId, connection }) => {
      if (!entry.enabled || input.teamStates.has(environmentId)) return false;
      if (input.knownTeams.resolvedEnvironmentIds.has(environmentId)) {
        return input.knownTeams.environmentIds.has(environmentId);
      }
      return (
        connection.phase === "connected" ||
        connection.phase === "connecting" ||
        (connection.phase === "reconnecting" && (!connection.error || connection.awaitingApproval))
      );
    });
    if (!unconfigured && loading) {
      return { kind: "hidden" };
    }
  }

  return { kind: "setup", unconfigured, savedTeam };
}
