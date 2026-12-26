import type { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  type EnvironmentId,
  type ProjectId,
  type ScheduledTaskId,
  IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import {
  canMemberReadTeamView,
  isTeamAntigravitySeatInstanceId,
  isTeamMemberCodexInstanceId,
  resolveTeamCodexSeatMode,
  type TeamMemberId,
  type TeamViewId,
} from "@t3tools/contracts/team";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamAssetsRepository from "./TeamAssetsRepository.ts";
import { TeamRepository } from "./TeamRepository.ts";
import * as TeamAntigravitySeatService from "./TeamAntigravitySeatService.ts";
import * as TeamMemberCodexService from "./TeamMemberCodexService.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as RunnerBinding from "./RunnerBinding.ts";

export const isPersonalTeamHub = Effect.gen(function* () {
  const repository = yield* Effect.serviceOption(TeamRepository);
  if (Option.isNone(repository)) {
    const service = yield* Effect.serviceOption(TeamService.TeamService);
    if (
      Option.isSome(service) &&
      (yield* service.value.isTeamConfigured().pipe(Effect.orElseSucceed(() => true)))
    )
      return yield* forbiddenFailure("Team context permissions could not be verified.");
    return false;
  }
  return yield* repository.value.getWorkspace().pipe(
    Effect.map((workspace) => Option.isSome(workspace) && workspace.value.teamType === "personal"),
    Effect.mapError(() => forbiddenFailure("Cannot verify Personal Team compliance permissions.")),
  );
});

const PERSONAL_TEAM_CONTEXT_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_read",
]);

const PERSONAL_TEAM_AUTOMATION_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "t3_thread_transfer",
  "schedule_task",
  "run_scheduled_task_now",
  "list_scheduled_tasks",
  "delete_scheduled_task",
]);

const assertPersonalTeamCreatorExecutionAllowed = Effect.gen(function* () {
  if (!(yield* isPersonalTeamHub)) return;
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller))
    return yield* forbiddenFailure("Cannot verify Personal Team server creator.");
  yield* caller.value.teamService
    .assertActorCanExecuteLocally(caller.value.actor)
    .pipe(Effect.mapError(toMcpForbidden));
});

export const assertPersonalTeamToolAllowed = Effect.fn(
  "TeamMcpAccess.assertPersonalTeamToolAllowed",
)(function* (name: string, params?: object) {
  if (!(yield* isPersonalTeamHub) || PERSONAL_TEAM_CONTEXT_TOOLS.has(name)) return;
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller))
    return yield* forbiddenFailure("Cannot verify Personal Team server creator.");
  const { teamService, actor, callerThreadId } = caller.value;
  let hasTarget = false;
  let hasPersonalTarget = false;
  let personalTargets = true;
  if (params !== undefined) {
    if ("projectId" in params && typeof params.projectId === "string") {
      hasTarget = true;
      personalTargets = yield* teamService.isActorPersonalProject(
        actor,
        params.projectId as ProjectId,
      );
      hasPersonalTarget = personalTargets;
    }
    for (const key of ["threadId", "targetThreadId"] as const) {
      if (key in params) {
        const id = (params as Readonly<Record<string, unknown>>)[key];
        if (typeof id !== "string") continue;
        const threadId = id as ThreadId;
        hasTarget = true;
        if (yield* teamService.isActorThreadTextOnly(actor, threadId))
          return yield* forbiddenFailure(
            "Shared Personal Team threads expose only read-only textual context.",
          );
        if (yield* teamService.isActorPersonalThread(actor, threadId)) hasPersonalTarget = true;
        else personalTargets = false;
      }
    }
  }
  let personalTask = false;
  if (params !== undefined) {
    const taskId =
      (name === "schedule_task" || name === "delete_scheduled_task") && "scheduledTaskId" in params
        ? params.scheduledTaskId
        : name === "run_scheduled_task_now" && "taskId" in params
          ? params.taskId
          : undefined;
    if (typeof taskId === "string") {
      yield* teamService
        .assertActorCanMutateScheduledTask(actor, taskId as ScheduledTaskId, undefined, {
          isRunNow: name === "run_scheduled_task_now",
          ...(name === "delete_scheduled_task" ? { action: "delete" as const } : {}),
        })
        .pipe(Effect.mapError(toMcpForbidden));
      personalTask = true;
    }
  }
  const callerIsPersonal =
    callerThreadId === undefined ||
    (yield* teamService.isActorPersonalThread(actor, callerThreadId));
  if (!callerIsPersonal && (hasPersonalTarget || personalTask))
    return yield* forbiddenFailure(
      "Shared Personal Team agents cannot access creator-private resources.",
    );
  if (name === "list_scheduled_tasks" && callerThreadId === undefined) {
    yield* assertPersonalTeamCreatorExecutionAllowed;
    personalTask = true;
  }
  if (
    callerIsPersonal &&
    (hasTarget ? personalTargets : personalTask || callerThreadId !== undefined)
  )
    return;
  if (
    PERSONAL_TEAM_AUTOMATION_TOOLS.has(name) ||
    (hasTarget &&
      [
        "t3_thread_launch",
        "create_threads",
        "t3_thread_send",
        "t3_thread_send_attachments",
      ].includes(name))
  )
    return yield* forbiddenFailure(
      "Personal Teams forbid automated cross-agent execution and shared schedules. Use human-approved notes.",
    );
  const invocation = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (
    Option.isSome(invocation) &&
    invocation.value.thread !== undefined &&
    (name === "t3_thread_launch" ||
      name === "create_threads" ||
      (params !== undefined &&
        "threadId" in params &&
        params.threadId !== undefined &&
        params.threadId !== invocation.value.thread.threadId))
  )
    return yield* forbiddenFailure(
      "Personal Team agents cannot send instructions to another agent. Leave a pending note for individual human approval.",
    );
  yield* assertPersonalTeamCreatorExecutionAllowed;
});

export const isPersonalTeamCreator = Effect.gen(function* () {
  const caller = yield* resolveTeamMcpCaller();
  const repository = yield* Effect.serviceOption(TeamRepository);
  if (Option.isNone(caller) || caller.value.memberId === null || Option.isNone(repository))
    return false;
  const team = yield* repository.value
    .getWorkspace()
    .pipe(Effect.mapError(() => forbiddenFailure("Cannot verify Personal Team identity.")));
  const member = yield* repository.value
    .getMemberById(caller.value.memberId)
    .pipe(Effect.mapError(() => forbiddenFailure("Cannot verify Personal Team identity.")));
  return (
    Option.isSome(team) &&
    team.value.teamType === "personal" &&
    Option.isSome(member) &&
    member.value.status === "active" &&
    member.value.teamId === team.value.id &&
    member.value.id === team.value.creatorMemberId
  );
});

export const textOnlyThreadIds = Effect.fn("TeamMcpAccess.textOnlyThreadIds")(function* (
  threadIds: ReadonlyArray<ThreadId>,
) {
  if (!(yield* isPersonalTeamHub)) return new Set<ThreadId>();
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return new Set(threadIds);
  return yield* caller.value.teamService.getThreadTextOnlyIdsForActor(
    caller.value.actor,
    threadIds,
  );
});

export const isThreadTextOnly = Effect.fn("TeamMcpAccess.isThreadTextOnly")(function* (
  threadId: ThreadId,
) {
  if (!(yield* isPersonalTeamHub)) return false;
  const caller = yield* resolveTeamMcpCaller();
  return (
    Option.isNone(caller) ||
    (yield* caller.value.teamService.isActorThreadTextOnly(caller.value.actor, threadId))
  );
});

export const assertPersonalTeamWriteAllowed = assertPersonalTeamCreatorExecutionAllowed;

export interface ResolvedTeamMcpCaller {
  readonly teamService: TeamService.TeamService["Service"];
  readonly actor: TeamService.TeamActor;
  readonly memberId: TeamMemberId | null;
  readonly teamAutomation: McpInvocationContext.McpTeamAutomationPrincipal | null;
  readonly callerThreadId: ThreadId | undefined;
}

const toMcpForbidden = (error: EnvironmentAuthorizationError) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: error.message,
  });

const forbiddenFailure = (message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message,
  });

const getRunnerTaskTeam = (taskId: ScheduledTaskId) =>
  Effect.serviceOption(TeamRepository).pipe(
    Effect.flatMap((repository) =>
      Option.isNone(repository)
        ? Effect.succeed(null)
        : repository.value
            .getRunnerTaskTeam(taskId)
            .pipe(
              Effect.mapError(() =>
                forbiddenFailure("Could not verify the scheduled task's team."),
              ),
            ),
    ),
  );

const assertTaskManagedHere = Effect.fn("TeamMcpAccess.assertTaskManagedHere")(function* (
  taskId: ScheduledTaskId,
) {
  if ((yield* getRunnerTaskTeam(taskId)) !== null) {
    return yield* forbiddenFailure("Manage this task on its team hub.");
  }
});

/**
 * Resolves the team member bound to the current MCP invocation when the server has an active team.
 * Returns `Option.none()` in personal mode (or when `TeamService` is not mounted).
 * Fails closed with `OrchestratorMcpFailure(forbidden)` whenever a team is configured and the caller
 * is not bound to an active team member.
 */
const resolveTeamMcpCaller = Effect.fn("TeamMcpAccess.resolveTeamMcpCaller")(function* () {
  const teamOption = yield* Effect.serviceOption(TeamService.TeamService);
  if (Option.isNone(teamOption)) {
    const repository = yield* Effect.serviceOption(TeamRepository);
    if (
      Option.isSome(repository) &&
      Option.isSome(
        yield* repository.value
          .getWorkspace()
          .pipe(Effect.mapError(() => forbiddenFailure("Cannot verify team authorization."))),
      )
    )
      return yield* forbiddenFailure("Team authorization service is unavailable.");
    return Option.none<ResolvedTeamMcpCaller>();
  }
  const teamService = teamOption.value;
  const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (!(yield* teamService.isTeamConfigured())) {
    const thread = Option.getOrUndefined(scopeOption)?.thread;
    if (thread?.actingMemberId !== undefined || thread?.teamAutomation !== undefined) {
      return yield* forbiddenFailure(
        "Team authorization is unavailable for this runner's MCP tools.",
      );
    }
    return Option.none<ResolvedTeamMcpCaller>();
  }
  if (Option.isNone(scopeOption)) {
    return yield* forbiddenFailure("Missing MCP invocation context for team authorization.");
  }
  const scope = scopeOption.value;
  if (scope.thread !== undefined && scope.thread !== null) {
    // Team agent tokens must carry either an immutable teamAutomation principal or actingMemberId.
    if (scope.thread.teamAutomation !== undefined) {
      const actor: TeamService.TeamActor = {
        kind: "team_automation",
        principal: scope.thread.teamAutomation,
      };
      yield* teamService.assertActorIsActiveMember(actor).pipe(Effect.mapError(toMcpForbidden));
      return Option.some<ResolvedTeamMcpCaller>({
        teamService,
        actor,
        memberId: null,
        teamAutomation: scope.thread.teamAutomation,
        callerThreadId: scope.thread.threadId,
      });
    }
    const memberId = scope.thread.actingMemberId;
    if (memberId === undefined) {
      return yield* forbiddenFailure("This agent MCP token is not bound to an active team member.");
    }
    const actor: TeamService.TeamActor = { kind: "member", memberId };
    yield* teamService.assertActorIsActiveMember(actor).pipe(Effect.mapError(toMcpForbidden));
    return Option.some<ResolvedTeamMcpCaller>({
      teamService,
      actor,
      memberId,
      teamAutomation: null,
      callerThreadId: scope.thread.threadId,
    });
  }
  if (scope.client !== undefined) {
    const memberId = yield* teamService.resolveMemberIdForSession(
      AuthSessionId.make(scope.client.sessionId),
    );
    if (Option.isNone(memberId)) {
      return yield* forbiddenFailure(
        "This MCP client session is not bound to an active team member.",
      );
    }
    const actor: TeamService.TeamActor = { kind: "member", memberId: memberId.value };
    yield* teamService.assertActorIsActiveMember(actor).pipe(Effect.mapError(toMcpForbidden));
    return Option.some<ResolvedTeamMcpCaller>({
      teamService,
      actor,
      memberId: memberId.value,
      teamAutomation: null,
      callerThreadId: undefined,
    });
  }
  return yield* forbiddenFailure("This MCP caller is not bound to an active team member.");
});

export const resolveTeamMcpPrincipal = Effect.fn("TeamMcpAccess.resolveTeamMcpPrincipal")(
  function* (): Effect.fn.Return<
    Option.Option<{
      readonly actingMemberId: TeamMemberId | null;
      readonly isTeamAutomation: boolean;
    }>,
    OrchestratorMcpFailure
  > {
    const callerOpt = yield* resolveTeamMcpCaller();
    if (Option.isNone(callerOpt)) return Option.none();
    return Option.some({
      actingMemberId: callerOpt.value.memberId,
      isTeamAutomation: callerOpt.value.teamAutomation !== null,
    });
  },
);

const canTeamMcpCallerUseMemberCodex = Effect.fn("TeamMcpAccess.canTeamMcpCallerUseMemberCodex")(
  function* (teamId: import("@t3tools/contracts/team").TeamId) {
    const codexOpt = yield* Effect.serviceOption(TeamMemberCodexService.TeamMemberCodexService);
    if (Option.isNone(codexOpt)) return false;
    const teamServiceOpt = yield* Effect.serviceOption(TeamService.TeamService);
    const isTeamServerConfigured = Option.isSome(teamServiceOpt)
      ? yield* teamServiceOpt.value.isTeamConfigured().pipe(Effect.orElseSucceed(() => false))
      : false;
    if (!isTeamServerConfigured) {
      // Local device host: allow only interactive local threads (never attached runner or automation turns).
      const context = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      const isRunnerTurn = yield* runnerMcpScope().pipe(
        Effect.map((scope) => scope !== null),
        Effect.orElseSucceed(() => true),
      );
      if (
        context?.thread?.actingMemberId != null ||
        context?.thread?.teamAutomation != null ||
        isRunnerTurn
      ) {
        return false;
      }
      const assetsRepoOpt = yield* Effect.serviceOption(TeamAssetsRepository.TeamAssetsRepository);
      if (Option.isNone(assetsRepoOpt)) return false;
      const bindingOpt = yield* assetsRepoOpt.value
        .getLocalBinding(teamId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (
        Option.isNone(bindingOpt) ||
        bindingOpt.value.teamType !== "professional" ||
        bindingOpt.value.allowMemberCodexLogin !== true
      ) {
        return false;
      }
      return yield* codexOpt.value
        .isLocalBindingCodexConnected(teamId)
        .pipe(Effect.orElseSucceed(() => false));
    }
    const teamRepoOpt = yield* Effect.serviceOption(TeamRepository);
    if (Option.isNone(teamRepoOpt)) return false;
    const workspaceOpt = yield* teamRepoOpt.value
      .getWorkspace()
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(workspaceOpt) || workspaceOpt.value.id !== teamId) return false;
    const codexSeatMode = resolveTeamCodexSeatMode(workspaceOpt.value);
    if (codexSeatMode === "disabled") return false;
    const callerOpt = yield* resolveTeamMcpCaller().pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(callerOpt)) return false;
    if (codexSeatMode === "shared") {
      if (callerOpt.value.teamAutomation === null && callerOpt.value.memberId === null) {
        return false;
      }
      return yield* codexOpt.value
        .isAutomationCodexConnected(teamId)
        .pipe(Effect.orElseSucceed(() => false));
    }
    if (callerOpt.value.teamAutomation !== null) {
      return yield* codexOpt.value
        .isAutomationCodexConnected(teamId)
        .pipe(Effect.orElseSucceed(() => false));
    }
    if (callerOpt.value.memberId === null) {
      return false;
    }
    return yield* codexOpt.value
      .isMemberCodexConnected(teamId, callerOpt.value.memberId)
      .pipe(Effect.orElseSucceed(() => false));
  },
);

const canTeamMcpCallerUseAntigravitySeat = Effect.fn(
  "TeamMcpAccess.canTeamMcpCallerUseAntigravitySeat",
)(function* (teamId: import("@t3tools/contracts/team").TeamId) {
  const seatOpt = yield* Effect.serviceOption(
    TeamAntigravitySeatService.TeamAntigravitySeatService,
  );
  if (Option.isNone(seatOpt)) return false;
  const teamServiceOpt = yield* Effect.serviceOption(TeamService.TeamService);
  const isTeamServerConfigured = Option.isSome(teamServiceOpt)
    ? yield* teamServiceOpt.value.isTeamConfigured().pipe(Effect.orElseSucceed(() => false))
    : false;
  if (!isTeamServerConfigured) {
    const context = Option.getOrUndefined(
      yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
    );
    const isRunnerTurn = yield* runnerMcpScope().pipe(
      Effect.map((scope) => scope !== null),
      Effect.orElseSucceed(() => true),
    );
    if (
      context?.thread?.actingMemberId != null ||
      context?.thread?.teamAutomation != null ||
      isRunnerTurn
    ) {
      return false;
    }
    const assetsRepoOpt = yield* Effect.serviceOption(TeamAssetsRepository.TeamAssetsRepository);
    if (Option.isNone(assetsRepoOpt)) return false;
    const bindingOpt = yield* assetsRepoOpt.value
      .getLocalBinding(teamId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (
      Option.isNone(bindingOpt) ||
      bindingOpt.value.teamType !== "professional" ||
      bindingOpt.value.antigravitySeatMode !== "per_member"
    ) {
      return false;
    }
    return yield* seatOpt.value
      .isLocalBindingAntigravityConnected(teamId)
      .pipe(Effect.orElseSucceed(() => false));
  }
  const teamRepoOpt = yield* Effect.serviceOption(TeamRepository);
  if (Option.isNone(teamRepoOpt)) return false;
  const workspaceOpt = yield* teamRepoOpt.value
    .getWorkspace()
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(workspaceOpt) || workspaceOpt.value.id !== teamId) return false;
  const seatMode = workspaceOpt.value.antigravitySeatMode ?? "disabled";
  if (seatMode === "disabled") return false;
  const callerOpt = yield* resolveTeamMcpCaller().pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(callerOpt)) return false;
  if (seatMode === "shared") {
    if (callerOpt.value.teamAutomation === null && callerOpt.value.memberId === null) {
      return false;
    }
    const shared = yield* seatOpt.value
      .getSharedAuthStatus({ teamId })
      .pipe(Effect.orElseSucceed(() => null));
    return shared?.connected === true;
  }
  if (callerOpt.value.teamAutomation !== null) {
    const shared = yield* seatOpt.value
      .getSharedAuthStatus({ teamId })
      .pipe(Effect.orElseSucceed(() => null));
    return shared?.connected === true;
  }
  if (callerOpt.value.memberId === null) return false;
  const memberAuth = yield* seatOpt.value
    .getMemberAuthStatus({ teamId, memberId: callerOpt.value.memberId })
    .pipe(Effect.orElseSucceed(() => null));
  return memberAuth?.connected === true;
});

export const filterTeamProvidersForMcpCaller = Effect.fn(
  "TeamMcpAccess.filterTeamProvidersForMcpCaller",
)(function* <
  T extends {
    readonly instanceId: import("@t3tools/contracts/providerInstance").ProviderInstanceId;
  },
>(
  teamId: import("@t3tools/contracts/team").TeamId,
  providers: ReadonlyArray<T>,
): Effect.fn.Return<ReadonlyArray<T>> {
  let result = providers;
  const hasMemberCodex = result.some((provider) =>
    isTeamMemberCodexInstanceId(provider.instanceId, teamId),
  );
  if (hasMemberCodex) {
    const allowed = yield* canTeamMcpCallerUseMemberCodex(teamId);
    if (!allowed) {
      result = result.filter(
        (provider) => !isTeamMemberCodexInstanceId(provider.instanceId, teamId),
      );
    }
  }
  const hasAntigravitySeat = result.some((provider) =>
    isTeamAntigravitySeatInstanceId(provider.instanceId, teamId),
  );
  if (hasAntigravitySeat) {
    const allowed = yield* canTeamMcpCallerUseAntigravitySeat(teamId);
    if (!allowed) {
      result = result.filter(
        (provider) => !isTeamAntigravitySeatInstanceId(provider.instanceId, teamId),
      );
    }
  }
  return result;
});

const runnerMcpScope = Effect.fn("TeamMcpAccess.runnerMcpScope")(function* () {
  const context = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const caller = context?.thread;
  if (caller?.actingMemberId === undefined && caller?.teamAutomation === undefined) return null;
  const store = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore),
  );
  if (store === undefined) return null;
  const plan = RunnerBinding.activeRunnerTurn(store, caller.threadId);
  if (plan === undefined) return null;
  if (
    context?.environmentId !== plan.environmentId ||
    (plan.authorKind === "member"
      ? caller.actingMemberId !== plan.authorMemberId
      : caller.teamAutomation?.taskId !== plan.request.taskId ||
        caller.teamAutomation.teamId !== plan.teamId ||
        caller.teamAutomation.mcpAccessLevel !== plan.mcpAccessLevel)
  )
    return yield* forbiddenFailure("The MCP credential does not match the scheduled turn.");
  const installed = yield* RunnerBinding.readRunnerBinding(store).pipe(
    Effect.mapError(() => forbiddenFailure("The team runner binding is unavailable.")),
  );
  if (
    Option.isNone(installed) ||
    installed.value.teamId !== plan.teamId ||
    installed.value.teamServerUrl !== plan.teamServerUrl
  ) {
    return yield* forbiddenFailure("The team runner binding is unavailable.");
  }
  return {
    callerThreadId: caller.threadId,
    minimalProjectId:
      plan.authorKind === "team_automation" && plan.mcpAccessLevel === "minimal"
        ? Option.some(plan.request.projectId)
        : Option.none<ProjectId>(),
    check: (operation?: RunnerBinding.RunnerMcpOperation) =>
      RunnerBinding.validatePreparedRunnerTurn(
        installed.value,
        plan,
        operation === undefined ? undefined : { mcp: operation },
      ),
    readSnoozes: (threadIds?: ReadonlyArray<ThreadId>) =>
      RunnerBinding.readRunnerSnoozes(installed.value, plan, threadIds).pipe(
        Effect.mapError(() =>
          forbiddenFailure("The team hub denied this scheduled-turn MCP request."),
        ),
      ),
  };
});

const assertRunnerMcpOperation = (permitted: Effect.Effect<boolean>) =>
  permitted.pipe(
    Effect.flatMap((allowed) =>
      allowed
        ? Effect.void
        : Effect.fail(forbiddenFailure("The team hub denied this scheduled-turn MCP request.")),
    ),
  );

export const assertActiveMemberIfTeamConfigured = Effect.gen(function* () {
  const runner = yield* runnerMcpScope();
  if (runner !== null) return yield* assertRunnerMcpOperation(runner.check());
  yield* resolveTeamMcpCaller();
});

export const assertCanAccessCallerThread = Effect.fn("TeamMcpAccess.assertCanAccessCallerThread")(
  function* (mode: "read" | "write") {
    const runner = yield* runnerMcpScope();
    if (runner !== null) {
      return yield* assertRunnerMcpOperation(
        runner.check({
          _tag: mode === "read" ? "readThread" : "postThread",
          threadId: runner.callerThreadId,
        }),
      );
    }
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller) || caller.value.callerThreadId === undefined) return;
    const { teamService, actor, callerThreadId } = caller.value;
    if (mode === "read") {
      yield* teamService
        .assertActorCanReadThread(actor, callerThreadId)
        .pipe(Effect.mapError(toMcpForbidden));
    } else {
      yield* teamService
        .assertActorCanPostInThread(actor, callerThreadId)
        .pipe(Effect.mapError(toMcpForbidden));
      yield* teamService
        .assertActorCanExecuteOnThreadEnvironment(actor, callerThreadId)
        .pipe(Effect.mapError(toMcpForbidden));
    }
  },
);

const assertPersonalSharedThreadReadable = Effect.fn(
  "TeamMcpAccess.assertPersonalSharedThreadReadable",
)(function* (threadId: ThreadId, caller: ResolvedTeamMcpCaller) {
  if (!(yield* isPersonalTeamHub)) return;
  if (yield* caller.teamService.isActorPersonalThread(caller.actor, threadId)) {
    if (
      caller.callerThreadId !== undefined &&
      !(yield* caller.teamService.isActorPersonalThread(caller.actor, caller.callerThreadId))
    )
      return yield* forbiddenFailure(
        "Shared Personal Team agents cannot read creator-private threads.",
      );
    return;
  }
  if (caller.memberId === null)
    return yield* forbiddenFailure(
      "Personal Team context reads require an individual member account.",
    );
  const repositoryOption = yield* Effect.serviceOption(TeamRepository);
  if (Option.isNone(repositoryOption))
    return yield* forbiddenFailure("Personal Team authorization is unavailable.");
  const repository = repositoryOption.value;
  const member = yield* repository
    .getMemberById(caller.memberId)
    .pipe(Effect.mapError(() => forbiddenFailure("Could not verify shared View membership.")));
  const attribution = yield* repository
    .getThreadAttribution(threadId)
    .pipe(Effect.mapError(() => forbiddenFailure("Could not verify thread sharing.")));
  if (Option.isNone(member) || Option.isNone(attribution))
    return yield* forbiddenFailure("Only explicitly shared Personal Team histories are readable.");
  const view = yield* repository
    .getViewById(attribution.value.viewId)
    .pipe(Effect.mapError(() => forbiddenFailure("Could not verify shared View permissions.")));
  if (Option.isNone(view) || !canMemberReadTeamView(member.value, view.value, "personal"))
    return yield* forbiddenFailure("This Personal Team history is outside your readable Views.");
});

export const assertCanReadThread = Effect.fn("TeamMcpAccess.assertCanReadThread")(function* (
  threadId: ThreadId,
) {
  const runner = yield* runnerMcpScope();
  if (runner !== null)
    return yield* assertRunnerMcpOperation(runner.check({ _tag: "readThread", threadId }));
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return;
  yield* assertPersonalSharedThreadReadable(threadId, caller.value);
  yield* caller.value.teamService
    .assertActorCanReadThread(caller.value.actor, threadId)
    .pipe(Effect.mapError(toMcpForbidden));
});

export const filterReadableThreadIds = Effect.fn("TeamMcpAccess.filterReadableThreadIds")(
  function* (threadIds: ReadonlyArray<ThreadId>) {
    const runner = yield* runnerMcpScope();
    if (runner !== null)
      return new Set(
        yield* Effect.filter(threadIds, (threadId) =>
          runner.check({ _tag: "readThread", threadId }),
        ),
      );
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) {
      return new Set<ThreadId>(threadIds) as ReadonlySet<ThreadId>;
    }
    const readable = yield* caller.value.teamService.filterReadableThreadIdsForActor(
      caller.value.actor,
      threadIds,
    );
    if (!(yield* isPersonalTeamHub)) return readable;
    return new Set(
      yield* Effect.filter([...readable], (threadId) =>
        assertPersonalSharedThreadReadable(threadId, caller.value).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    );
  },
);

export const assertCanPostInThread = Effect.fn("TeamMcpAccess.assertCanPostInThread")(function* (
  threadId: ThreadId,
) {
  const runner = yield* runnerMcpScope();
  if (runner !== null)
    return yield* assertRunnerMcpOperation(runner.check({ _tag: "postThread", threadId }));
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return;
  yield* caller.value.teamService
    .assertActorCanPostInThread(caller.value.actor, threadId)
    .pipe(Effect.mapError(toMcpForbidden));
  yield* caller.value.teamService
    .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
    .pipe(Effect.mapError(toMcpForbidden));
});

export const assertCanAccessEnvironment = Effect.fn("TeamMcpAccess.assertCanAccessEnvironment")(
  function* (environmentId: EnvironmentId) {
    const runner = yield* runnerMcpScope();
    if (runner !== null)
      return yield* assertRunnerMcpOperation(runner.check({ _tag: "environment", environmentId }));
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanAccessEnvironment(caller.value.actor, environmentId)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const filterAccessibleEnvironmentIds = Effect.fn(
  "TeamMcpAccess.filterAccessibleEnvironmentIds",
)(function* (environmentIds: ReadonlyArray<EnvironmentId>) {
  const runner = yield* runnerMcpScope();
  if (runner !== null)
    return new Set(
      yield* Effect.filter(environmentIds, (environmentId) =>
        runner.check({ _tag: "environment", environmentId }),
      ),
    );
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) {
    return new Set<EnvironmentId>(environmentIds) as ReadonlySet<EnvironmentId>;
  }
  return yield* caller.value.teamService.filterAccessibleEnvironmentIdsForActor(
    caller.value.actor,
    environmentIds,
  );
});

export const getMinimalAutomationProjectId = Effect.fn(
  "TeamMcpAccess.getMinimalAutomationProjectId",
)(function* () {
  const runner = yield* runnerMcpScope();
  if (runner !== null) {
    yield* assertRunnerMcpOperation(runner.check());
    return runner.minimalProjectId;
  }
  const caller = yield* resolveTeamMcpCaller();
  if (
    Option.isSome(caller) &&
    caller.value.teamAutomation !== null &&
    caller.value.teamAutomation.mcpAccessLevel === "minimal"
  ) {
    return Option.some(caller.value.teamAutomation.projectId);
  }
  return Option.none<ProjectId>();
});

export const filterReadableProjectIds = Effect.fn("TeamMcpAccess.filterReadableProjectIds")(
  function* (projectIds: ReadonlyArray<ProjectId>) {
    if (!(yield* isPersonalTeamHub)) return new Set(projectIds);
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return new Set<ProjectId>();
    const { teamService, actor, callerThreadId } = caller.value;
    const readable = yield* teamService.filterReadableProjectIdsForActor(actor, projectIds);
    if (
      callerThreadId === undefined ||
      (yield* teamService.isActorPersonalThread(actor, callerThreadId))
    )
      return readable;
    const repositoryOption = yield* Effect.serviceOption(TeamRepository);
    if (Option.isNone(repositoryOption))
      return yield* forbiddenFailure("Cannot verify project sharing.");
    const repository = repositoryOption.value;
    const workspace = yield* repository
      .getWorkspace()
      .pipe(Effect.mapError(() => forbiddenFailure("Cannot verify project sharing.")));
    if (Option.isNone(workspace)) return new Set<ProjectId>();
    const assigned = new Set(
      (yield* repository
        .listProjectAssignments(workspace.value.id)
        .pipe(Effect.mapError(() => forbiddenFailure("Cannot verify project sharing.")))).map(
        (row) => row.projectId,
      ),
    );
    return new Set(projectIds.filter((id) => readable.has(id) && assigned.has(id)));
  },
);

export const assertCanAccessProject = Effect.fn("TeamMcpAccess.assertCanAccessProject")(function* (
  projectId: ProjectId,
) {
  if (yield* isPersonalTeamHub) {
    if (!(yield* filterReadableProjectIds([projectId])).has(projectId))
      return yield* forbiddenFailure(
        "This project is outside your readable Personal Team context.",
      );
  }
  const scopedProjectId = yield* getMinimalAutomationProjectId();
  if (Option.isSome(scopedProjectId) && scopedProjectId.value !== projectId) {
    return yield* forbiddenFailure(
      "Minimal team automations can only access their configured project.",
    );
  }
});

export const assertCanUseScratchProject = Effect.fn("TeamMcpAccess.assertCanUseScratchProject")(
  function* () {
    const scopedProjectId = yield* getMinimalAutomationProjectId();
    if (Option.isSome(scopedProjectId)) {
      return yield* forbiddenFailure(
        "Minimal team automations cannot launch threads in the Scratch project.",
      );
    }
  },
);

export const canSteerActiveTurn = Effect.fn("TeamMcpAccess.canSteerActiveTurn")(function* (
  threadId: ThreadId,
) {
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return true;
  return yield* caller.value.teamService.canActorSteerActiveTurn(caller.value.actor, threadId);
});

export const assertCanSteerActiveTurn = Effect.fn("TeamMcpAccess.assertCanSteerActiveTurn")(
  function* (threadId: ThreadId) {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
      .pipe(Effect.mapError(toMcpForbidden));
    yield* caller.value.teamService
      .assertActorCanSteerActiveTurn(caller.value.actor, threadId)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const assertCanPromoteQueuedRun = Effect.fn("TeamMcpAccess.assertCanPromoteQueuedRun")(
  function* (threadId: ThreadId, targetRunId?: string | null) {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
      .pipe(Effect.mapError(toMcpForbidden));
    yield* caller.value.teamService
      .assertActorCanPromoteQueuedRun(caller.value.actor, threadId, targetRunId)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const assertCanInterruptThread = Effect.fn("TeamMcpAccess.assertCanInterruptThread")(
  function* (threadId: ThreadId, runId?: string | null) {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
      .pipe(Effect.mapError(toMcpForbidden));
    yield* caller.value.teamService
      .assertActorCanInterruptThread(caller.value.actor, threadId, runId)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const assertCanRespondToRuntimeRequest = Effect.fn(
  "TeamMcpAccess.assertCanRespondToRuntimeRequest",
)(function* (threadId: ThreadId, runId?: string | null) {
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return;
  yield* caller.value.teamService
    .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
    .pipe(Effect.mapError(toMcpForbidden));
  yield* caller.value.teamService
    .assertActorCanRespondToRuntimeRequest(caller.value.actor, threadId, runId)
    .pipe(Effect.mapError(toMcpForbidden));
});

export const assertCanManageQueuedRun = Effect.fn("TeamMcpAccess.assertCanManageQueuedRun")(
  function* (threadId: ThreadId, runId: string, action?: "edit" | "cancel" | "reorder") {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanExecuteOnThreadEnvironment(caller.value.actor, threadId)
      .pipe(Effect.mapError(toMcpForbidden));
    yield* caller.value.teamService
      .assertActorCanManageQueuedRun(caller.value.actor, threadId, runId, action)
      .pipe(Effect.mapError(toMcpForbidden));
    if (
      (action === undefined || action === "edit") &&
      typeof caller.value.teamService.assertActorQueuedRunNotLockedForEditByOther === "function"
    ) {
      yield* caller.value.teamService
        .assertActorQueuedRunNotLockedForEditByOther(caller.value.actor, threadId, runId)
        .pipe(Effect.mapError(toMcpForbidden));
    }
  },
);

export const clearQueuedRunEditLock = Effect.fn("TeamMcpAccess.clearQueuedRunEditLock")(function* (
  threadId: ThreadId,
  runId?: string | null,
) {
  const teamServiceOption = yield* Effect.serviceOption(TeamService.TeamService);
  if (
    Option.isNone(teamServiceOption) ||
    typeof teamServiceOption.value.clearQueuedRunEditLock !== "function"
  ) {
    return;
  }
  yield* teamServiceOption.value
    .clearQueuedRunEditLock({
      threadId,
      ...(runId !== undefined ? { runId } : {}),
    })
    .pipe(Effect.ignore);
});

export const withQueuedRunEditLockGuard = Effect.fn("TeamMcpAccess.withQueuedRunEditLockGuard")(
  function* <A, E, R>(threadId: ThreadId, runId: string, effect: Effect.Effect<A, E, R>) {
    const caller = yield* resolveTeamMcpCaller();
    if (
      Option.isNone(caller) ||
      typeof caller.value.teamService.withQueuedRunEditLockGuard !== "function"
    ) {
      return yield* effect;
    }
    return yield* caller.value.teamService
      .withQueuedRunEditLockGuard({
        actor: caller.value.actor,
        threadId,
        runId,
        effect,
      })
      .pipe(
        Effect.mapError((error) =>
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "EnvironmentAuthorizationError"
            ? toMcpForbidden(error as EnvironmentAuthorizationError)
            : (error as E),
        ),
      );
  },
);

export const assertCanUseWorkflows = Effect.fn("TeamMcpAccess.assertCanUseWorkflows")(function* () {
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return;
  yield* caller.value.teamService
    .assertActorCanUseWorkflows(caller.value.actor)
    .pipe(Effect.mapError(toMcpForbidden));
});

export const assertCanUseScheduledTasks = Effect.fn("TeamMcpAccess.assertCanUseScheduledTasks")(
  function* () {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanUseScheduledTasks(caller.value.actor)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const filterReadableScheduledTasks = Effect.fn("TeamMcpAccess.filterReadableScheduledTasks")(
  function* (tasks: ReadonlyArray<ScheduledTask>) {
    const caller = yield* resolveTeamMcpCaller();
    const localTasks = yield* Effect.filter(tasks, (task) =>
      getRunnerTaskTeam(task.id).pipe(Effect.map((teamId) => teamId === null)),
    );
    if (Option.isNone(caller)) return localTasks;
    return yield* caller.value.teamService.filterReadableScheduledTasksForActor(
      caller.value.actor,
      localTasks,
    );
  },
);

export const authorizeScheduledTaskUpsert = Effect.fn("TeamMcpAccess.authorizeScheduledTaskUpsert")(
  function* (args: {
    readonly input: ScheduledTaskUpsertInput;
    readonly existingTask: ScheduledTask | null;
  }) {
    const taskId = args.existingTask?.id ?? args.input.id;
    if (taskId !== undefined) yield* assertTaskManagedHere(taskId);
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) {
      return Option.none<{
        readonly teamService: TeamService.TeamService["Service"];
        readonly meta: TeamService.AuthorizedTeamScheduledTaskUpsert;
      }>();
    }
    const meta = yield* caller.value.teamService
      .authorizeScheduledTaskUpsertForActor({
        actor: caller.value.actor,
        input: args.input,
        existingTask: args.existingTask,
      })
      .pipe(Effect.mapError(toMcpForbidden));
    if (Option.isNone(meta)) {
      return Option.none<{
        readonly teamService: TeamService.TeamService["Service"];
        readonly meta: TeamService.AuthorizedTeamScheduledTaskUpsert;
      }>();
    }
    return Option.some({
      teamService: caller.value.teamService,
      meta: meta.value,
    });
  },
);

export const assertCanMutateScheduledTask = Effect.fn("TeamMcpAccess.assertCanMutateScheduledTask")(
  function* (
    taskId: ScheduledTaskId,
    boundThreadId?: ThreadId | null,
    options?: Parameters<
      TeamService.TeamService["Service"]["assertActorCanMutateScheduledTask"]
    >[3],
  ) {
    yield* assertTaskManagedHere(taskId);
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .assertActorCanMutateScheduledTask(caller.value.actor, taskId, boundThreadId, options)
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const assertIsAdmin = Effect.fn("TeamMcpAccess.assertIsAdmin")(function* (
  message?: string,
  requiredPermission?: string,
) {
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return;
  if (
    requiredPermission === "team:environment:settings" &&
    (yield* isPersonalTeamHub) &&
    caller.value.callerThreadId !== undefined &&
    !(yield* caller.value.teamService.isActorPersonalThread(
      caller.value.actor,
      caller.value.callerThreadId,
    ))
  )
    return yield* forbiddenFailure(
      "Personal Team environment changes require a creator-private calling context.",
    );
  yield* caller.value.teamService
    .assertActorIsAdmin(caller.value.actor, message, requiredPermission)
    .pipe(Effect.mapError(toMcpForbidden));
});

/**
 * Authorizes creating a child/spawned thread via MCP and computes the narrowest View
 * (`sourceThreadId` or calling thread's View when present; default View otherwise) so an agent
 * can never widen visibility by spawning a thread.
 */
export const authorizeChildThreadCreation = Effect.fn("TeamMcpAccess.authorizeChildThreadCreation")(
  function* (input?: {
    readonly sourceThreadId?: ThreadId;
    readonly viewId?: TeamViewId;
    readonly locked?: boolean;
    readonly projectId?: ProjectId;
  }) {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) {
      return Option.none<{
        readonly teamService: TeamService.TeamService["Service"];
        readonly memberId: TeamMemberId | null;
        readonly teamAutomation: McpInvocationContext.McpTeamAutomationPrincipal | null;
        readonly inheritedViewId: TeamViewId | undefined;
      }>();
    }
    const { teamService, actor, memberId, teamAutomation, callerThreadId } = caller.value;
    const parentThreadId = input?.sourceThreadId ?? callerThreadId;
    if (
      (yield* isPersonalTeamHub) &&
      ((parentThreadId !== undefined &&
        !(yield* teamService.isActorPersonalThread(actor, parentThreadId))) ||
        (input?.projectId !== undefined &&
          !(yield* teamService.isActorPersonalProject(actor, input.projectId))))
    )
      return yield* forbiddenFailure(
        "Personal agents cannot launch threads into shared team projects.",
      );
    let inheritedViewId = input?.viewId;
    if (inheritedViewId === undefined && parentThreadId !== undefined) {
      yield* teamService
        .assertActorCanReadThread(actor, parentThreadId)
        .pipe(Effect.mapError(toMcpForbidden));
      const parentAttr = yield* teamService.getThreadAttribution(parentThreadId);
      if (Option.isSome(parentAttr)) {
        inheritedViewId = parentAttr.value.viewId;
      }
    }
    if (teamAutomation !== null && teamAutomation.mcpAccessLevel === "minimal") {
      if (inheritedViewId === undefined) {
        inheritedViewId = teamAutomation.viewId;
      }
    }
    if (inheritedViewId === undefined && input?.projectId !== undefined) {
      const repositoryOption = yield* Effect.serviceOption(TeamRepository);
      if (Option.isSome(repositoryOption)) {
        const assignment = yield* repositoryOption.value
          .getProjectAssignment(input.projectId)
          .pipe(
            Effect.mapError(() =>
              forbiddenFailure("Could not verify team project view permissions."),
            ),
          );
        if (Option.isSome(assignment) && assignment.value.defaultViewId !== null) {
          inheritedViewId = assignment.value.defaultViewId;
        }
      }
    }
    const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isSome(scopeOption)) {
      yield* teamService
        .assertActorCanAccessEnvironment(actor, scopeOption.value.environmentId)
        .pipe(Effect.mapError(toMcpForbidden));
    }
    yield* teamService
      .assertActorCanCreateThreadInView({
        actor,
        ...(inheritedViewId !== undefined ? { viewId: inheritedViewId } : {}),
        ...(input?.locked !== undefined ? { locked: input.locked } : {}),
        ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
      })
      .pipe(Effect.mapError(toMcpForbidden));
    return Option.some({
      teamService,
      memberId,
      teamAutomation,
      inheritedViewId,
    });
  },
);

export const canUseWorkflows = Effect.fn("TeamMcpAccess.canUseWorkflows")(function* () {
  const callerResult = yield* Effect.result(resolveTeamMcpCaller());
  // Fail closed when a team is configured and the caller is unbound/revoked; allow personal mode.
  if (callerResult._tag === "Failure") return false;
  const caller = callerResult.success;
  if (Option.isNone(caller)) return true;
  return yield* caller.value.teamService.assertActorCanUseWorkflows(caller.value.actor).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

export const recordTurnAuthoredByCaller = Effect.fn("TeamMcpAccess.recordTurnAuthoredByCaller")(
  function* (input: { readonly threadId: ThreadId; readonly turnId: string }) {
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return;
    if (caller.value.teamAutomation !== null) {
      yield* caller.value.teamService
        .requireTeamAutomationTurn({
          threadId: input.threadId,
          turnId: input.turnId,
          principal: caller.value.teamAutomation,
        })
        .pipe(Effect.mapError(toMcpForbidden));
      return;
    }
    if (caller.value.memberId === null) {
      return yield* forbiddenFailure("This MCP caller is not bound to an active team member.");
    }
    yield* caller.value.teamService
      .requireTurnAuthoredByMember({
        memberId: caller.value.memberId,
        threadId: input.threadId,
        turnId: input.turnId,
      })
      .pipe(Effect.mapError(toMcpForbidden));
  },
);

export const notifyTurnInterruptedByCaller = Effect.fn(
  "TeamMcpAccess.notifyTurnInterruptedByCaller",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId?: string | null;
  readonly reason: TeamService.TeamTurnInterruptEvent["reason"];
}) {
  const caller = yield* resolveTeamMcpCaller().pipe(
    Effect.orElseSucceed(() => Option.none<ResolvedTeamMcpCaller>()),
  );
  if (Option.isNone(caller)) return;
  yield* caller.value.teamService.notifyTurnInterrupted({
    actor: caller.value.actor,
    threadId: input.threadId,
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    reason: input.reason,
  });
});

export const notifyQueuedMessageByCaller = Effect.fn("TeamMcpAccess.notifyQueuedMessageByCaller")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly queuedRunId: string;
    readonly commandId?: string | null;
    readonly activeRunId?: string | null;
    readonly messageText?: string | null;
  }) {
    const caller = yield* resolveTeamMcpCaller().pipe(
      Effect.orElseSucceed(() => Option.none<ResolvedTeamMcpCaller>()),
    );
    if (Option.isNone(caller)) return;
    yield* caller.value.teamService
      .notifyQueuedMessage({
        actor: caller.value.actor,
        threadId: input.threadId,
        queuedRunId: input.queuedRunId,
        ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
        ...(input.activeRunId !== undefined ? { activeRunId: input.activeRunId } : {}),
        ...(input.messageText !== undefined ? { messageText: input.messageText } : {}),
      })
      .pipe(Effect.asVoid);
  },
);

export const loadThreadSnoozes = Effect.fn("TeamMcpAccess.loadThreadSnoozes")(function* (
  threadIds?: ReadonlyArray<ThreadId>,
) {
  const runner = yield* runnerMcpScope();
  if (runner !== null) return yield* runner.readSnoozes(threadIds);
  const caller = yield* resolveTeamMcpCaller();
  return Option.isNone(caller)
    ? null
    : yield* caller.value.teamService.listActorThreadSnoozes(caller.value.actor, threadIds);
});

export const settlementPinCleanup = Effect.fn("TeamMcpAccess.settlementPinCleanup")(function* (
  threadId: ThreadId,
) {
  if ((yield* runnerMcpScope()) !== null) return Effect.void;
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return Effect.void;
  return caller.value.teamService
    .clearActorThreadPinAfterSettlement(caller.value.actor, threadId)
    .pipe(Effect.ignoreCause({ log: true }));
});

export const loadThreadPins = Effect.fn("TeamMcpAccess.loadThreadPins")(function* (
  threadIds?: ReadonlyArray<ThreadId>,
) {
  const runner = yield* runnerMcpScope();
  if (runner !== null) return [];
  const caller = yield* resolveTeamMcpCaller();
  return Option.isNone(caller)
    ? null
    : yield* caller.value.teamService.listActorThreadPins(caller.value.actor, threadIds);
});

export const loadThreadVisits = Effect.fn("TeamMcpAccess.loadThreadVisits")(function* (
  threadIds?: ReadonlyArray<ThreadId>,
) {
  const runner = yield* runnerMcpScope();
  if (runner !== null) return null;
  const caller = yield* resolveTeamMcpCaller();
  return Option.isNone(caller)
    ? null
    : yield* caller.value.teamService.listActorThreadVisits(caller.value.actor, threadIds);
});

export const interceptThreadSnooze = Effect.fn("TeamMcpAccess.interceptThreadSnooze")(function* (
  command: OrchestrationV2Command,
  options?: {
    readonly loadLatestRunCompletedAt?: () => Effect.Effect<DateTime.Utc | null>;
  },
) {
  if (
    command.type === "thread.pin" ||
    command.type === "thread.unpin" ||
    command.type === "thread.pin.reorder"
  ) {
    const runner = yield* runnerMcpScope();
    if (runner !== null)
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Pinning requires a member session.",
      });
    const caller = yield* resolveTeamMcpCaller();
    if (Option.isNone(caller)) return false;
    yield* caller.value.teamService
      .updateActorThreadPin({
        actor: caller.value.actor,
        threadId: command.threadId,
        action:
          command.type === "thread.pin"
            ? "pin"
            : command.type === "thread.unpin"
              ? "unpin"
              : "reorder",
        ...("orderKey" in command && command.orderKey !== undefined
          ? { orderKey: command.orderKey }
          : {}),
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
        ),
      );
    return true;
  }
  if (
    command.type !== "thread.snooze" &&
    command.type !== "thread.unsnooze" &&
    command.type !== "thread.mark-unread"
  )
    return false;
  const runner = yield* runnerMcpScope();
  if (runner !== null) {
    if (command.type === "thread.mark-unread") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Marking a thread unread requires a member session.",
      });
    }
    yield* assertRunnerMcpOperation(
      runner.check({
        _tag: "setSnooze",
        threadId: command.threadId,
        snoozedUntil:
          command.type === "thread.snooze" ? IsoDateTime.make(command.snoozedUntil) : null,
        expiredOnly: false,
      }),
    );
    return true;
  }
  const caller = yield* resolveTeamMcpCaller();
  if (Option.isNone(caller)) return false;
  if (command.type === "thread.mark-unread") {
    if (caller.value.memberId === null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Marking a thread unread requires a member session.",
      });
    }
    if (options?.loadLatestRunCompletedAt === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Could not resolve thread state to mark unread.",
      });
    }
    const latestRunCompletedAt = yield* options.loadLatestRunCompletedAt();
    yield* caller.value.teamService
      .markActorThreadUnread({
        actor: caller.value.actor,
        threadId: command.threadId,
        latestRunCompletedAt,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.code === "invalid_input" ? "invalid_request" : "capability_denied",
              message: error.message,
            }),
        ),
      );
    yield* caller.value.teamService
      .updateActorThreadSnooze({
        actor: caller.value.actor,
        threadId: command.threadId,
        snoozedUntil: null,
        expiredOnly: true,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.code === "invalid_input" ? "invalid_request" : "capability_denied",
              message: error.message,
            }),
        ),
      );
    return true;
  }
  yield* caller.value.teamService
    .updateActorThreadSnooze({
      actor: caller.value.actor,
      threadId: command.threadId,
      snoozedUntil: command.type === "thread.snooze" ? command.snoozedUntil : null,
      expiredOnly: false,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: error.code === "invalid_input" ? "invalid_request" : "capability_denied",
            message: error.message,
          }),
      ),
    );
  return true;
});
