import {
  canCurrentMemberExecuteOnTeamHost,
  resolveProjectWorkspaceTeamId,
  resolveThreadTeamId,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { TeamId } from "@t3tools/contracts/team";

export interface SidebarWorkspaceProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

export interface SidebarWorkspaceThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
}

export function resolvePersonalWorkspaceEnabled(input: {
  readonly states: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
  readonly personalWorkspaceSetting: boolean;
  readonly directTeamWeb: boolean;
}): boolean {
  const creator = [...input.states.values()].some(
    (state) => state.team?.teamType === "personal" && canCurrentMemberExecuteOnTeamHost(state),
  );
  return (input.personalWorkspaceSetting || creator) && !input.directTeamWeb;
}

export function resolveSidebarWorkspaceState(input: {
  readonly states: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
  readonly projects: ReadonlyMap<string, SidebarWorkspaceProject>;
  readonly selectedTeamId: TeamId | null;
  readonly personalWorkspaceSetting: boolean;
  readonly directTeamWeb: boolean;
}) {
  const teams = [
    ...new Map(
      [...input.states.values()].flatMap(({ team }) => (team ? [[team.id, team] as const] : [])),
    ).values(),
  ];
  const personalEnabled = resolvePersonalWorkspaceEnabled({
    states: input.states,
    personalWorkspaceSetting: input.personalWorkspaceSetting,
    directTeamWeb: input.directTeamWeb,
  });
  const activeTeam = teams.some((team) => team.id === input.selectedTeamId)
    ? input.selectedTeamId
    : personalEnabled
      ? null
      : (teams[0]?.id ?? null);
  const projectTeam = (project: SidebarWorkspaceProject) =>
    resolveProjectWorkspaceTeamId({ project, teamStates: input.states });
  const threadTeam = (thread: SidebarWorkspaceThread) =>
    resolveThreadTeamId({
      environmentId: thread.environmentId,
      threadId: thread.id,
      project: input.projects.get(`${thread.environmentId}:${thread.projectId}`),
      teamStates: input.states,
    });
  return {
    teams,
    personalEnabled,
    activeTeam,
    enabled: !personalEnabled || teams.length > 0,
    projectTeam,
    threadTeam,
    projectVisible: (project: SidebarWorkspaceProject) =>
      (personalEnabled && teams.length === 0) ||
      ((personalEnabled || activeTeam !== null) && projectTeam(project) === activeTeam),
    threadVisible: (thread: SidebarWorkspaceThread) =>
      (personalEnabled && teams.length === 0) ||
      ((personalEnabled || activeTeam !== null) && threadTeam(thread) === activeTeam),
  };
}
