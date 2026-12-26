import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  teamState: null as unknown,
  commandCalls: 0,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../state/team"), async (importOriginal) => ({
  ...(await importOriginal()),
  useTeamEnvironmentState: (() => state.teamState) as never,
  useTeamThreadLocation: (() =>
    state.teamState
      ? {
          teamState: state.teamState,
          teamEnvironmentId: "environment:local",
          threadId: "thread:test",
        }
      : null) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.commandResult = undefined;
  state.teamState = null;
  state.commandCalls = 0;
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

it("shows queued author pseudo and restricts Send now strictly to thread creator (hiding it for colleagues and owner/admin)", async () => {
  setup();
  const { applyTeamStreamEvent, EMPTY_TEAM_ENVIRONMENT_STATE } =
    await import("@t3tools/client-runtime/team");
  const { ALL_TEAM_ROLES, TeamId, TeamMemberId, TeamViewId } =
    await import("@t3tools/contracts/team");
  const teamId = TeamId.make("team:m4");
  const viewId = TeamViewId.make("view:default");
  const aliceId = TeamMemberId.make("member:alice");
  const bobId = TeamMemberId.make("member:bob");
  const team = {
    creatorMemberId: null,
    teamType: "professional" as const,
    id: teamId,
    name: "M4 Team",
    displayName: "M4 Team",
    defaultViewId: viewId,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const alice = {
    id: aliceId,
    teamId,
    pseudo: "alice" as never,
    role: "owner" as const,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const bob = {
    id: bobId,
    teamId,
    pseudo: "bob" as never,
    role: "regular" as const,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const makeTeamState = (currentMember: typeof alice | typeof bob) =>
    applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember,
        members: [alice, bob],
        views: [
          {
            id: viewId,
            teamId,
            name: "Default",
            description: null,
            isDefault: true,
            readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        invites: [],
        threadAttributions: [
          {
            threadId: ThreadId.make("thread:test"),
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run:queued",
            threadId: ThreadId.make("thread:test"),
            authorMemberId: aliceId,
            authorPseudo: alice.pseudo,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
        ],
      },
    });

  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Queued by owner on Bob's thread",
        attachments: [],
      },
    ],
  };

  // Alice (owner) viewing Bob's thread: sees author pseudo "alice", does NOT see "Send now"!
  state.teamState = makeTeamState(alice);
  const { createRef } = await import("react");
  const controlRef = createRef<import("./QueuedRunsControl").QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref: controlRef });

  await expect.element(screen.getByTestId("team-queued-author")).toHaveTextContent("alice");
  expect(screen.getByTestId("queued-send-now-button").query()).toBeNull();
  expect(controlRef.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  // Bob (thread creator) viewing Bob's thread: DOES see "Send now" AND author pseudo "alice"!
  state.teamState = makeTeamState(bob);
  await screen.rerender(<QueuedRunsControl {...baseProps} ref={controlRef} />);
  await expect.element(screen.getByTestId("team-queued-author")).toHaveTextContent("alice");
  await expect.element(screen.getByTestId("queued-send-now-button")).toBeVisible();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it("enforces queued edit/delete/send-now RBAC for regular, modo, and active turn author, and hides author when it matches thread creator", async () => {
  setup();
  const { applyTeamStreamEvent, EMPTY_TEAM_ENVIRONMENT_STATE } =
    await import("@t3tools/client-runtime/team");
  const { ALL_TEAM_ROLES, TeamId, TeamMemberId, TeamViewId } =
    await import("@t3tools/contracts/team");
  const teamId = TeamId.make("team:rbac");
  const viewId = TeamViewId.make("view:rbac");
  const bobId = TeamMemberId.make("member:bob-creator");
  const charlieId = TeamMemberId.make("member:charlie-modo");
  const eveId = TeamMemberId.make("member:eve-regular");
  const mkMember = (id: typeof bobId, pseudo: string, role: "regular" | "modo") => ({
    id,
    teamId,
    pseudo: pseudo as never,
    role,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const bob = mkMember(bobId, "bob", "regular");
  const charlie = mkMember(charlieId, "charlie", "modo");
  const eve = mkMember(eveId, "eve", "regular");
  const makeState = (currentMember: typeof bob) =>
    applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team: {
          creatorMemberId: null,
          teamType: "professional",
          id: teamId,
          name: "RBAC Team",
          defaultViewId: viewId,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        currentMember,
        members: [bob, charlie, eve],
        views: [
          {
            id: viewId,
            teamId,
            name: "Default",
            description: null,
            isDefault: true,
            readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        invites: [],
        threadAttributions: [
          {
            threadId: ThreadId.make("thread:test"),
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run:active-eve",
            threadId: ThreadId.make("thread:test"),
            authorMemberId: eveId,
            authorPseudo: eve.pseudo,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
          {
            turnId: "run:queued-bob",
            threadId: ThreadId.make("thread:test"),
            authorMemberId: bobId,
            authorPseudo: bob.pseudo,
            createdAt: "2026-01-01T00:00:03.000Z",
          },
        ],
      },
    });

  state.workflow = {
    activeRun: { id: "run:active-eve", userMessageId: "message:active-eve" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued-bob", userMessageId: "message:queued-bob" },
        text: "Queued by creator Bob",
        attachments: [],
      },
    ],
  };

  // Modo (Charlie) on Bob's queued message: sees Remove, does NOT see Edit or Send now; creator's own queued message omits author label.
  state.teamState = makeState(charlie);
  await using screen = await renderQueue();
  expect(screen.getByTestId("team-queued-author").query()).toBeNull();
  expect(screen.getByRole("button", { name: "Edit queued message" }).query()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Remove queued message" })).toBeVisible();
  expect(screen.getByTestId("queued-send-now-button").query()).toBeNull();

  // Active turn author (Eve, regular) on Bob's queued message: sees Edit, Remove, AND Send now!
  state.teamState = makeState(eve);
  await screen.rerender(<QueuedRunsControl {...baseProps} />);
  await expect.element(screen.getByRole("button", { name: "Edit queued message" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Remove queued message" })).toBeVisible();
  await expect.element(screen.getByTestId("queued-send-now-button")).toBeVisible();

  // Thread creator (Bob) while Eve runs the active turn: can Edit & Remove his own queued message,
  // but CANNOT Send now into Eve's active turn.
  state.teamState = makeState(bob);
  await screen.rerender(<QueuedRunsControl {...baseProps} />);
  await expect.element(screen.getByRole("button", { name: "Edit queued message" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Remove queued message" })).toBeVisible();
  expect(screen.getByTestId("queued-send-now-button").query()).toBeNull();

  // While Bob holds the edit lock on run:queued-bob, Eve (who has canEdit) sees a disabled Lock icon
  // with hover/aria tooltip "Currently being edited by bob", while Remove stays enabled.
  state.teamState = applyTeamStreamEvent(makeState(eve), {
    version: 1,
    type: "queuedRunEditLockChanged",
    payload: {
      threadId: ThreadId.make("thread:test"),
      runId: "run:queued-bob",
      lock: {
        threadId: ThreadId.make("thread:test"),
        runId: "run:queued-bob",
        memberId: bobId,
        pseudo: bob.pseudo,
        lockedAt: "2026-01-01T00:05:00.000Z",
      },
    },
  });
  await screen.rerender(<QueuedRunsControl {...baseProps} />);
  expect(screen.getByRole("button", { name: "Edit queued message" }).query()).toBeNull();
  const lockButton = screen.getByTestId("queued-edit-locked-button");
  await expect.element(lockButton).toBeVisible();
  await expect.element(lockButton).toBeDisabled();
  await expect.element(lockButton).toHaveAttribute("aria-label", "Currently being edited by bob");
  await expect.element(screen.getByRole("button", { name: "Remove queued message" })).toBeEnabled();
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});
