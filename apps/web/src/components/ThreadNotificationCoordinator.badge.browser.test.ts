import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamMember,
  type TeamNotificationSoundPreset,
  type TeamPseudo,
} from "@t3tools/contracts/team";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  teamNotificationSounds: {} as Record<string, TeamNotificationSoundPreset>,
  onlyWhenNeeded: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  teamStates: null as unknown as {
    set: (id: string, value: TeamEnvironmentState) => void;
    setRaw: (id: string, value: AsyncResult.AsyncResult<TeamEnvironmentState, unknown>) => void;
  },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/team"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    teamEnvironment: {
      ...actual.teamEnvironment,
      state: ((id: string) => teamStateAtom(id)) as never,
    },
    readTeamEnvironmentStateFromRegistry: ((reg: AtomRegistry.AtomRegistry, id: EnvironmentId) => {
      const result = reg.get(teamStateAtom(id));
      return result._tag === "Success" ? result.value : null;
    }) as never,
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      get projectsAtom() {
        return projectsAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    teamNotificationSounds: state.teamNotificationSounds,
    notificationsOnlyWhenNeeded: state.onlyWhenNeeded,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const teamStateAtom = Atom.family((_id: string) =>
  Atom.make<AsyncResult.AsyncResult<TeamEnvironmentState, unknown>>(
    AsyncResult.success(EMPTY_TEAM_ENVIRONMENT_STATE),
  ),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make<ReadonlyMap<string, "approval" | "user_input">>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const projectsAtom = Atom.make(
  ["project", "other"].map((id) => ({
    id,
    environmentId: "one",
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
    scripts: [],
  })),
);
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };
state.teamStates = {
  set: (id, value) => registry.set(teamStateAtom(id), AsyncResult.success(value)),
  setRaw: (id, value) => registry.set(teamStateAtom(id), value),
};

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.teamNotificationSounds = {};
  state.onlyWhenNeeded = false;
  state.settingsListeners.clear();
  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(noRequestsAtom, new Map());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  state.teamStates.set("one", EMPTY_TEAM_ENVIRONMENT_STATE);
  state.teamStates.set("two", EMPTY_TEAM_ENVIRONMENT_STATE);
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("notifies for a request added while a cursor-only snapshot keeps the thread list", async () => {
  await using app = setup();
  const initial = shell();
  app.setEnvironmentIds(["one"]);
  state.shells.set("one", initial);
  app.start();

  state.shells.set("one", {
    ...initial,
    snapshot: Option.map(initial.snapshot, (value) => ({ ...value, snapshotSequence: 1 })),
  });
  registry.set(noRequestsAtom, new Map([["thread", "approval"]]));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
});

it.each(["hasPendingApprovals"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it.each([false])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it("closes a completion notification once the thread is read on another client", async () => {
  await using app = setup();
  app.start();
  const completedAt = "2026-09-13T07:05:00.000Z";
  const completed = (lastVisitedAt: string | null) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId: "turn", state: "completed", completedAt },
          }),
          lastVisitedAt: lastVisitedAt === null ? null : DateTime.makeUnsafe(lastVisitedAt),
        },
      ],
    }),
  });
  state.shells.set("one", completed(null));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Thread completed");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.shells.set("one", completed("2026-09-13T07:06:00.000Z"));
  expect(notification.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("stays quiet for finished turns but still alerts approvals when only notifying on need", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.onlyWhenNeeded = true;
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    }),
  );
  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(state.sound).toHaveBeenCalledWith("input", expect.any(Function));
});

it("clears the macOS badge on focus without withdrawing the clickable banner", async () => {
  await using app = setup();
  const onNotificationBadgeClear = vi.fn<(_listener: () => void) => () => void>(() => () => {});
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    onNotificationBadgeClear,
    revealWindow: async () => {},
  });
  app.start();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const first = TestNotification.sent[0]!;
  onNotificationBadgeClear.mock.calls[0]![0]();
  window.dispatchEvent(new Event("focus"));
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(first.close).not.toHaveBeenCalled();

  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  expect(first.close).not.toHaveBeenCalled();
  first.dispatchEvent(new Event("click"));
  expect(first.close).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
  const second = TestNotification.sent[1]!;
  expect(second.close).not.toHaveBeenCalled();
  state.shells.set("two", shell({ hasPendingApprovals: true, pendingRequestId: "request-2" }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
  const replacement = TestNotification.sent[2]!;
  expect(replacement.tag).not.toBe(second.tag);
  second.dispatchEvent(new Event("close"));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  app.openThread("two", "thread");
  expect(replacement.close).toHaveBeenCalledOnce();
});

it("gives each Windows notification for a thread its own tag and closes the previous one", async () => {
  await using app = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  app.start();
  const waiting = (pendingRequestId: string) =>
    shell({ hasPendingApprovals: true, pendingRequestId });
  state.shells.set("one", waiting("request-1"));
  state.shells.set("one", waiting("request-2"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  const [first, second] = TestNotification.sent;
  expect(second!.tag).not.toBe(first!.tag);
  expect(first!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  second!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("gates team thread notifications by creator, follow state, and completing turn author, and clears pending notifications on unfollow", async () => {
  await using app = setup();
  const teamId = TeamId.make("team-1");
  const viewId = TeamViewId.make("view-1");
  const aliceId = TeamMemberId.make("member-alice");
  const bobId = TeamMemberId.make("member-bob");
  const threadId = ThreadId.make("thread");
  const alice: TeamMember = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const bob: TeamMember = {
    id: bobId,
    teamId,
    pseudo: "bob" as TeamPseudo,
    role: "regular",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const attribution = {
    threadId,
    teamId,
    creatorMemberId: aliceId,
    creatorPseudo: alice.pseudo,
    viewId,
    locked: false,
    lockedByMemberId: null,
    createdAt: "2026-09-13T07:00:00.000Z",
  };
  const aliceRun1 = {
    turnId: "run-1",
    threadId,
    authorMemberId: aliceId,
    authorPseudo: alice.pseudo,
    createdAt: "2026-09-13T07:00:30.000Z",
  };
  const baseTeamState: TeamEnvironmentState = {
    team: {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Core",
      defaultViewId: viewId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    },
    currentMember: bob,
    members: [alice, bob],
    views: [],
    invites: [],
    threadAttributions: [attribution],
    followedThreadIds: new Set(),
    pinnedByThreadId: new Map(),
    snoozedByThreadId: new Map(),
    visitedByThreadId: new Map(),
    latestTurnByThreadId: new Map([[threadId, aliceRun1]]),
    turnAuthorByTurnId: new Map([[aliceRun1.turnId, aliceRun1]]),
    memberById: new Map([
      [aliceId, alice],
      [bobId, bob],
    ]),
    viewById: new Map(),
    attributionByThreadId: new Map([[threadId, attribution]]),
    teamProjects: [],
    projectAssignmentByProjectId: new Map(),
    projectAssignmentByRepoKey: new Map(),
    environments: [],
    environmentById: new Map(),
    threadNotesByThreadId: new Map(),
    providers: [],
    skills: [],
    preprompts: [],
    assetsRevision: 0,
    myGitHubIdentity: null,
    automationGitHubIdentity: null,
    githubAppConfig: null,
    scheduledTaskMetas: [],
    scheduledTaskMetaByTaskId: new Map(),
    queuedMessageNotifications: [],
  };

  state.teamStates.set("one", baseTeamState);
  app.start();

  // 1. Alice's turn completes while Bob is not following -> 0 notifications.
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "run-1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
    }),
  );
  expect(TestNotification.sent).toHaveLength(0);

  // 2. Bob follows Alice's thread -> Alice's next turn notifies with pseudo-prefixed body.
  state.teamStates.set("one", {
    ...baseTeamState,
    followedThreadIds: new Set([threadId]),
  });
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "run-2", state: "running", completedAt: null } }),
  );
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "run-2", state: "completed", completedAt: "2026-09-13T07:02:00.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.options.body).toBe("alice: Test thread");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.teamStates.set("one", {
    ...baseTeamState,
    followedThreadIds: new Set([threadId]),
    pinnedByThreadId: new Map(),
    snoozedByThreadId: new Map([
      [
        threadId,
        {
          threadId,
          snoozedAt: "2026-09-13T07:02:01.000Z",
          snoozedUntil: "2099-09-13T08:02:01.000Z",
          lastSnoozeWakeAt: null,
        },
      ],
    ]),
    queuedMessageNotifications: [
      {
        threadId,
        queuedRunId: "queued-during-snooze",
        senderMemberId: aliceId,
        senderPseudo: alice.pseudo,
        recipientMemberIds: [bobId],
        messagePreview: "New message",
        createdAt: "2026-09-13T07:02:30.000Z",
      },
    ],
  });
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "run-snoozed", state: "running", completedAt: null },
      hasPendingApprovals: true,
    }),
  );
  state.shells.set(
    "one",
    shell({
      latestTurn: {
        turnId: "run-snoozed",
        state: "completed",
        completedAt: "2026-09-13T07:02:59.000Z",
      },
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);

  // 3. Bob unfollows while the notification is pending -> pending notification closes & badge resets.
  state.teamStates.set("one", baseTeamState);
  expect(TestNotification.sent[0]?.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // 4. Bob authors his own turn on Alice's unfollowed thread -> notifies Bob when it completes.
  const bobRun3 = {
    turnId: "run-3",
    threadId,
    authorMemberId: bobId,
    authorPseudo: bob.pseudo,
    createdAt: "2026-09-13T07:02:30.000Z",
  };
  state.teamStates.set("one", {
    ...baseTeamState,
    latestTurnByThreadId: new Map([[threadId, bobRun3]]),
    turnAuthorByTurnId: new Map([
      [aliceRun1.turnId, aliceRun1],
      [bobRun3.turnId, bobRun3],
    ]),
  });
  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "run-3", state: "running", completedAt: null } }),
  );
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "run-3", state: "completed", completedAt: "2026-09-13T07:03:00.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(TestNotification.sent[1]?.options.body).toBe("alice: Test thread");
});

it("ignores raw shell lastVisitedAt on team servers and closes only on per-member visitedByThreadId", async () => {
  await using app = setup();
  const teamId = TeamId.make("team-visit-guard");
  const viewId = TeamViewId.make("view-visit-guard");
  const aliceId = TeamMemberId.make("member-alice-visit");
  const bobId = TeamMemberId.make("member-bob-visit");
  const threadId = ThreadId.make("thread");
  const alice: TeamMember = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const bob: TeamMember = {
    id: bobId,
    teamId,
    pseudo: "bob" as TeamPseudo,
    role: "regular",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const attribution = {
    threadId,
    teamId,
    creatorMemberId: aliceId,
    creatorPseudo: alice.pseudo,
    viewId,
    locked: false,
    lockedByMemberId: null,
    createdAt: "2026-09-13T07:00:00.000Z",
  };
  const aliceRun = {
    turnId: "run-visit-1",
    threadId,
    authorMemberId: aliceId,
    authorPseudo: alice.pseudo,
    createdAt: "2026-09-13T07:00:30.000Z",
  };
  const baseTeamState: TeamEnvironmentState = {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Core",
      defaultViewId: viewId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    },
    currentMember: bob,
    members: [alice, bob],
    threadAttributions: [attribution],
    followedThreadIds: new Set([threadId]),
    visitedByThreadId: new Map([[threadId, "2026-09-13T07:00:45.000Z"]]),
    latestTurnByThreadId: new Map([[threadId, aliceRun]]),
    turnAuthorByTurnId: new Map([[aliceRun.turnId, aliceRun]]),
    memberById: new Map([
      [aliceId, alice],
      [bobId, bob],
    ]),
    attributionByThreadId: new Map([[threadId, attribution]]),
  };

  state.teamStates.set("one", baseTeamState);
  app.start();

  const completedAt = "2026-09-13T07:01:00.000Z";
  const completedWithShellVisit = (lastVisitedAt: string | null) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId: "run-visit-1", state: "completed", completedAt },
          }),
          lastVisitedAt: lastVisitedAt === null ? null : DateTime.makeUnsafe(lastVisitedAt),
        },
      ],
    }),
  });

  state.shells.set("one", completedWithShellVisit("2026-09-13T07:00:45.000Z"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(state.badge).toHaveBeenLastCalledWith(1);

  // A shared shell lastVisitedAt update (e.g. colleague viewing their own thread on <= v0.1.4)
  // must NOT close Bob's notification or clear his badge.
  state.shells.set("one", completedWithShellVisit("2026-09-13T07:01:05.000Z"));
  expect(TestNotification.sent[0]?.close).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);

  // Bob's own per-member visit on another client DOES close his notification and clear the badge.
  state.teamStates.set("one", {
    ...baseTeamState,
    visitedByThreadId: new Map([[threadId, "2026-09-13T07:01:10.000Z"]]),
  });
  expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("defers notifications and sound across team stream races without leaking colleague alerts or dropping own turns", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  const teamId = TeamId.make("team-race");
  const viewId = TeamViewId.make("view-race");
  const aliceId = TeamMemberId.make("member-alice-race");
  const bobId = TeamMemberId.make("member-bob-race");
  const threadId = ThreadId.make("thread");
  const alice: TeamMember = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const bob: TeamMember = {
    id: bobId,
    teamId,
    pseudo: "bob" as TeamPseudo,
    role: "regular",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const attribution = {
    threadId,
    teamId,
    creatorMemberId: aliceId,
    creatorPseudo: alice.pseudo,
    viewId,
    locked: false,
    lockedByMemberId: null,
    createdAt: "2026-09-13T07:00:00.000Z",
  };
  const aliceRun1 = {
    turnId: "run-race-alice",
    threadId,
    authorMemberId: aliceId,
    authorPseudo: alice.pseudo,
    createdAt: "2026-09-13T07:00:30.000Z",
  };
  const teamState: TeamEnvironmentState = {
    team: {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Race Team",
      defaultViewId: viewId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    },
    currentMember: bob,
    members: [alice, bob],
    views: [],
    invites: [],
    threadAttributions: [attribution],
    followedThreadIds: new Set(),
    pinnedByThreadId: new Map(),
    snoozedByThreadId: new Map(),
    visitedByThreadId: new Map(),
    latestTurnByThreadId: new Map([[threadId, aliceRun1]]),
    turnAuthorByTurnId: new Map([[aliceRun1.turnId, aliceRun1]]),
    memberById: new Map([
      [aliceId, alice],
      [bobId, bob],
    ]),
    viewById: new Map(),
    attributionByThreadId: new Map([[threadId, attribution]]),
    teamProjects: [],
    projectAssignmentByProjectId: new Map(),
    projectAssignmentByRepoKey: new Map(),
    environments: [],
    environmentById: new Map(),
    threadNotesByThreadId: new Map(),
    providers: [],
    skills: [],
    preprompts: [],
    assetsRevision: 0,
    myGitHubIdentity: null,
    automationGitHubIdentity: null,
    githubAppConfig: null,
    scheduledTaskMetas: [],
    scheduledTaskMetaByTaskId: new Map(),
    queuedMessageNotifications: [],
  };

  // Race A: Shell completes while team metadata is still loading -> must NOT notify or play sound.
  state.teamStates.setRaw("one", AsyncResult.initial(true));
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: {
        turnId: "run-race-alice",
        state: "completed",
        completedAt: "2026-09-13T07:01:00.000Z",
      },
    }),
  );
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.sound).not.toHaveBeenCalled();

  // Team metadata arrives showing this is Alice's unfollowed thread -> stays completely silent.
  state.teamStates.set("one", teamState);
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.sound).not.toHaveBeenCalled();

  // Race B: Bob authors a turn on Alice's unfollowed thread; shell completes BEFORE turnAttributed lands.
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "run-race-bob", state: "running", completedAt: null },
    }),
  );
  state.shells.set(
    "one",
    shell({
      latestTurn: {
        turnId: "run-race-bob",
        state: "completed",
        completedAt: "2026-09-13T07:02:00.000Z",
      },
    }),
  );
  // Initially deferred until turnAttributed arrives.
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.sound).not.toHaveBeenCalled();

  // Once turnAttributed lands confirming Bob authored run-race-bob, the deferred notification & sound fire!
  const bobRun = {
    turnId: "run-race-bob",
    threadId,
    authorMemberId: bobId,
    authorPseudo: bob.pseudo,
    createdAt: "2026-09-13T07:01:55.000Z",
  };
  state.teamStates.set("one", {
    ...teamState,
    latestTurnByThreadId: new Map([[threadId, bobRun]]),
    turnAuthorByTurnId: new Map([
      [aliceRun1.turnId, aliceRun1],
      [bobRun.turnId, bobRun],
    ]),
  });
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.options.body).toBe("alice: Test thread");
  expect(state.sound).toHaveBeenCalledTimes(1);

  // Race C: An approval request on run-race-approval is deferred waiting for turnAttributed,
  // then resolves on the same run before attribution arrives -> late attribution must NOT fire a stale alert.
  state.shells.set(
    "one",
    shell({
      hasPendingApprovals: true,
      pendingRequestId: "req-resolved-before-attr",
      latestTurn: { turnId: "run-race-approval", state: "running", completedAt: null },
    }),
  );
  expect(TestNotification.sent).toHaveLength(1);

  // Approval is answered while run-race-approval keeps running.
  state.shells.set(
    "one",
    shell({
      hasPendingApprovals: false,
      pendingRequestId: "req-resolved-before-attr",
      latestTurn: { turnId: "run-race-approval", state: "running", completedAt: null },
    }),
  );

  // Late turnAttributed lands confirming Bob authored run-race-approval -> still 0 new notifications or sounds.
  const bobApprovalRun = {
    turnId: "run-race-approval",
    threadId,
    authorMemberId: bobId,
    authorPseudo: bob.pseudo,
    createdAt: "2026-09-13T07:02:30.000Z",
  };
  state.teamStates.set("one", {
    ...teamState,
    latestTurnByThreadId: new Map([[threadId, bobApprovalRun]]),
    turnAuthorByTurnId: new Map([
      [aliceRun1.turnId, aliceRun1],
      [bobRun.turnId, bobRun],
      [bobApprovalRun.turnId, bobApprovalRun],
    ]),
  });
  expect(TestNotification.sent).toHaveLength(1);
  expect(state.sound).toHaveBeenCalledTimes(1);
});

it("notifies creator and active turn author on queued messages without duplicating or silencing on queued turn attribution", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  const teamId = TeamId.make("team-queue-notif");
  const viewId = TeamViewId.make("view-queue-notif");
  const aliceId = TeamMemberId.make("member-alice-q");
  const bobId = TeamMemberId.make("member-bob-q");
  const charlieId = TeamMemberId.make("member-charlie-q");
  const threadId = ThreadId.make("thread");
  const alice: TeamMember = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const bob: TeamMember = {
    id: bobId,
    teamId,
    pseudo: "bob" as TeamPseudo,
    role: "regular",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const charlie: TeamMember = {
    id: charlieId,
    teamId,
    pseudo: "charlie" as TeamPseudo,
    role: "modo",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const attribution = {
    threadId,
    teamId,
    creatorMemberId: aliceId,
    creatorPseudo: alice.pseudo,
    viewId,
    locked: false,
    lockedByMemberId: null,
    createdAt: "2026-09-13T07:00:00.000Z",
  };
  const baseTeamState: TeamEnvironmentState = {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Queue Team",
      defaultViewId: viewId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    },
    // Bob is the active turn author on Alice's unfollowed thread.
    currentMember: bob,
    members: [alice, bob, charlie],
    threadAttributions: [attribution],
    memberById: new Map([
      [aliceId, alice],
      [bobId, bob],
      [charlieId, charlie],
    ]),
    attributionByThreadId: new Map([[threadId, attribution]]),
  };

  state.teamStates.set("one", baseTeamState);
  app.start();
  state.shells.set(
    "one",
    shell({
      title: "Deploy pipeline",
      latestTurn: { turnId: "run-bob-active", state: "running", completedAt: null },
    }),
  );

  // Charlie queues a message while Bob's turn is running -> Bob (active turn author) receives notification!
  const queuedNotification = {
    threadId,
    queuedRunId: "run-charlie-queued-1" as never,
    senderMemberId: charlieId,
    senderPseudo: "charlie" as never,
    recipientMemberIds: [aliceId, bobId],
    messagePreview: "Wait for smoke tests",
    createdAt: "2026-09-13T07:01:00.000Z",
  };
  state.teamStates.set("one", {
    ...baseTeamState,
    queuedMessageNotifications: [queuedNotification],
  });
  expect(TestNotification.sent).toHaveLength(1);
  expect(TestNotification.sent[0]?.title).toBe('charlie queued a message in "Deploy pipeline"');
  expect(TestNotification.sent[0]?.options.body).toBe("Wait for smoke tests");
  expect(state.sound).toHaveBeenLastCalledWith("input", expect.any(Function), "chime");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  // Subsequent turnAttributed for Charlie's queued run MUST NOT duplicate or prematurely close Bob's alert!
  const charlieQueuedTurn = {
    turnId: "run-charlie-queued-1",
    threadId,
    authorMemberId: charlieId,
    authorPseudo: charlie.pseudo,
    createdAt: "2026-09-13T07:01:00.000Z",
  };
  state.shells.set(
    "one",
    shell({
      title: "Deploy pipeline",
      latestTurn: { turnId: "run-charlie-queued-1", state: "running", completedAt: null },
    }),
  );
  state.teamStates.set("one", {
    ...baseTeamState,
    latestTurnByThreadId: new Map([[threadId, charlieQueuedTurn]]),
    turnAuthorByTurnId: new Map([[charlieQueuedTurn.turnId, charlieQueuedTurn]]),
    queuedMessageNotifications: [queuedNotification],
  });
  expect(TestNotification.sent).toHaveLength(1);
  expect(TestNotification.sent[0]?.close).not.toHaveBeenCalled();

  // Notification authored by Bob himself or excluding Bob is ignored.
  state.teamStates.set("one", {
    ...baseTeamState,
    queuedMessageNotifications: [
      queuedNotification,
      {
        threadId,
        queuedRunId: "run-bob-self" as never,
        senderMemberId: bobId,
        senderPseudo: "bob" as never,
        recipientMemberIds: [aliceId],
        messagePreview: "Self queued",
        createdAt: "2026-09-13T07:02:00.000Z",
      },
    ],
  });
  expect(TestNotification.sent).toHaveLength(1);

  // Suspending Bob immediately closes his open queued-message notification and clears the badge.
  state.teamStates.set("one", {
    ...baseTeamState,
    currentMember: { ...bob, status: "suspended" },
    queuedMessageNotifications: [queuedNotification],
  });
  expect(TestNotification.sent[0]?.close).toHaveBeenCalledTimes(1);
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Re-activating Bob, receiving a new queued notification, and then losing thread access also clears it.
  const secondNotification = {
    threadId,
    queuedRunId: "run-charlie-queued-2" as never,
    senderMemberId: charlieId,
    senderPseudo: "charlie" as never,
    recipientMemberIds: [aliceId, bobId],
    messagePreview: "Second update",
    createdAt: "2026-09-13T07:03:00.000Z",
  };
  state.teamStates.set("one", {
    ...baseTeamState,
    queuedMessageNotifications: [queuedNotification, secondNotification],
  });
  expect(TestNotification.sent).toHaveLength(2);
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.teamStates.set("one", {
    ...baseTeamState,
    threadAttributions: [],
    attributionByThreadId: new Map(),
    queuedMessageNotifications: [queuedNotification, secondNotification],
  });
  expect(TestNotification.sent[1]?.close).toHaveBeenCalledTimes(1);
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("plays per-team sound presets for remote Team Server threads and local team-project threads, while respecting off", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  const teamId = TeamId.make("team-sound");
  const viewId = TeamViewId.make("view-sound");
  const aliceId = TeamMemberId.make("member-alice-sound");
  const localProjectId = ProjectId.make("proj-local-team");
  const remoteProjectId = ProjectId.make("proj-remote-team");
  const repoKey = "github.com/acme/sound-repo";
  const alice: TeamMember = {
    id: aliceId,
    teamId,
    pseudo: "alice" as TeamPseudo,
    role: "owner",
    status: "active",
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const remoteThreadId = ThreadId.make("thread");
  const attribution = {
    threadId: remoteThreadId,
    teamId,
    creatorMemberId: aliceId,
    creatorPseudo: alice.pseudo,
    viewId,
    locked: false,
    lockedByMemberId: null,
    createdAt: "2026-09-13T07:00:00.000Z",
  };
  const assignment = {
    projectId: remoteProjectId,
    teamId,
    defaultViewId: viewId,
    repoIdentityKey: repoKey,
    assignedByMemberId: aliceId,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
  };
  const teamState: TeamEnvironmentState = {
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Sound Team",
      defaultViewId: viewId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    },
    currentMember: alice,
    members: [alice],
    threadAttributions: [attribution],
    memberById: new Map([[aliceId, alice]]),
    attributionByThreadId: new Map([[remoteThreadId, attribution]]),
    teamProjects: [assignment],
    projectAssignmentByProjectId: new Map([[remoteProjectId, assignment]]),
    projectAssignmentByRepoKey: new Map([[repoKey, assignment]]),
  };

  // Environment "one" is the remote Team Server; "two" is Alice's local environment.
  state.teamStates.set("one", teamState);
  state.teamStates.set("two", EMPTY_TEAM_ENVIRONMENT_STATE);
  state.shells.set("two", {
    status: "live",
    snapshot: Option.some({
      projects: [
        {
          id: localProjectId,
          repositoryIdentity: {
            canonicalKey: "local/sound-repo",
            origin: { canonicalKey: repoKey },
          },
        },
      ],
      threads: [
        {
          ...toV2ThreadShell(thread),
          projectId: localProjectId,
        },
      ],
    }),
  });
  app.start();

  // 1. Remote Team Server thread defaults to "chime".
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn-1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
    }),
  );
  await vi.waitFor(() =>
    expect(state.sound).toHaveBeenLastCalledWith("completion", expect.any(Function), "chime"),
  );

  // 2. Local thread on the team-assigned project resolves teamId via repo identity and plays custom "marimba".
  state.teamNotificationSounds = { [teamId]: "marimba" };
  state.shells.set("two", {
    status: "live",
    snapshot: Option.some({
      projects: [
        {
          id: localProjectId,
          repositoryIdentity: {
            canonicalKey: "local/sound-repo",
            origin: { canonicalKey: repoKey },
          },
        },
      ],
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: {
              turnId: "turn-local-1",
              state: "completed",
              completedAt: "2026-09-13T07:02:00.000Z",
            },
          }),
          projectId: localProjectId,
        },
      ],
    }),
  });
  await vi.waitFor(() =>
    expect(state.sound).toHaveBeenLastCalledWith("completion", expect.any(Function), "marimba"),
  );

  // 3. Setting team sound to "off" suppresses sound while still showing the desktop notification
  // (including for queued-message notifications).
  state.teamNotificationSounds = { [teamId]: "off" };
  const callsBeforeOff = state.sound.mock.calls.length;
  const notificationsBeforeOff = TestNotification.sent.length;
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn-2", state: "running", completedAt: null },
    }),
  );
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn-2", state: "completed", completedAt: "2026-09-13T07:03:00.000Z" },
    }),
  );
  expect(state.sound).toHaveBeenCalledTimes(callsBeforeOff);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(notificationsBeforeOff + 1));

  state.teamStates.set("one", {
    ...teamState,
    queuedMessageNotifications: [
      {
        threadId: remoteThreadId,
        queuedRunId: "run-queued-off-1" as never,
        senderMemberId: TeamMemberId.make("member-colleague-sound"),
        senderPseudo: "bob" as TeamPseudo,
        recipientMemberIds: [aliceId],
        messagePreview: "Quiet queued alert",
        createdAt: "2026-09-13T07:03:30.000Z",
      },
    ],
  });
  expect(state.sound).toHaveBeenCalledTimes(callsBeforeOff);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(notificationsBeforeOff + 2));
  expect(TestNotification.sent.at(-1)?.options.silent).toBe(true);
});

it("follows this tab's project filter without replaying suppressed alerts", async () => {
  await using app = setup();
  app.start();
  const completed = (turnId: string, completedAt: string) =>
    shell({ latestTurn: { turnId, state: "completed", completedAt } });
  const titles = () => TestNotification.sent.map(({ title }) => title);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  state.shells.set("one", completed("turn", "2026-09-13T07:00:01.000Z"));
  expect(titles()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  expect(titles()).toEqual([]);

  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completed("next", "2026-09-13T07:00:05.000Z"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("notifies like the sidebar when the filtered project has not loaded", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["offline:/repo/elsewhere"] });
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
});

const sideChat = (latestTurn: (typeof thread)["latestTurn"], hasPendingApprovals = false) => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({ ...thread, id: "parent" }),
      {
        ...toV2ThreadShell({
          ...thread,
          id: "side-chat",
          title: "Side question",
          latestTurn,
          hasPendingApprovals,
        }),
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "parent",
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
  }),
});

it("notifies when a side chat finishes", async () => {
  await using app = setup();
  state.shells.set("one", sideChat(thread.latestTurn));
  app.start();
  // Its requests notify through the parent, so only the result is its own.
  state.shells.set("one", sideChat(thread.latestTurn, true));
  state.shells.set(
    "one",
    sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Thread completed");
  expect(TestNotification.sent[0]?.options.body).toBe("Side question");
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "parent" },
  });
});

it.each(["macOS notification", "toast"])(
  "closes a side chat's %s when its parent opens with it in the panel",
  async (surface) => {
    await using app = setup();
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      onNotificationBadgeClear: () => () => {},
      revealWindow: async () => {},
    });
    const parentRef = {
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("parent"),
    };
    useRightPanelStore.getState().openThread(parentRef, ThreadId.make("side-chat"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => useRightPanelStore.getState().removeThread(parentRef));
    state.inApp = true;
    focused = surface === "toast";
    state.toast.mockReturnValue("side-chat-toast");
    state.shells.set("one", sideChat(thread.latestTurn));
    app.start();
    app.openThread("one", "elsewhere");
    state.shells.set(
      "one",
      sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
    );
    const sent = () => (surface === "toast" ? state.toast.mock.calls : TestNotification.sent);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    focused = true;
    window.dispatchEvent(new Event("focus"));
    app.openThread("one", "parent");
    if (surface === "toast") expect(state.closeToast).toHaveBeenCalledWith("side-chat-toast");
    else expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  },
);
