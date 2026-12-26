import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  ALL_TEAM_ROLES,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamPseudo,
} from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPortableHandoffSummary,
  resolveForkTargetOptions,
} from "./TeamForkThreadDialog.logic";

const NOW = "2026-06-01T12:00:00.000Z";
const hubEnv = EnvironmentId.make("env-hub");
const runnerEnv = EnvironmentId.make("env-runner");
const localEnv = EnvironmentId.make("env-local");
const teamId = TeamId.make("team-acme");
const viewId = TeamViewId.make("view-default");
const creatorId = TeamMemberId.make("member-creator");
const colleagueId = TeamMemberId.make("member-colleague");
const sourceProjectId = ProjectId.make("proj-source");

const repoIdentity: RepositoryIdentity = {
  canonicalKey: "github.com/acme/repo",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/repo.git",
  },
};

function makeTeamState(overrides?: Partial<TeamEnvironmentState>): TeamEnvironmentState {
  const member = overrides?.currentMember ?? {
    id: creatorId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner" as const,
    status: "active" as const,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const environments = overrides?.environments ?? [
    {
      id: TeamEnvironmentRecordId.make("rec-hub"),
      teamId,
      environmentId: hubEnv,
      name: "Team Hub",
      isDefault: true,
      peerLinkId: null,
      accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: TeamEnvironmentRecordId.make("rec-runner"),
      teamId,
      environmentId: runnerEnv,
      name: "Build Runner",
      isDefault: false,
      peerLinkId: runnerEnv,
      accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  return {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      id: teamId,
      name: "Acme",
      teamType: "professional",
      creatorMemberId: null,
      defaultViewId: viewId,
      createdAt: NOW,
      updatedAt: NOW,
    },
    currentMember: member,
    members: [member],
    memberById: new Map([[member.id, member]]),
    environments,
    environmentById: new Map(environments.map((env) => [env.environmentId, env])),
    ...overrides,
  };
}

describe("buildPortableHandoffSummary", () => {
  it("strips /t3-team/secrets/files/... paths from both thread title and transcript messages and caps at last 12 messages", () => {
    const secretFileA = "/t3-team/secrets/files/0123456789abcdef0123456789abcdef";
    const secretFileB = "/t3-team/secrets/files/fedcba9876543210fedcba9876543210";
    const messages = Array.from({ length: 14 }, (_, idx) => ({
      role: idx % 2 === 0 ? "user" : "assistant",
      text: idx === 13 ? `Use key at ${secretFileB} to deploy` : `Message ${idx}`,
    }));

    const summary = buildPortableHandoffSummary({
      sourceThreadTitle: `Deploy with ${secretFileA}`,
      sourceThreadId: ThreadId.make("thread-secret"),
      sourceEnvironmentId: hubEnv,
      messages,
    });

    expect(summary).not.toContain(secretFileA);
    expect(summary).not.toContain(secretFileB);
    expect(summary).toContain("••••");
    // Only the last 12 messages (indices 2..13) are included.
    expect(summary).not.toContain("Message 0");
    expect(summary).not.toContain("Message 1\n");
    expect(summary).toContain("User: Message 2");
    expect(summary).toContain("Assistant: Use key at •••• to deploy");
  });

  it("handles empty message lists cleanly", () => {
    const summary = buildPortableHandoffSummary({
      sourceThreadTitle: "Fresh thread",
      sourceThreadId: ThreadId.make("thread-empty"),
      sourceEnvironmentId: hubEnv,
      messages: [],
    });
    expect(summary).toContain('Forked from "Fresh thread"');
    expect(summary).not.toContain("Previous conversation context:");
  });
});

describe("resolveForkTargetOptions", () => {
  it("excludes hub-only servers, archived projects, and Personal-host targets for non-creator colleagues", () => {
    const hubOnlyConfig = {
      environment: { capabilities: { teamHubOnly: true } },
    } as unknown as ServerConfig;
    const executableConfig = {
      environment: { capabilities: { teamHubOnly: false } },
    } as unknown as ServerConfig;

    const localProjectId = ProjectId.make("proj-local-active");
    const archivedLocalProjectId = ProjectId.make("proj-local-archived");
    const runnerProjectId = ProjectId.make("proj-runner-active");

    // 1. Professional Team: hub-only hub is excluded; active local & runner repos match; archived project is skipped.
    const proResult = resolveForkTargetOptions({
      teamEnvironmentId: hubEnv,
      projectId: sourceProjectId,
      repositoryIdentity: repoIdentity,
      teamState: makeTeamState(),
      primaryEnvironmentId: localEnv,
      environments: [
        { environmentId: localEnv, label: "My Mac", serverConfig: executableConfig },
        { environmentId: hubEnv, label: "Team Hub", serverConfig: hubOnlyConfig },
        { environmentId: runnerEnv, label: "Build Runner", serverConfig: executableConfig },
      ],
      projects: [
        {
          id: archivedLocalProjectId,
          environmentId: localEnv,
          archivedAt: NOW,
          repositoryIdentity: repoIdentity,
        },
        {
          id: localProjectId,
          environmentId: localEnv,
          archivedAt: null,
          repositoryIdentity: repoIdentity,
        },
        {
          id: runnerProjectId,
          environmentId: runnerEnv,
          archivedAt: null,
          repositoryIdentity: repoIdentity,
        },
      ],
      fallbackLocalLabel: "My local environment",
    });

    expect(proResult.options).toEqual([
      {
        environmentId: localEnv,
        projectId: localProjectId,
        label: "My Mac",
        isLocal: true,
        isDefaultTeam: false,
      },
      {
        environmentId: runnerEnv,
        projectId: runnerProjectId,
        label: "Build Runner",
        isLocal: false,
        isDefaultTeam: false,
      },
    ]);

    // 2. If only an archived project exists on local, local is excluded.
    const archivedOnly = resolveForkTargetOptions({
      teamEnvironmentId: hubEnv,
      projectId: sourceProjectId,
      repositoryIdentity: repoIdentity,
      teamState: makeTeamState(),
      primaryEnvironmentId: localEnv,
      environments: [
        { environmentId: localEnv, label: "My Mac", serverConfig: executableConfig },
        { environmentId: hubEnv, label: "Team Hub", serverConfig: executableConfig },
      ],
      projects: [
        {
          id: archivedLocalProjectId,
          environmentId: localEnv,
          archivedAt: NOW,
          repositoryIdentity: repoIdentity,
        },
      ],
      fallbackLocalLabel: "My local environment",
    });
    expect(archivedOnly.options.map((o) => o.environmentId)).toEqual([hubEnv]);

    // 3. Personal Team colleague cannot target the Personal host, but CAN target their own local repo.
    const colleagueState = makeTeamState({
      team: {
        id: teamId,
        name: "Personal",
        teamType: "personal",
        creatorMemberId: creatorId,
        defaultViewId: viewId,
        createdAt: NOW,
        updatedAt: NOW,
      },
      currentMember: {
        id: colleagueId,
        teamId,
        pseudo: "bob" as TeamPseudo,
        role: "owner",
        status: "active",
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    const personalColleagueResult = resolveForkTargetOptions({
      teamEnvironmentId: hubEnv,
      projectId: sourceProjectId,
      repositoryIdentity: repoIdentity,
      teamState: colleagueState,
      primaryEnvironmentId: localEnv,
      environments: [
        { environmentId: localEnv, label: "Bob Laptop", serverConfig: executableConfig },
        { environmentId: hubEnv, label: "Alice Host", serverConfig: executableConfig },
      ],
      projects: [
        {
          id: localProjectId,
          environmentId: localEnv,
          archivedAt: null,
          repositoryIdentity: repoIdentity,
        },
      ],
      fallbackLocalLabel: "My local environment",
    });
    expect(personalColleagueResult.options.map((o) => o.environmentId)).toEqual([localEnv]);
  });
});
