import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamMemberId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as TeamService from "../team/TeamService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect.each([true, false])(
  "MCP disable-only requests use the pause path with omitted tool fields (enabled=%s)",
  (enabled) =>
    Effect.gen(function* () {
      const { schedules, id } = yield* fixture;
      if (!enabled) yield* schedules.setEnabled({ id, enabled: false });
      const pauseOnly = {
        ...schedules,
        upsert: () => Effect.die("A disable-only request must not edit the task."),
      };
      yield* Mcp.OrchestratorMcpService.pipe(
        Effect.flatMap((mcp) =>
          mcp.updateScheduledTask(client, {
            scheduledTaskId: id,
            enabled: false,
            prompt: undefined,
            title: undefined,
            schedule: undefined,
            freshSession: undefined,
            bindToCurrentThread: undefined,
          }),
        ),
        Effect.provide(Mcp.layer),
        Effect.provideService(Schedules.ScheduledTaskService, pauseOnly),
        Effect.provideService(McpInvocationContext.McpInvocationContext, client),
        Effect.provide(
          Layer.mock(TeamService.TeamService)({
            isTeamConfigured: () => Effect.succeed(true),
            resolveMemberIdForSession: () =>
              Effect.sync(() => Option.some(TeamMemberId.make("modo"))),
            assertActorIsActiveMember: () => Effect.void,
            assertActorCanMutateScheduledTask: (_actor, _taskId, _threadId, options) =>
              Effect.sync(() => expect(options?.action).toBe("pause")),
          }),
        ),
      );
      expect((yield* schedules.list()).tasks[0]?.enabled).toBe(false);
    }).pipe(Effect.provide(layerCore)),
);

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, {
          scheduledTaskId: id,
          enabled: false,
          prompt: undefined,
          title: undefined,
          schedule: undefined,
          freshSession: undefined,
          bindToCurrentThread: undefined,
        }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);
