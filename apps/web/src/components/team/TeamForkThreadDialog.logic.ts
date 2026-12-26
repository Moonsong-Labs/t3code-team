import {
  canCurrentMemberExecuteOnTeamHost,
  extractProjectRepoIdentityKeys,
  isTeamHubOnlyServerConfig,
  listAccessibleTeamEnvironments,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { withoutTeamKeyFiles } from "../chat/teamPastedSecrets";

export interface ForkTargetOption {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly isLocal: boolean;
  readonly isDefaultTeam: boolean;
}

export interface ForkCandidateProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly archivedAt?: string | null | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

export interface ForkCandidateEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig?: Pick<ServerConfig, "environment"> | null | undefined;
}

export function buildPortableHandoffSummary(input: {
  readonly sourceThreadTitle: string;
  readonly sourceThreadId: ThreadId;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
}): string {
  const header = `[Forked from "${withoutTeamKeyFiles(input.sourceThreadTitle)}" (thread: ${input.sourceThreadId})]`;
  if (input.messages.length === 0) {
    return `${header}\n\n${m(msg("Continue work from the forked thread above."))}`;
  }
  const transcript = input.messages
    .slice(-12)
    .map(
      (entry) =>
        `${entry.role === "assistant" ? "Assistant" : "User"}: ${withoutTeamKeyFiles(entry.text.trim())}`,
    )
    .filter((line) => line.length > 0)
    .join("\n\n");
  return `${header}\n\n${m(msg("Previous conversation context:"))}\n${transcript}\n\n${m(msg("Continue from here."))}`;
}

function findProjectForForkEnv(input: {
  readonly envId: EnvironmentId;
  readonly teamEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly sourceRepoKeys: ReadonlySet<string>;
  readonly projects: ReadonlyArray<ForkCandidateProject>;
}): ProjectId | null {
  if (input.envId === input.teamEnvironmentId) return input.projectId;
  if (input.sourceRepoKeys.size > 0) {
    const matched = input.projects.find(
      (p) =>
        p.archivedAt == null &&
        p.environmentId === input.envId &&
        extractProjectRepoIdentityKeys(p.repositoryIdentity).some((key) =>
          input.sourceRepoKeys.has(key),
        ),
    );
    if (matched) return matched.id;
  }
  const exactIdMatch = input.projects.find(
    (p) => p.archivedAt == null && p.environmentId === input.envId && p.id === input.projectId,
  );
  return exactIdMatch?.id ?? null;
}

export function resolveForkTargetOptions(input: {
  readonly teamEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly teamState: TeamEnvironmentState;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<ForkCandidateEnvironment>;
  readonly projects: ReadonlyArray<ForkCandidateProject>;
  readonly fallbackLocalLabel: string;
}): {
  readonly options: ReadonlyArray<ForkTargetOption>;
  readonly seenEnvIds: ReadonlySet<EnvironmentId>;
} {
  const sourceRepoKeys = new Set(extractProjectRepoIdentityKeys(input.repositoryIdentity));
  const accessibleTeamEnvs = listAccessibleTeamEnvironments(input.teamState);
  const envById = new Map(input.environments.map((env) => [env.environmentId, env] as const));

  const options: ForkTargetOption[] = [];
  const seenEnvIds = new Set<EnvironmentId>();

  if (input.primaryEnvironmentId && input.primaryEnvironmentId !== input.teamEnvironmentId) {
    const localEnv = envById.get(input.primaryEnvironmentId);
    const localProjectId = isTeamHubOnlyServerConfig(localEnv?.serverConfig)
      ? null
      : findProjectForForkEnv({
          envId: input.primaryEnvironmentId,
          teamEnvironmentId: input.teamEnvironmentId,
          projectId: input.projectId,
          sourceRepoKeys,
          projects: input.projects,
        });
    if (localProjectId) {
      seenEnvIds.add(input.primaryEnvironmentId);
      options.push({
        environmentId: input.primaryEnvironmentId,
        projectId: localProjectId,
        label: localEnv?.label ?? input.fallbackLocalLabel,
        isLocal: true,
        isDefaultTeam: false,
      });
    }
  }

  for (const teamEnv of accessibleTeamEnvs) {
    if (
      teamEnv.environmentId === input.teamEnvironmentId &&
      !canCurrentMemberExecuteOnTeamHost(input.teamState)
    ) {
      continue;
    }
    if (seenEnvIds.has(teamEnv.environmentId)) continue;
    const connectedEnv = envById.get(teamEnv.environmentId);
    if (isTeamHubOnlyServerConfig(connectedEnv?.serverConfig)) continue;
    const targetProjectId = findProjectForForkEnv({
      envId: teamEnv.environmentId,
      teamEnvironmentId: input.teamEnvironmentId,
      projectId: input.projectId,
      sourceRepoKeys,
      projects: input.projects,
    });
    if (!targetProjectId) continue;
    seenEnvIds.add(teamEnv.environmentId);
    options.push({
      environmentId: teamEnv.environmentId,
      projectId: targetProjectId,
      label: teamEnv.name,
      isLocal: false,
      isDefaultTeam: teamEnv.isDefault,
    });
  }

  return { options, seenEnvIds };
}
