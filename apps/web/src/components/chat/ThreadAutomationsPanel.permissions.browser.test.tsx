import {
  EnvironmentId,
  ThreadId,
  ScheduledTaskId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamPseudo,
  type ScheduledTask,
} from "@t3tools/contracts";
import { EMPTY_TEAM_ENVIRONMENT_STATE } from "@t3tools/client-runtime/team";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  run: vi.fn(),
  query: vi.fn(),
  personal: null as "creator" | "colleague" | null,
  assigned: false,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => {
    state.query();
    return { data: { tasks: [task] }, error: null };
  }) as never,
}));
vi.mock(import("../../state/team"), async (importOriginal) => ({
  ...(await importOriginal()),
  useTeamStatesByEnvironment: () => new Map(),
  useTeamEnvironmentState: () =>
    state.personal === null
      ? EMPTY_TEAM_ENVIRONMENT_STATE
      : {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          singleAccountMode: true,
          team: {
            id: TeamId.make("team"),
            name: "Personal host",
            teamType: "personal" as const,
            creatorMemberId: TeamMemberId.make("creator"),
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
          currentMember: {
            id: TeamMemberId.make(state.personal),
            teamId: TeamId.make("team"),
            pseudo: state.personal as TeamPseudo,
            role: "owner" as const,
            status: "active" as const,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
          attributionByThreadId: state.assigned
            ? new Map([
                [
                  threadId,
                  {
                    threadId,
                    teamId: TeamId.make("team"),
                    creatorMemberId: TeamMemberId.make("creator"),
                    creatorPseudo: "creator" as TeamPseudo,
                    viewId: TeamViewId.make("default"),
                    locked: false,
                    lockedByMemberId: null,
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              ])
            : new Map(),
        },
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.personal = null;
  state.assigned = false;
  state.query.mockClear();
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { renderPanel, byLabel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("rejects a retained toggle after task permission is revoked", async () => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  await renderPanel();
  state.allowed = false;
  await act(async () => byLabel("Pause Daily review").click());
  expect(state.toggle).not.toHaveBeenCalled();

  state.allowed = true;
  await act(async () => byLabel("Pause Daily review").click());
  expect(state.toggle).toHaveBeenCalledOnce();
});

it.each([
  { member: "colleague" as const, assigned: true, queries: false },
  { member: "creator" as const, assigned: true, queries: false },
  { member: "creator" as const, assigned: false, queries: true },
])(
  "queries Personal host automations only for private creator threads ($member, assigned=$assigned)",
  async ({ member, assigned, queries }) => {
    await using fixture = await setup();
    state.personal = member;
    state.assigned = assigned;
    await fixture.renderPanel();
    if (queries) expect(state.query).toHaveBeenCalled();
    else expect(state.query).not.toHaveBeenCalled();
  },
);
