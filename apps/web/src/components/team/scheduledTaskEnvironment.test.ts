import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  ALL_TEAM_ROLES,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamEnvironment,
  type TeamPseudo,
  type TeamScheduledTaskMeta,
  type TeamView,
} from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import { scheduledTaskEnvironment, taskRunsOnEnvironment } from "./scheduledTaskEnvironment";
import { teamScheduledTaskActions } from "./TeamScheduledTaskControls";

const NOW = "2026-06-01T12:00:00.000Z";
const hubEnv = EnvironmentId.make("env-hub");
const runnerEnv = EnvironmentId.make("env-runner");
const localEnv = EnvironmentId.make("env-local");
const teamId = TeamId.make("team-acme");
const viewId = TeamViewId.make("view-default");
const ownerId = TeamMemberId.make("member-owner");
const memberId = TeamMemberId.make("member-regular");

const defaultView: TeamView = {
  id: viewId,
  teamId,
  name: "Default",
  description: null,
  isDefault: true,
  readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  createdAt: NOW,
  updatedAt: NOW,
};

const defaultEnvRecord: TeamEnvironment = {
  id: TeamEnvironmentRecordId.make("env-rec-hub"),
  teamId,
  environmentId: hubEnv,
  name: "Team Server",
  isDefault: true,
  peerLinkId: null,
  accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  createdAt: NOW,
  updatedAt: NOW,
};

const attachedEnvRecord: TeamEnvironment = {
  id: TeamEnvironmentRecordId.make("env-rec-runner"),
  teamId,
  environmentId: runnerEnv,
  name: "Attached Runner",
  isDefault: false,
  peerLinkId: runnerEnv,
  accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  createdAt: NOW,
  updatedAt: NOW,
};

function makeTask(id: string, enabled: boolean): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    enabled,
    threadId: null,
  } as unknown as ScheduledTask;
}

function makeMeta(
  taskId: ScheduledTaskId,
  overrides?: Partial<TeamScheduledTaskMeta>,
): TeamScheduledTaskMeta {
  return {
    taskId,
    teamId,
    ownerKind: "team",
    ownerMemberId: ownerId,
    locked: false,
    mcpAccessLevel: "minimal",
    createdByMemberId: ownerId,
    updatedByMemberId: null,
    viewId,
    environmentId: hubEnv,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeTeamState(options?: {
  readonly role?: "owner" | "regular";
  readonly memberId?: TeamMemberId;
  readonly singleAccountMode?: boolean;
  readonly metas?: ReadonlyArray<TeamScheduledTaskMeta>;
}): TeamEnvironmentState {
  const id = options?.memberId ?? ownerId;
  const member = {
    id,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: options?.role ?? "owner",
    status: "active" as const,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const metas = options?.metas ?? [];
  return {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    singleAccountMode: options?.singleAccountMode ?? false,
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
    views: [defaultView],
    memberById: new Map([[member.id, member]]),
    viewById: new Map([[defaultView.id, defaultView]]),
    environments: [defaultEnvRecord, attachedEnvRecord],
    environmentById: new Map([
      [hubEnv, defaultEnvRecord],
      [runnerEnv, attachedEnvRecord],
    ]),
    scheduledTaskMetas: metas,
    scheduledTaskMetaByTaskId: new Map(metas.map((meta) => [meta.taskId, meta])),
  };
}

describe("teamScheduledTaskActions RBAC", () => {
  it("allows running a disabled task only when ownerKind !== 'member' and the environment is not attached", () => {
    const teamHubTask = makeTask("task-team-hub", false);
    const memberHubTask = makeTask("task-member-hub", false);
    const teamAttachedTask = makeTask("task-team-attached", false);
    const enabledAttachedTask = makeTask("task-enabled-attached", true);

    const state = makeTeamState({
      metas: [
        makeMeta(teamHubTask.id, { ownerKind: "team", environmentId: hubEnv }),
        makeMeta(memberHubTask.id, { ownerKind: "member", environmentId: hubEnv }),
        makeMeta(teamAttachedTask.id, { ownerKind: "team", environmentId: runnerEnv }),
        makeMeta(enabledAttachedTask.id, { ownerKind: "team", environmentId: runnerEnv }),
      ],
    });

    // Disabled team-owned task on default hub -> runnable.
    expect(teamScheduledTaskActions(state, hubEnv, teamHubTask, true)).toEqual({
      manage: true,
      run: true,
      pause: false,
      delete: true,
    });

    // Disabled member-owned task on default hub -> NOT runnable.
    expect(teamScheduledTaskActions(state, hubEnv, memberHubTask, true)).toEqual({
      manage: true,
      run: false,
      pause: false,
      delete: true,
    });

    // Disabled team-owned task on attached runner -> NOT runnable; enabled task on attached runner -> runnable.
    expect(teamScheduledTaskActions(state, runnerEnv, teamAttachedTask, true)).toEqual({
      manage: true,
      run: false,
      pause: false,
      delete: true,
    });
    expect(teamScheduledTaskActions(state, runnerEnv, enabledAttachedTask, true)).toEqual({
      manage: true,
      run: true,
      pause: true,
      delete: true,
    });
  });

  it("permits pause and delete without full manage for legacy member-owned tasks in singleAccountMode, and denies all when !canOperate", () => {
    const legacyMemberTask = makeTask("task-legacy-member", true);
    const state = makeTeamState({
      singleAccountMode: true,
      role: "regular",
      memberId,
      metas: [
        makeMeta(legacyMemberTask.id, {
          ownerKind: "member",
          ownerMemberId: memberId,
          createdByMemberId: memberId,
          environmentId: hubEnv,
        }),
      ],
    });

    expect(teamScheduledTaskActions(state, hubEnv, legacyMemberTask, true)).toEqual({
      manage: false,
      run: false,
      pause: true,
      delete: true,
    });

    // Without canOperate, every action is false.
    expect(teamScheduledTaskActions(state, hubEnv, legacyMemberTask, false)).toEqual({
      manage: false,
      run: false,
      pause: false,
      delete: false,
    });
  });
});

describe("scheduledTaskEnvironment & taskRunsOnEnvironment", () => {
  it("routes attached runner tasks through the owning team hub and filters tasks by target environment", () => {
    const hubTask = makeTask("task-on-hub", true);
    const runnerTask = makeTask("task-on-runner", true);
    const unattributedTask = makeTask("task-default", true);

    const state = makeTeamState({
      metas: [
        makeMeta(hubTask.id, { environmentId: hubEnv }),
        makeMeta(runnerTask.id, { environmentId: runnerEnv }),
      ],
    });
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [hubEnv, state],
      [runnerEnv, EMPTY_TEAM_ENVIRONMENT_STATE],
      [localEnv, EMPTY_TEAM_ENVIRONMENT_STATE],
    ]);

    // Attached runner resolves RPCs to the owning team hub.
    expect(scheduledTaskEnvironment(runnerEnv, teamStates)).toEqual({
      rpcEnvironmentId: hubEnv,
      teamState: state,
    });
    // Standalone local environment resolves to itself with no teamState.
    expect(scheduledTaskEnvironment(localEnv, teamStates)).toEqual({
      rpcEnvironmentId: localEnv,
      teamState: undefined,
    });

    // Attached runner only runs tasks whose meta.environmentId matches runnerEnv (not default hub tasks).
    expect(taskRunsOnEnvironment(runnerTask, runnerEnv, teamStates)).toBe(true);
    expect(taskRunsOnEnvironment(hubTask, runnerEnv, teamStates)).toBe(false);
    expect(taskRunsOnEnvironment(unattributedTask, runnerEnv, teamStates)).toBe(false);

    // Hub runs hub-targeted and unattributed (fallback to rpcEnvironmentId=hubEnv) tasks, not runner tasks.
    expect(taskRunsOnEnvironment(hubTask, hubEnv, teamStates)).toBe(true);
    expect(taskRunsOnEnvironment(unattributedTask, hubEnv, teamStates)).toBe(true);
    expect(taskRunsOnEnvironment(runnerTask, hubEnv, teamStates)).toBe(false);
  });
});
