import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  RunId,
  TeamId,
  TeamMemberId,
  TeamThreadNoteId,
  TeamViewId,
  ThreadId,
  type TeamMember,
  type TeamNotificationSoundPreset,
  type TeamPseudo,
  type TeamSyncLocalThreadInput,
  type TeamThreadNote,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render, stubGlobal } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { TeamLocalThreadSyncCoordinator } from "./TeamLocalThreadSyncCoordinator";

const mockState = vi.hoisted(() => ({
  teamStates: new Map<EnvironmentId, TeamEnvironmentState>(),
  projects: [] as Array<unknown>,
  threadShells: [] as Array<unknown>,
  environments: [] as Array<unknown>,
  primaryEnvironmentId: null as EnvironmentId | null,
  syncLocalThreadCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: TeamSyncLocalThreadInput;
  }>,
  syncLocalThreadGate: null as (() => Promise<void>) | null,
  detailAtoms: new Map<string, ReturnType<typeof Atom.make<unknown>>>(),
  playSound: vi.fn(),
  navigate: vi.fn(),
  toastAdd: vi.fn(() => "toast-1"),
  toastClose: vi.fn(),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useRouter: (() => ({ navigate: mockState.navigate })) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => mockState.projects as never,
  useThreadShells: () => mockState.threadShells as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: mockState.environments })) as never,
  usePrimaryEnvironmentId: () => mockState.primaryEnvironmentId,
}));

vi.mock(import("~/state/team"), async (original) => ({
  ...(await original()),
  useTeamStatesByEnvironment: () => mockState.teamStates,
}));

vi.mock(import("~/state/threads"), async (original) => ({
  ...(await original()),
  environmentThreadStateAtom: ((envId: EnvironmentId, threadId: ThreadId) => {
    const key = `${envId}\0${threadId}`;
    let atom = mockState.detailAtoms.get(key);
    if (!atom) {
      atom = Atom.make<unknown>(AsyncResult.initial(true));
      mockState.detailAtoms.set(key, atom);
    }
    return atom;
  }) as never,
}));

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { teamEnvironment } = await import("~/state/team");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      vi.fn(async (arg: unknown) => {
        if (command === teamEnvironment.syncLocalThread) {
          mockState.syncLocalThreadCalls.push(
            arg as {
              readonly environmentId: EnvironmentId;
              readonly input: TeamSyncLocalThreadInput;
            },
          );
          const gate = mockState.syncLocalThreadGate;
          if (gate !== null) {
            await gate();
          }
        }
        return { _tag: "Success", value: undefined };
      })) as never,
  };
});

vi.mock(import("~/threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: mockState.playSound,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: mockState.toastAdd as never,
      close: mockState.toastClose as never,
    },
  };
});

class TestNotification {
  static permission = "granted";
  static sent: Array<{
    readonly title: string;
    readonly options: NotificationOptions | undefined;
  }> = [];
  static throwOnConstruct = false;
  onclick: (() => void) | null = null;
  constructor(title: string, options?: NotificationOptions) {
    if (TestNotification.throwOnConstruct) {
      throw new Error("Notification blocked");
    }
    TestNotification.sent.push({ title, options });
  }
}

describe("TeamLocalThreadSyncCoordinator note alert sounds", () => {
  it("uses per-team sound preset, mutes sound when off, and sends silent desktop notifications", async () => {
    vi.clearAllMocks();
    TestNotification.sent = [];
    TestNotification.throwOnConstruct = false;
    TestNotification.permission = "granted";

    using _notification = stubGlobal("Notification", TestNotification);
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    using _visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden" as DocumentVisibilityState);
    using _cleanup = {
      [Symbol.dispose]() {
        mockState.teamStates = new Map();
        __resetClientSettingsPersistenceForTests();
      },
    };

    const envId = EnvironmentId.make("env-team-notes");
    const teamId = TeamId.make("team-notes");
    const viewId = TeamViewId.make("view-notes");
    const aliceId = TeamMemberId.make("member-alice");
    const bobId = TeamMemberId.make("member-bob");
    const threadId = ThreadId.make("thread-owned-by-alice");

    const alice: TeamMember = {
      id: aliceId,
      teamId,
      pseudo: "alice" as TeamPseudo,
      role: "owner",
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
    const baseState: TeamEnvironmentState = {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      team: {
        creatorMemberId: null,
        teamType: "professional" as const,
        id: teamId,
        name: "Notes Team",
        defaultViewId: viewId,
        createdAt: "2026-09-13T07:00:00.000Z",
        updatedAt: "2026-09-13T07:00:00.000Z",
      },
      currentMember: alice,
      members: [alice],
      threadAttributions: [attribution],
      memberById: new Map([[aliceId, alice]]),
      attributionByThreadId: new Map([[threadId, attribution]]),
    };

    const makeNote = (id: string, body: string): TeamThreadNote => ({
      id: TeamThreadNoteId.make(id),
      threadId,
      teamId,
      authorMemberId: bobId,
      authorPseudo: "bob" as TeamPseudo,
      authorRole: "modo",
      originalBody: body,
      originalContentHash: `hash-${id}`,
      editedBody: null,
      editedContentHash: null,
      status: "pending",
      anchorTurnId: null,
      anchorSeq: NonNegativeInt.make(0),
      includedInTurnId: null,
      resolvedByMemberId: null,
      resolvedByPseudo: null,
      resolvedAt: null,
      createdAt: "2026-09-13T07:01:00.000Z",
    });

    const setTeamSound = (preset: TeamNotificationSoundPreset) => {
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        notificationMode: "notifications-and-sound",
        teamNotificationSounds: { [teamId]: preset },
      });
    };

    // Initial mount seeds initializedTeamEnvsRef without alerting.
    setTeamSound("bell");
    mockState.teamStates = new Map([[envId, baseState]]);
    await using screen = await render(<TeamLocalThreadSyncCoordinator />);
    expect(mockState.playSound).not.toHaveBeenCalled();
    expect(TestNotification.sent).toHaveLength(0);

    // 1. Incoming note with preset "bell" plays "bell" and creates a silent desktop notification.
    const note1 = makeNote("note-1", "Check the edge case");
    mockState.teamStates = new Map([
      [envId, { ...baseState, threadNotesByThreadId: new Map([[threadId, [note1]]]) }],
    ]);
    await screen.rerender(<TeamLocalThreadSyncCoordinator />);
    expect(mockState.playSound).toHaveBeenCalledTimes(1);
    expect(mockState.playSound).toHaveBeenLastCalledWith("input", expect.any(Function), "bell");
    expect(TestNotification.sent).toHaveLength(1);
    expect(TestNotification.sent[0]?.options?.silent).toBe(true);

    // 2. Incoming note with preset "off" skips Web Audio playback while keeping silent desktop notification.
    setTeamSound("off");
    const note2 = makeNote("note-2", "Quiet note");
    mockState.teamStates = new Map([
      [envId, { ...baseState, threadNotesByThreadId: new Map([[threadId, [note1, note2]]]) }],
    ]);
    await screen.rerender(<TeamLocalThreadSyncCoordinator />);
    expect(mockState.playSound).toHaveBeenCalledTimes(1);
    expect(TestNotification.sent).toHaveLength(2);
    expect(TestNotification.sent[1]?.options?.silent).toBe(true);

    // 3. Throwing Notification constructor is caught cleanly without aborting subsequent notes.
    TestNotification.throwOnConstruct = true;
    setTeamSound("pulse");
    const note3 = makeNote("note-3", "First while blocked");
    const note4 = makeNote("note-4", "Second while blocked");
    mockState.teamStates = new Map([
      [
        envId,
        {
          ...baseState,
          threadNotesByThreadId: new Map([[threadId, [note1, note2, note3, note4]]]),
        },
      ],
    ]);
    await screen.rerender(<TeamLocalThreadSyncCoordinator />);
    expect(mockState.playSound).toHaveBeenCalledTimes(3);
    expect(mockState.playSound).toHaveBeenLastCalledWith("input", expect.any(Function), "pulse");
  });
});

describe("TeamLocalThreadSyncCoordinator local-sync completion", () => {
  it("keeps the detail subscription open across stale and in-flight syncs until the completed run is transmitted, then unsubscribes", async () => {
    vi.clearAllMocks();
    mockState.syncLocalThreadCalls = [];
    mockState.syncLocalThreadGate = null;
    mockState.detailAtoms.clear();

    const localEnvId = EnvironmentId.make("env-local-sync");
    const teamEnvId = EnvironmentId.make("env-team-sync");
    const teamId = TeamId.make("team-sync-race");
    const viewId = TeamViewId.make("view-sync-race");
    const aliceId = TeamMemberId.make("member-alice-sync");
    const localProjectId = ProjectId.make("proj-local-sync");
    const teamProjectId = ProjectId.make("proj-team-sync");
    const threadId = ThreadId.make("thread-sync-race");
    const runId = RunId.make("run-sync-race-1");
    const repoKey = "github.com/acme/sync-race";

    using _cleanup = {
      [Symbol.dispose]() {
        mockState.teamStates = new Map();
        mockState.projects = [];
        mockState.threadShells = [];
        mockState.environments = [];
        mockState.primaryEnvironmentId = null;
        mockState.syncLocalThreadCalls = [];
        mockState.syncLocalThreadGate = null;
        mockState.detailAtoms.clear();
      },
    };

    const alice: TeamMember = {
      id: aliceId,
      teamId,
      pseudo: "alice" as TeamPseudo,
      role: "owner",
      status: "active",
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    };
    const assignment = {
      projectId: teamProjectId,
      teamId,
      defaultViewId: viewId,
      repoIdentityKey: repoKey,
      assignedByMemberId: aliceId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    };
    mockState.primaryEnvironmentId = localEnvId;
    mockState.environments = [
      {
        environmentId: localEnvId,
        label: "Alice Laptop",
        connection: { phase: "connected" },
      },
    ];
    mockState.projects = [
      {
        id: localProjectId,
        environmentId: localEnvId,
        repositoryIdentity: { canonicalKey: repoKey, origin: { canonicalKey: repoKey } },
      },
    ];
    mockState.teamStates = new Map([
      [
        teamEnvId,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: teamId,
            name: "Sync Race Team",
            defaultViewId: viewId,
            createdAt: "2026-09-13T07:00:00.000Z",
            updatedAt: "2026-09-13T07:00:00.000Z",
          },
          currentMember: alice,
          members: [alice],
          memberById: new Map([[aliceId, alice]]),
          teamProjects: [assignment],
          projectAssignmentByProjectId: new Map([[teamProjectId, assignment]]),
          projectAssignmentByRepoKey: new Map([[repoKey, assignment]]),
        },
      ],
    ]);

    const detailAtom = Atom.make<unknown>(
      AsyncResult.success({
        status: "live",
        sequence: 1,
        data: Option.some({
          runs: [
            {
              id: runId,
              ordinal: 1,
              status: "running",
              userMessageId: "msg-1",
              requestedAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
              completedAt: null,
            },
          ],
          messages: [],
        }),
      }),
    );
    mockState.detailAtoms.set(`${localEnvId}\0${threadId}`, detailAtom);

    const makeShell = (
      status: "running" | "completed",
      completedAt: string | null,
      updatedAt: string,
    ) => ({
      id: threadId,
      environmentId: localEnvId,
      projectId: localProjectId,
      title: "Race thread",
      branch: null,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "auto",
      interactionMode: "default",
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt,
      archivedAt: null,
      deletedAt: null,
      lastVisitedAt: "2026-09-13T07:00:00.000Z",
      latestRun: {
        runId,
        status,
        requestedAt: "2026-09-13T07:00:00.000Z",
        startedAt: "2026-09-13T07:00:01.000Z",
        completedAt,
        assistantMessageId: null,
      },
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    });

    // 1. Thread starts running and syncs the active run.
    mockState.threadShells = [makeShell("running", null, "2026-09-13T07:00:02.000Z")];
    await using screen = await render(<TeamLocalThreadSyncCoordinator />);
    await vi.waitFor(() => expect(mockState.syncLocalThreadCalls).toHaveLength(1));
    expect(mockState.syncLocalThreadCalls[0]?.input.runs[0]).toMatchObject({
      id: runId,
      status: "running",
      completedAt: null,
    });

    // 2. Shell transitions to completed while detail is still running; hold sync #2 in flight.
    let releaseStaleSync!: () => void;
    const staleSyncHeld = new Promise<void>((resolve) => {
      releaseStaleSync = resolve;
    });
    mockState.syncLocalThreadGate = () => staleSyncHeld;
    mockState.threadShells = [
      makeShell("completed", "2026-09-13T07:01:00.000Z", "2026-09-13T07:01:00.000Z"),
    ];
    await screen.rerender(<TeamLocalThreadSyncCoordinator />);
    await vi.waitFor(() => expect(mockState.syncLocalThreadCalls).toHaveLength(2));
    expect(mockState.syncLocalThreadCalls[1]?.input.runs[0]?.status).toBe("running");

    // 3. While stale sync #2 is still in flight, detail catches up with completed run.
    appAtomRegistry.set(
      detailAtom,
      AsyncResult.success({
        status: "live",
        sequence: 2,
        data: Option.some({
          runs: [
            {
              id: runId,
              ordinal: 1,
              status: "completed",
              userMessageId: "msg-1",
              requestedAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
              completedAt: DateTime.makeUnsafe("2026-09-13T07:01:00.000Z"),
            },
          ],
          messages: [],
        }),
      }),
    );

    // 4. Releasing stale sync #2 must NOT tear down the subscription before sync #3 sends completed.
    mockState.syncLocalThreadGate = null;
    releaseStaleSync();
    await vi.waitFor(() => expect(mockState.syncLocalThreadCalls).toHaveLength(3));
    expect(mockState.syncLocalThreadCalls[2]?.input.runs[0]).toMatchObject({
      id: runId,
      status: "completed",
      completedAt: "2026-09-13T07:01:00.000Z",
    });

    // 5. Once settled sync #3 finishes, the detail subscription is released (no 4th sync on later detail changes).
    await Promise.resolve();
    await Promise.resolve();
    appAtomRegistry.set(
      detailAtom,
      AsyncResult.success({
        status: "live",
        sequence: 3,
        data: Option.some({
          runs: [
            {
              id: runId,
              ordinal: 1,
              status: "completed",
              userMessageId: "msg-1",
              requestedAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
              completedAt: DateTime.makeUnsafe("2026-09-13T07:01:00.000Z"),
            },
          ],
          messages: [
            {
              id: "msg-after-unsubscribe",
              role: "assistant",
              text: "Late detail tick",
              runId,
              createdAt: DateTime.makeUnsafe("2026-09-13T07:01:01.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-09-13T07:01:01.000Z"),
            },
          ],
        }),
      }),
    );
    await Promise.resolve();
    expect(mockState.syncLocalThreadCalls).toHaveLength(3);
  });
});
