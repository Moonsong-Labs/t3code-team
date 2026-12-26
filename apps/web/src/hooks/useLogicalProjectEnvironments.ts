import {
  extractProjectRepoIdentityKeys,
  isTeamHubOnlyServerConfig,
  listAccessibleTeamEnvironments,
  resolveProjectTeamAssignment,
} from "@t3tools/client-runtime/team";
import {
  availableScratchWorkspaceRoot,
  canCreateProjectInEnvironment,
} from "@t3tools/client-runtime/operations/projects";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { canMemberAccessTeamEnvironment } from "@t3tools/contracts/team";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { useTeamStatesByEnvironment } from "../state/team";
import { useClientSettings } from "./useSettings";

export function useLogicalProjectEnvironments(
  activeProject: EnvironmentProject | null,
  scratchDraft: boolean,
): readonly EnvironmentOption[] {
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canCloneToPrimary = useEnvironmentScope(primaryEnvironmentId, AuthSourceControlWriteScope);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const teamStates = useTeamStatesByEnvironment();

  if (!activeProject) return [];
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const teamAssignment = resolveProjectTeamAssignment({ project: activeProject, teamStates });
  const isEnvBlockedByTeamAcl = (environmentId: EnvironmentId): boolean => {
    if (
      !teamAssignment ||
      (environmentId === primaryEnvironmentId && environmentId !== teamAssignment.teamEnvironmentId)
    ) {
      return false;
    }
    // Fail closed: TeamService omits restricted environments from non-admin members' snapshot.
    const teamEnv = teamAssignment.teamState.environmentById.get(environmentId);
    if (!teamEnv) return true;
    return !canMemberAccessTeamEnvironment(teamAssignment.teamState.currentMember, teamEnv);
  };
  const envs: EnvironmentOption[] = [];
  const seenEnvIds = new Set<EnvironmentId>();
  const pushEnvironment = (
    environmentId: EnvironmentId,
    projectId: ProjectId | null,
    labelOverride?: string,
  ) => {
    if (seenEnvIds.has(environmentId)) return;
    if (isEnvBlockedByTeamAcl(environmentId)) return;
    const environment = environmentById.get(environmentId) ?? null;
    if (isTeamHubOnlyServerConfig(environment?.serverConfig)) return;
    seenEnvIds.add(environmentId);
    envs.push({
      environmentId,
      projectId,
      label: labelOverride ?? environment?.label ?? environmentId,
      isPrimary: environmentId === primaryEnvironmentId,
      pinned: environment?.pinned === true,
      machine: resolveEnvironmentMachineKind(environment?.serverConfig ?? null),
    });
  };
  if (scratchDraft) {
    for (const environment of environments) {
      const scratchRoot = availableScratchWorkspaceRoot(
        environment.connection.phase,
        environment.serverConfig,
      );
      if (scratchRoot === null && environment.environmentId !== activeProject.environmentId)
        continue;
      const scratchProject =
        environment.environmentId === activeProject.environmentId
          ? activeProject
          : allProjects.find(
              (p) =>
                p.environmentId === environment.environmentId && isScratchProject(p, scratchRoot),
            );
      pushEnvironment(environment.environmentId, scratchProject?.id ?? null);
    }
  } else {
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    for (const p of allProjects) {
      if (deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) !== logicalKey) continue;
      pushEnvironment(p.environmentId, p.id);
    }
    if (teamAssignment) {
      const sourceRepoKeys = new Set<string>(
        extractProjectRepoIdentityKeys(activeProject.repositoryIdentity),
      );
      if (teamAssignment.assignment.repoIdentityKey) {
        sourceRepoKeys.add(teamAssignment.assignment.repoIdentityKey);
      }
      const matchesTeamRepo = (candidate: EnvironmentProject): boolean =>
        sourceRepoKeys.size > 0 &&
        extractProjectRepoIdentityKeys(candidate.repositoryIdentity).some((key) =>
          sourceRepoKeys.has(key),
        );
      for (const teamEnv of listAccessibleTeamEnvironments(teamAssignment.teamState)) {
        if (seenEnvIds.has(teamEnv.environmentId)) continue;
        const matchedProject =
          teamEnv.environmentId === teamAssignment.teamEnvironmentId
            ? allProjects.find(
                (p) =>
                  p.archivedAt == null &&
                  p.environmentId === teamEnv.environmentId &&
                  p.id === teamAssignment.assignment.projectId,
              )
            : allProjects.find(
                (p) =>
                  p.archivedAt == null &&
                  p.environmentId === teamEnv.environmentId &&
                  matchesTeamRepo(p),
              );
        pushEnvironment(
          teamEnv.environmentId,
          matchedProject?.id ??
            (teamEnv.environmentId === teamAssignment.teamEnvironmentId
              ? teamAssignment.assignment.projectId
              : null),
          teamEnv.name,
        );
      }
      // Recognize an attached local fork on the primary environment even when its origin differs
      // from the team remote (e.g. origin=fork, upstream=company).
      if (
        primaryEnvironmentId !== null &&
        primaryEnvironmentId !== teamAssignment.teamEnvironmentId &&
        !seenEnvIds.has(primaryEnvironmentId)
      ) {
        const matchedLocalFork = allProjects.find(
          (p) =>
            p.archivedAt == null && p.environmentId === primaryEnvironmentId && matchesTeamRepo(p),
        );
        if (matchedLocalFork) {
          pushEnvironment(primaryEnvironmentId, matchedLocalFork.id);
        }
      }
      // Always expose the local machine for team projects with a git remote so teammates
      // (including in teams-only mode) can start their first local thread and trigger setup.
      const primaryEnvironment =
        primaryEnvironmentId !== null ? (environmentById.get(primaryEnvironmentId) ?? null) : null;
      const hasRemoteUrl = Boolean(
        activeProject.repositoryIdentity?.origin?.remoteUrl ??
        activeProject.repositoryIdentity?.locator.remoteUrl,
      );
      if (
        primaryEnvironmentId !== null &&
        primaryEnvironmentId !== teamAssignment.teamEnvironmentId &&
        !seenEnvIds.has(primaryEnvironmentId) &&
        primaryEnvironment !== null &&
        primaryEnvironment.serverConfig !== null &&
        canCreateProjectInEnvironment(primaryEnvironment.connection.phase) &&
        canCloneToPrimary &&
        hasRemoteUrl
      ) {
        pushEnvironment(primaryEnvironmentId, null);
      }
    }
  }
  envs.sort((a, b) => {
    const aPinned = a.pinned === true;
    const bPinned = b.pinned === true;
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
  });
  return envs;
}
