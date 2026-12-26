import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  TeamId,
  TeamMemberId,
  TeamProviderId,
  TeamThreadNoteId,
  TeamViewId,
  type TeamMember,
  type TeamNotificationSoundPreset,
  type TeamPseudo,
  type TeamSyncLocalBindingInput,
  type TeamSyncLocalBindingResult,
  type TeamSyncLocalThreadInput,
  type TeamThreadNote,
} from "@t3tools/contracts/team";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { fakeTimers, render, stubGlobal } from "../../../test/render";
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
  preparedConnectionsByKey: new Map<string, ReturnType<typeof Atom.make<unknown>>>(),
  sessionStatesByKey: new Map<string, ReturnType<typeof Atom.make<unknown>>>(),
  primaryEnvironmentId: null as EnvironmentId | null,
  syncLocalThreadCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: TeamSyncLocalThreadInput;
  }>,
  issueLocalSyncTokenCount: 0,
  syncLocalBindingCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: TeamSyncLocalBindingInput;
  }>,
  notifyLocalAssetsUpdatedCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: { readonly teamId: TeamId; readonly revision: number };
  }>,
  syncLocalBindingGate: null as (() => Promise<void>) | null,
  syncLocalBindingResult: null as TeamSyncLocalBindingResult | null,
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
  useQuietThreadShells: () => mockState.threadShells as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: mockState.environments })) as never,
  usePrimaryEnvironmentId: () => mockState.primaryEnvironmentId,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  preparedConnectionsAtom: ((idsKey: string) => {
    let atom = mockState.preparedConnectionsByKey.get(idsKey);
    if (!atom) {
      const ids = idsKey === "" ? [] : idsKey.split("\n");
      atom = Atom.make<unknown>(ids.map(() => Option.none()));
      mockState.preparedConnectionsByKey.set(idsKey, atom);
    }
    return atom;
  }) as never,
  environmentSessionStatesAtom: ((idsKey: string) => {
    let atom = mockState.sessionStatesByKey.get(idsKey);
    if (!atom) {
      const ids = idsKey === "" ? [] : idsKey.split("\n");
      atom = Atom.make<unknown>(ids.map(() => AsyncResult.initial()));
      mockState.sessionStatesByKey.set(idsKey, atom);
    }
    return atom;
  }) as never,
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
        if (command === teamEnvironment.issueLocalSyncToken) {
          mockState.issueLocalSyncTokenCount += 1;
          return {
            _tag: "Success",
            value: { token: `t3local_test_token_${mockState.issueLocalSyncTokenCount}` },
          };
        }
        if (command === teamEnvironment.syncLocalBinding) {
          mockState.syncLocalBindingCalls.push(
            arg as {
              readonly environmentId: EnvironmentId;
              readonly input: TeamSyncLocalBindingInput;
            },
          );
          const gate = mockState.syncLocalBindingGate;
          if (gate !== null) {
            await gate();
          }
          return {
            _tag: "Success",
            value: mockState.syncLocalBindingResult ?? {
              synced: true,
              virtualInstanceIds: [],
              assetsRevision: NonNegativeInt.make(0),
            },
          };
        }
        if (command === teamEnvironment.notifyLocalAssetsUpdated) {
          mockState.notifyLocalAssetsUpdatedCalls.push(
            arg as {
              readonly environmentId: EnvironmentId;
              readonly input: { readonly teamId: TeamId; readonly revision: number };
            },
          );
          return { _tag: "Success", value: undefined };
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

describe("TeamLocalThreadSyncCoordinator local provider binding URL resolution", () => {
  it("uses preparedConnection.httpBaseUrl for SSH-tunneled Team Servers, serializes overlapping tunnel port rotations, and schedules backoff retry after synced=false", async () => {
    vi.clearAllMocks();
    mockState.issueLocalSyncTokenCount = 0;
    mockState.syncLocalBindingCalls = [];
    mockState.notifyLocalAssetsUpdatedCalls = [];
    mockState.syncLocalBindingGate = null;
    mockState.syncLocalBindingResult = null;
    const localEnvId = EnvironmentId.make("local-env");
    const teamEnvId = EnvironmentId.make("team-ssh-env");
    const teamId = TeamId.make("team-ssh");
    const viewId = TeamViewId.make("view-ssh");
    const aliceId = TeamMemberId.make("member-alice");
    const alice: TeamMember = {
      id: aliceId,
      teamId,
      pseudo: "alice" as TeamPseudo,
      role: "regular",
      status: "active",
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    };
    const antigravityProvider = {
      id: TeamProviderId.make("tp-agy"),
      teamId,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Team Gemini",
      deliveryStrategy: "proxy" as const,
      upstreamBaseUrl: "https://generativelanguage.googleapis.com",
      apiKeyHeader: "x-goog-api-key",
      apiKeyPrefix: "",
      config: {},
      enabled: true,
      hasSecret: true,
      updatedByMemberId: aliceId,
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    };

    const idsKey = `${localEnvId}\n${teamEnvId}`;
    const preparedAtom = Atom.make<unknown>([Option.none(), Option.none()]);
    const sessionAtom = Atom.make<unknown>([
      AsyncResult.success({ sessionId: "local-sess-1" }),
      AsyncResult.success({ sessionId: "ssh-sess-1" }),
    ]);
    using _cleanup = {
      [Symbol.dispose]() {
        mockState.teamStates = new Map();
        mockState.projects = [];
        mockState.threadShells = [];
        mockState.environments = [];
        mockState.preparedConnectionsByKey = new Map();
        mockState.sessionStatesByKey = new Map();
        mockState.primaryEnvironmentId = null;
        mockState.issueLocalSyncTokenCount = 0;
        mockState.syncLocalBindingCalls = [];
        mockState.notifyLocalAssetsUpdatedCalls = [];
        mockState.syncLocalBindingGate = null;
        mockState.syncLocalBindingResult = null;
      },
    };

    mockState.primaryEnvironmentId = localEnvId;
    mockState.environments = [
      { environmentId: localEnvId, label: "Local", displayUrl: "http://127.0.0.1:3773" },
      // SSH connections format displayUrl as user@host, which is not a valid HTTP URL.
      { environmentId: teamEnvId, label: "Team SSH", displayUrl: "user@45.143.198.196" },
    ];
    mockState.preparedConnectionsByKey = new Map([[idsKey, preparedAtom]]);
    mockState.sessionStatesByKey = new Map([[idsKey, sessionAtom]]);
    mockState.teamStates = new Map([
      [
        teamEnvId,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: teamId,
            name: "SSH Team",
            defaultViewId: viewId,
            allowMemberCodexLogin: true,
            createdAt: "2026-09-13T07:00:00.000Z",
            updatedAt: "2026-09-13T07:00:00.000Z",
          },
          currentMember: alice,
          members: [alice],
          memberById: new Map([[aliceId, alice]]),
          providers: [antigravityProvider],
        },
      ],
    ]);

    // 1. Before SSH tunnel is prepared, do NOT send `user@host` to syncLocalBinding.
    await using screen = await render(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.syncLocalBindingCalls).toHaveLength(0);

    // 2. First attempt returns synced=false -> schedules automatic backoff retry; unrelated rerenders
    // mid-backoff must NOT bypass the retry timer.
    using _timers = fakeTimers();
    mockState.syncLocalBindingResult = {
      synced: false,
      virtualInstanceIds: [],
      assetsRevision: NonNegativeInt.make(0),
    };
    appAtomRegistry.set(preparedAtom, [
      Option.some({ httpBaseUrl: "http://127.0.0.1:3773" }),
      Option.some({ httpBaseUrl: "http://127.0.0.1:49152" }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.syncLocalBindingCalls).toHaveLength(1);
    expect(mockState.syncLocalBindingCalls[0]?.environmentId).toBe(localEnvId);
    expect(mockState.syncLocalBindingCalls[0]?.input.teamServerUrl).toBe("http://127.0.0.1:49152");
    expect(mockState.syncLocalBindingCalls[0]?.input.providers).toEqual([antigravityProvider]);

    // Trigger an unrelated rerender before the 2s backoff expires: must not fire early.
    mockState.environments = [...mockState.environments];
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockState.syncLocalBindingCalls).toHaveLength(1);

    // Allow the scheduled backoff retry to succeed, and hold it in flight to test overlapping port rotation.
    let releaseAttempt2!: () => void;
    const attempt2Held = new Promise<void>((resolve) => {
      releaseAttempt2 = resolve;
    });
    mockState.syncLocalBindingResult = {
      synced: true,
      virtualInstanceIds: [ProviderInstanceId.make(`team:${teamId}:antigravity`)],
      assetsRevision: NonNegativeInt.make(1),
    };
    mockState.syncLocalBindingGate = () => attempt2Held;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockState.syncLocalBindingCalls).toHaveLength(2);
    expect(mockState.syncLocalBindingCalls[1]?.input.teamServerUrl).toBe("http://127.0.0.1:49152");

    // 3. SSH tunnel port rotates while attempt #2 (port 49152) is still in flight.
    // The coordinator must serialize writes (no concurrent overlap) and write 49153 last.
    appAtomRegistry.set(preparedAtom, [
      Option.some({ httpBaseUrl: "http://127.0.0.1:3773" }),
      Option.some({ httpBaseUrl: "http://127.0.0.1:49153" }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.syncLocalBindingCalls).toHaveLength(2);

    // Hold attempt #3 (port 49153) in flight too, then revert back to 49152 AND bump assetsRevision
    // to verify both A -> B -> A revert reconciliation and in-flight assetsRevision draining.
    let releaseAttempt3!: () => void;
    const attempt3Held = new Promise<void>((resolve) => {
      releaseAttempt3 = resolve;
    });
    mockState.syncLocalBindingGate = () => attempt3Held;
    releaseAttempt2();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.syncLocalBindingCalls).toHaveLength(3);
    expect(mockState.syncLocalBindingCalls[2]?.input.teamServerUrl).toBe("http://127.0.0.1:49153");

    // Revert back to 49152 while 49153 is in flight, and bump assetsRevision to 2.
    const existingTeamState = mockState.teamStates.get(teamEnvId)!;
    mockState.teamStates = new Map([[teamEnvId, { ...existingTeamState, assetsRevision: 2 }]]);
    appAtomRegistry.set(preparedAtom, [
      Option.some({ httpBaseUrl: "http://127.0.0.1:3773" }),
      Option.some({ httpBaseUrl: "http://127.0.0.1:49152" }),
    ]);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.syncLocalBindingCalls).toHaveLength(3);

    // Releasing attempt #3 (49153) must re-write 49152 AND drain assetsRevision 2 (since mock returns 1).
    mockState.syncLocalBindingGate = null;
    releaseAttempt3();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.syncLocalBindingCalls).toHaveLength(4);
    expect(mockState.syncLocalBindingCalls[3]?.input.teamServerUrl).toBe("http://127.0.0.1:49152");
    expect(mockState.notifyLocalAssetsUpdatedCalls).toEqual([
      {
        environmentId: localEnvId,
        input: { teamId, revision: NonNegativeInt.make(2) },
      },
    ]);

    // 4. Transient SSH WebSocket disconnect & reconnect reusing the same sessionId and tunnel
    // port must NOT re-mint a local-sync token or re-sync (which would restart active turns).
    const tokenCountBeforeBlip = mockState.issueLocalSyncTokenCount;
    const syncCountBeforeBlip = mockState.syncLocalBindingCalls.length;
    const savedTeamStates = mockState.teamStates;
    mockState.teamStates = new Map();
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
    mockState.teamStates = savedTeamStates;
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.issueLocalSyncTokenCount).toBe(tokenCountBeforeBlip);
    expect(mockState.syncLocalBindingCalls).toHaveLength(syncCountBeforeBlip);

    // 5. Connected Team Server emitting `team: null` (e.g. teamDeleted) must evict the cached
    // token and fingerprint, so a subsequent active team snapshot mints a fresh token.
    mockState.teamStates = new Map([[teamEnvId, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
    mockState.teamStates = savedTeamStates;
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.issueLocalSyncTokenCount).toBe(tokenCountBeforeBlip + 1);
    expect(mockState.syncLocalBindingCalls).toHaveLength(syncCountBeforeBlip + 1);
  });

  it("waits for preparedConnection on relay-managed Team Servers and re-mints local-sync tokens on DPoP session rotation", async () => {
    vi.clearAllMocks();
    mockState.issueLocalSyncTokenCount = 0;
    mockState.syncLocalBindingCalls = [];
    mockState.notifyLocalAssetsUpdatedCalls = [];
    mockState.syncLocalBindingGate = null;
    mockState.syncLocalBindingResult = null;
    const localEnvId = EnvironmentId.make("local-env-relay");
    const teamEnvId = EnvironmentId.make("team-relay-env");
    const teamId = TeamId.make("team-relay");
    const viewId = TeamViewId.make("view-relay");
    const aliceId = TeamMemberId.make("member-alice-relay");
    const alice: TeamMember = {
      id: aliceId,
      teamId,
      pseudo: "alice" as TeamPseudo,
      role: "regular",
      status: "active",
      createdAt: "2026-09-13T07:00:00.000Z",
      updatedAt: "2026-09-13T07:00:00.000Z",
    };

    const idsKey = `${localEnvId}\n${teamEnvId}`;
    const preparedAtom = Atom.make<unknown>([Option.none(), Option.none()]);
    const sessionAtom = Atom.make<unknown>([
      AsyncResult.success({ sessionId: "local-sess" }),
      AsyncResult.success({ sessionId: "dpop-sess-1" }),
    ]);
    using _cleanup = {
      [Symbol.dispose]() {
        mockState.teamStates = new Map();
        mockState.projects = [];
        mockState.threadShells = [];
        mockState.environments = [];
        mockState.preparedConnectionsByKey = new Map();
        mockState.sessionStatesByKey = new Map();
        mockState.primaryEnvironmentId = null;
        mockState.issueLocalSyncTokenCount = 0;
        mockState.syncLocalBindingCalls = [];
        mockState.notifyLocalAssetsUpdatedCalls = [];
        mockState.syncLocalBindingGate = null;
        mockState.syncLocalBindingResult = null;
      },
    };

    mockState.primaryEnvironmentId = localEnvId;
    mockState.environments = [
      { environmentId: localEnvId, label: "Local", displayUrl: "http://127.0.0.1:3773" },
      // Multi-route relay-managed environment: must wait for preparedConnection instead of falling back to a LAN displayUrl.
      {
        environmentId: teamEnvId,
        label: "Team Relay",
        displayUrl: "http://192.168.1.50:3773",
        relayManaged: true,
      },
    ];
    mockState.preparedConnectionsByKey = new Map([[idsKey, preparedAtom]]);
    mockState.sessionStatesByKey = new Map([[idsKey, sessionAtom]]);
    mockState.teamStates = new Map([
      [
        teamEnvId,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: teamId,
            name: "Relay Team",
            defaultViewId: viewId,
            allowMemberCodexLogin: true,
            createdAt: "2026-09-13T07:00:00.000Z",
            updatedAt: "2026-09-13T07:00:00.000Z",
          },
          currentMember: alice,
          members: [alice],
          memberById: new Map([[aliceId, alice]]),
        },
      ],
    ]);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.syncLocalBindingCalls).toHaveLength(0);

    appAtomRegistry.set(preparedAtom, [
      Option.some({ httpBaseUrl: "http://127.0.0.1:3773" }),
      Option.some({ httpBaseUrl: "https://relay.example.test/team" }),
    ]);
    await vi.waitFor(() => expect(mockState.syncLocalBindingCalls).toHaveLength(1));
    expect(mockState.syncLocalBindingCalls[0]?.input.teamServerUrl).toBe(
      "https://relay.example.test/team",
    );
    expect(mockState.syncLocalBindingCalls[0]?.input.memberToken).toBe("t3local_test_token_1");

    // Seamless DPoP session renewal rotates sessionId without changing httpBaseUrl.
    let releaseAttempt2!: () => void;
    const attempt2Held = new Promise<void>((resolve) => {
      releaseAttempt2 = resolve;
    });
    mockState.syncLocalBindingGate = () => attempt2Held;
    appAtomRegistry.set(sessionAtom, [
      AsyncResult.success({ sessionId: "local-sess" }),
      AsyncResult.success({ sessionId: "dpop-sess-2" }),
    ]);
    await vi.waitFor(() => expect(mockState.syncLocalBindingCalls).toHaveLength(2));
    expect(mockState.syncLocalBindingCalls[1]?.input.teamServerUrl).toBe(
      "https://relay.example.test/team",
    );
    expect(mockState.syncLocalBindingCalls[1]?.input.memberToken).toBe("t3local_test_token_2");

    // Disconnect and reconnect as the same member on a fresh sessionId while attempt #2 is in flight:
    // the new sessionId advances sessionRotationGen so attempt #2 cannot suppress minting token #3.
    const savedTeamStates = mockState.teamStates;
    mockState.teamStates = new Map();
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );
    mockState.teamStates = savedTeamStates;
    appAtomRegistry.set(sessionAtom, [
      AsyncResult.success({ sessionId: "local-sess" }),
      AsyncResult.success({ sessionId: "dpop-sess-3" }),
    ]);
    await screen.rerender(
      <AppAtomRegistryProvider>
        <TeamLocalThreadSyncCoordinator />
      </AppAtomRegistryProvider>,
    );

    mockState.syncLocalBindingGate = null;
    releaseAttempt2();
    await vi.waitFor(() => expect(mockState.syncLocalBindingCalls).toHaveLength(3));
    expect(mockState.syncLocalBindingCalls[2]?.input.memberToken).toBe("t3local_test_token_3");
  });
});
