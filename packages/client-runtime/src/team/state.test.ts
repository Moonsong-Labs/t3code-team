import {
  ALL_TEAM_ROLES,
  DEFAULT_TEAM_NOTIFICATION_SOUND,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
  TeamPrepromptId,
  TeamProviderId,
  TeamPseudo,
  TeamSkillId,
  TeamSkillSlug,
  TeamThreadNoteId,
  TeamViewId,
  ThreadId,
  makeTeamAntigravitySeatInstanceId,
  makeTeamMemberCodexInstanceId,
  makeTeamProviderInstanceId,
  type TeamMember,
  type TeamStateStreamEvent,
  type TeamView,
  type TeamWorkspace,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";
import {
  applyTeamStreamEvent,
  canCurrentMemberChangeThreadView,
  canCurrentMemberManageTeamProjects,
  canCurrentMemberConfigurePrivilegedTeamScheduledTask,
  canCurrentMemberCreateTeamScheduledTask,
  canCurrentMemberInterruptThread,
  canCurrentMemberLeaveThreadNote,
  canCurrentMemberManageQueuedRun,
  canCurrentMemberMutateTeamScheduledTask,
  canCurrentMemberPromoteQueuedRun,
  canCurrentMemberResolveThreadNotes,
  canCurrentMemberSteerActiveTurn,
  canCurrentMemberToggleThreadLock,
  countFollowedTeamThreads,
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
  filterProviderEntriesForTeamProject,
  formatTeamThreadTitle,
  hasActiveTeamEnvironment,
  isAntigravitySeatConnectAvailable,
  isDuplicateMirroredLocalTeamThread,
  isFollowingTeamThread,
  isMemberCodexConnectAvailable,
  isTeamColleagueThread,
  isTeamHubOnlyServerConfig,
  isTeamOwnedThread,
  isTeamThreadLocked,
  isTeamThreadUnreadIndicatorEligible,
  isTeamUserOrFollowedThread,
  listAccessibleTeamEnvironments,
  listAccessibleTeamViews,
  listCreatableTeamViews,
  listConnectedTeams,
  listRemoteOnlyTeamProviders,
  resolveCorrelatedLocalSyncedTeamThread,
  resolveOwningTeamEnvironment,
  resolveProjectTeamAssignment,
  resolveTeamForkModelSelection,
  resolveTeamNotificationSoundPreset,
  resolveTeamQueuedRunAuthorPseudo,
  resolveTeamQueuedRunEditLock,
  resolveTeamMessageAuthorPrefix,
  resolveTeamScheduledTaskMeta,
  resolveTeamThreadAcceptedNotes,
  resolveThreadTeamId,
  resolveTeamThreadCreatorPseudo,
  resolveTeamThreadEnvironmentAccessForClient,
  resolveTeamThreadNotes,
  resolveTeamThreadPendingNotes,
  resolveTeamThreadNotificationDecision,
  resolveTeamThreadPostPermission,
  resolveTeamThreadTurnControls,
  resolveTeamThreadView,
  resolveTeamTimelineRevertPermissions,
  scanTeamStateStream,
  shouldNotifyForTeamThread,
  shouldShowThreadInTeamFilter,
  TEAM_SCHEDULED_THREADS_AUTHOR_KEY,
} from "./index.ts";

const envId = EnvironmentId.make("env-team");
const teamId = TeamId.make("team-1");
const viewId = TeamViewId.make("view-default");
const aliceId = TeamMemberId.make("member-alice");
const bobId = TeamMemberId.make("member-bob");
const aliceThreadId = ThreadId.make("thread-alice");
const bobThreadId = ThreadId.make("thread-bob");

const team: TeamWorkspace = {
  creatorMemberId: null,
  teamType: "professional" as const,
  id: teamId,
  name: "Core Team",
  defaultViewId: viewId,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const alice: TeamMember = {
  id: aliceId,
  teamId,
  pseudo: "alice" as TeamPseudo,
  role: "owner",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const defaultView: TeamView = {
  id: viewId,
  teamId,
  name: "Default",
  description: null,
  isDefault: true,
  readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const bob: TeamMember = {
  id: bobId,
  teamId,
  pseudo: "bob" as TeamPseudo,
  role: "regular",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("team client-runtime state and presentation", () => {
  it("gives Personal project administration to the active creator independently of stored roles", () => {
    const personal = {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      team: { ...team, teamType: "personal" as const, creatorMemberId: aliceId },
      currentMember: { ...alice, role: "regular" as const },
    };
    expect(canCurrentMemberManageTeamProjects(personal)).toBe(true);
    expect(
      canCurrentMemberManageTeamProjects({ ...personal, currentMember: { ...bob, role: "owner" } }),
    ).toBe(false);
    expect(
      canCurrentMemberManageTeamProjects({
        ...personal,
        currentMember: { ...alice, status: "suspended" },
      }),
    ).toBe(false);
    expect(canCurrentMemberManageTeamProjects({ ...personal, team, currentMember: alice })).toBe(
      true,
    );
    expect(canCurrentMemberManageTeamProjects({ ...personal, team, currentMember: bob })).toBe(
      false,
    );
  });

  it("keeps upstream turn controls for unattributed private Personal host threads", () => {
    expect(
      resolveTeamThreadTurnControls({
        teamState: {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: { ...team, teamType: "personal", creatorMemberId: aliceId },
          currentMember: alice,
        },
        threadId: aliceThreadId,
      }),
    ).toEqual({
      isTeamThread: false,
      canSteerActiveTurn: true,
      canPromoteQueuedRun: true,
      canInterrupt: true,
      canRespondToRuntimeRequest: true,
      isExplicitAdminInterrupt: false,
    });
  });

  it("short-circuits filtering and formatting in personal mode", () => {
    const personalStates = new Map([[envId, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    expect(hasActiveTeamEnvironment(personalStates)).toBe(false);
    expect(
      resolveTeamThreadCreatorPseudo({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: personalStates,
      }),
    ).toBeNull();
    expect(formatTeamThreadTitle("Fix auth", null)).toBe("Fix auth");
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: personalStates,
        showColleaguesThreads: false,
      }),
    ).toBe(true);
  });

  it("prefixes titles dynamically, reflects pseudo renames, and filters colleagues by default", () => {
    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: aliceThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
          {
            threadId: bobThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [],
      },
    });

    const states = new Map([[envId, state]]);
    expect(hasActiveTeamEnvironment(states)).toBe(true);

    // Bob sees his own thread, not Alice's, when colleagues toggle is off.
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: bobThreadId,
        teamStates: states,
        showColleaguesThreads: false,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: states,
        showColleaguesThreads: false,
      }),
    ).toBe(false);

    // Turning colleagues toggle on reveals Alice's thread.
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: states,
        showColleaguesThreads: true,
      }),
    ).toBe(true);

    // Dynamic pseudo prefixing without mutating stored title.
    const pseudo = resolveTeamThreadCreatorPseudo({
      environmentId: envId,
      threadId: aliceThreadId,
      teamStates: states,
    });
    expect(formatTeamThreadTitle("Fix auth", pseudo)).toBe("alice: Fix auth");

    // Live pseudo update immediately updates displayed prefix.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "memberUpserted",
      payload: { ...alice, pseudo: "alice_core" as TeamPseudo },
    });
    const updatedStates = new Map([[envId, state]]);
    expect(
      formatTeamThreadTitle(
        "Fix auth",
        resolveTeamThreadCreatorPseudo({
          environmentId: envId,
          threadId: aliceThreadId,
          teamStates: updatedStates,
        }),
      ),
    ).toBe("alice_core: Fix auth");
    const scheduledState = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadAttributed",
      payload: { ...state.attributionByThreadId.get(aliceThreadId)!, isScheduled: true },
    });
    expect(
      formatTeamThreadTitle(
        "Fix auth",
        resolveTeamThreadCreatorPseudo({
          teamState: scheduledState,
          threadId: aliceThreadId,
        }),
      ),
    ).toBe("alice_core (scheduled): Fix auth");
  });

  it("syncs follow state, gates notifications, and filters followed threads", () => {
    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: aliceThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
          {
            threadId: bobThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run-alice-1",
            threadId: aliceThreadId,
            authorMemberId: aliceId,
            authorPseudo: alice.pseudo,
            createdAt: "2026-01-01T00:00:03.000Z",
          },
        ],
      },
    });

    // Follow controls apply only to colleagues' threads, never own threads.
    expect(isTeamColleagueThread({ teamState: state, threadId: aliceThreadId })).toBe(true);
    expect(isTeamColleagueThread({ teamState: state, threadId: bobThreadId })).toBe(false);

    // Before following: Bob's own thread notifies, Alice's thread is silenced.
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: bobThreadId,
        latestRunId: "run-bob-1",
      }),
    ).toBe(true);
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-1",
      }),
    ).toBe(false);

    // Follow events for another member are ignored.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadFollowChanged",
      payload: { threadId: bobThreadId, memberId: aliceId, isFollowing: true },
    });
    expect(isFollowingTeamThread({ teamState: state, threadId: bobThreadId })).toBe(false);

    // Bob follows Alice's thread -> notifications enabled, sidebar keeps it visible,
    // and unreadOnly includes unread threads among both Bob's own threads and threads Bob follows.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadFollowChanged",
      payload: { threadId: aliceThreadId, memberId: bobId, isFollowing: true },
    });
    const followedStates = new Map([[envId, state]]);
    expect(isFollowingTeamThread({ teamState: state, threadId: aliceThreadId })).toBe(true);
    expect(countFollowedTeamThreads(followedStates)).toBe(1);
    expect(
      isTeamUserOrFollowedThread({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: followedStates,
      }),
    ).toBe(true);
    expect(
      isTeamUserOrFollowedThread({
        environmentId: envId,
        threadId: bobThreadId,
        teamStates: followedStates,
      }),
    ).toBe(true);
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-1",
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: followedStates,
        showColleaguesThreads: false,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: followedStates,
        showColleaguesThreads: false,
        unreadOnly: true,
        hasUnreadLatestEvent: true,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: bobThreadId,
        teamStates: followedStates,
        showColleaguesThreads: false,
        unreadOnly: true,
        hasUnreadLatestEvent: true,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: bobThreadId,
        teamStates: followedStates,
        showColleaguesThreads: false,
        unreadOnly: true,
        hasUnreadLatestEvent: false,
      }),
    ).toBe(false);

    // Bob unfollows -> silenced again, excluded from unreadOnly even when unread.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadFollowChanged",
      payload: { threadId: aliceThreadId, memberId: bobId, isFollowing: false },
    });
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceThreadId,
        teamStates: new Map([[envId, state]]),
        showColleaguesThreads: false,
        unreadOnly: true,
        hasUnreadLatestEvent: true,
      }),
    ).toBe(false);
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-1",
      }),
    ).toBe(false);

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "turnAttributed",
      payload: {
        turnId: "run-bob-2",
        threadId: aliceThreadId,
        authorMemberId: bobId,
        authorPseudo: bob.pseudo,
        createdAt: "2026-01-01T00:00:05.000Z",
      },
    });
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-bob-2",
      }),
    ).toBe(true);
    // A different later run ID not yet attributed defers (and does not notify).
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-3",
      }),
    ).toBe("defer");
    expect(
      shouldNotifyForTeamThread({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-3",
      }),
    ).toBe(false);

    // A queued follow-up turn by Alice must NOT evict Bob's active run attribution!
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "turnAttributed",
      payload: {
        turnId: "run-alice-3",
        threadId: aliceThreadId,
        authorMemberId: aliceId,
        authorPseudo: alice.pseudo,
        createdAt: "2026-01-01T00:00:06.000Z",
      },
    });
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-bob-2",
      }),
    ).toBe("allow");
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: aliceThreadId,
        latestRunId: "run-alice-3",
      }),
    ).toBe("suppress");

    // Unresolved team state and post-team unattributed threads defer; pre-team legacy threads allow.
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: null,
        threadId: aliceThreadId,
        latestRunId: "run-alice-1",
      }),
    ).toBe("defer");
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: ThreadId.make("thread-brand-new"),
        threadCreatedAt: "2026-01-01T00:01:00.000Z",
      }),
    ).toBe("defer");
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: ThreadId.make("thread-pre-team"),
        threadCreatedAt: "2025-12-31T23:59:00.000Z",
      }),
    ).toBe("allow");

    // countFollowedTeamThreads ignores non-colleague (own) threads even if present in followedThreadIds.
    const pollutedFollowed = new Map([
      [
        envId,
        {
          ...state,
          followedThreadIds: new Set([aliceThreadId, bobThreadId]),
        },
      ],
    ]);
    expect(countFollowedTeamThreads(pollutedFollowed)).toBe(1);
  });

  it.effect(
    "does not emit EMPTY_TEAM_ENVIRONMENT_STATE before the first server snapshot arrives",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<TeamStateStreamEvent>();
        const observed: Array<TeamId | null> = [];
        const collector = yield* scanTeamStateStream(Stream.fromQueue(events)).pipe(
          Stream.tap((next) =>
            Effect.sync(() => {
              observed.push(next.team?.id ?? null);
            }),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );

        // Before any server snapshot arrives, the stream must emit nothing so clients stay deferred.
        yield* Effect.yieldNow;
        expect(observed).toEqual([]);

        yield* Queue.offer(events, {
          version: 1,
          type: "snapshot",
          payload: {
            team,
            currentMember: bob,
            members: [alice, bob],
            views: [defaultView],
            invites: [],
            threadAttributions: [],
            followedThreadIds: [],
            latestTurnAttributions: [],
          },
        });
        yield* Fiber.join(collector);
        expect(observed).toEqual([teamId]);
      }),
  );

  it("hydrates latestTurnByThreadId with the newest ascending turn while retaining older runs", () => {
    const hydrated = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: aliceThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run-bob-active",
            threadId: aliceThreadId,
            authorMemberId: bobId,
            authorPseudo: bob.pseudo,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
          {
            turnId: "run-alice-newest",
            threadId: aliceThreadId,
            authorMemberId: aliceId,
            authorPseudo: alice.pseudo,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
        ],
      },
    });

    expect(hydrated.latestTurnByThreadId.get(aliceThreadId)?.turnId).toBe("run-alice-newest");
    expect(hydrated.turnAuthorByTurnId.get("run-bob-active")?.authorMemberId).toBe(bobId);
    expect(hydrated.turnAuthorByTurnId.get("run-alice-newest")?.authorMemberId).toBe(aliceId);
  });

  it("tracks views, view deletions, thread removal, post permissions, and lock controls", () => {
    const announcementsViewId = TeamViewId.make("view-announcements");
    const announcementsView: TeamView = {
      id: announcementsViewId,
      teamId,
      name: "Announcements",
      description: "Read-only for regulars",
      isDefault: false,
      readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      postRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: aliceThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId: announcementsViewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
          {
            threadId: bobThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId: announcementsViewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
        ],
        followedThreadIds: [aliceThreadId],
        latestTurnAttributions: [],
      },
    });

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "viewUpserted",
      payload: announcementsView,
    });
    expect(state.views.map((view) => view.name)).toEqual(["Default", "Announcements"]);
    expect(resolveTeamThreadView({ teamState: state, threadId: aliceThreadId })?.name).toBe(
      "Announcements",
    );
    expect(listAccessibleTeamViews(state).map((view) => view.id)).toEqual([
      viewId,
      announcementsViewId,
    ]);
    expect(canCurrentMemberChangeThreadView(state)).toBe(false);
    expect(canCurrentMemberToggleThreadLock(state)).toBe(false);

    // Bob cannot post in Alice's thread in Announcements, but can post in his own thread.
    expect(resolveTeamThreadPostPermission({ teamState: state, threadId: aliceThreadId })).toEqual({
      canPost: false,
      blockReason: "view_read_only",
    });
    expect(resolveTeamThreadPostPermission({ teamState: state, threadId: bobThreadId })).toEqual({
      canPost: true,
      blockReason: null,
    });

    // Locking Bob's own thread blocks even Bob.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadAttributed",
      payload: {
        threadId: bobThreadId,
        teamId,
        creatorMemberId: bobId,
        creatorPseudo: bob.pseudo,
        viewId: announcementsViewId,
        locked: true,
        lockedByMemberId: aliceId,
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    });
    expect(isTeamThreadLocked({ teamState: state, threadId: bobThreadId })).toBe(true);
    expect(resolveTeamThreadPostPermission({ teamState: state, threadId: bobThreadId })).toEqual({
      canPost: false,
      blockReason: "locked",
    });

    // threadRemoved evicts attribution and follow state immediately.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadRemoved",
      payload: { threadId: aliceThreadId },
    });
    expect(state.attributionByThreadId.has(aliceThreadId)).toBe(false);
    expect(state.followedThreadIds.has(aliceThreadId)).toBe(false);

    // viewDeleted removes view and reassigns threads back to Default View.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "viewDeleted",
      payload: { viewId: announcementsViewId, fallbackViewId: viewId },
    });
    expect(state.viewById.has(announcementsViewId)).toBe(false);
    expect(state.attributionByThreadId.get(bobThreadId)?.viewId).toBe(viewId);
  });

  it("resolves creator-only Send now, explicit owner/admin Interrupt, and queued run author pseudo", () => {
    const modoId = TeamMemberId.make("member-modo");
    const charlie: TeamMember = {
      id: modoId,
      teamId,
      pseudo: "charlie" as TeamPseudo,
      role: "modo",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const buildState = (currentMember: TeamMember) =>
      applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
        version: 1,
        type: "snapshot",
        payload: {
          team,
          currentMember,
          members: [alice, charlie, bob],
          views: [defaultView],
          invites: [],
          threadAttributions: [
            {
              threadId: aliceThreadId,
              teamId,
              creatorMemberId: aliceId,
              creatorPseudo: alice.pseudo,
              viewId,
              locked: false,
              lockedByMemberId: null,
              createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
              threadId: bobThreadId,
              teamId,
              creatorMemberId: bobId,
              creatorPseudo: bob.pseudo,
              viewId,
              locked: false,
              lockedByMemberId: null,
              createdAt: "2026-01-01T00:00:02.000Z",
            },
          ],
          followedThreadIds: [],
          latestTurnAttributions: [
            {
              turnId: "run-bob-active",
              threadId: bobThreadId,
              authorMemberId: bobId,
              authorPseudo: bob.pseudo,
              createdAt: "2026-01-01T00:00:03.000Z",
            },
            {
              turnId: "run-alice-queued",
              threadId: bobThreadId,
              authorMemberId: aliceId,
              authorPseudo: alice.pseudo,
              createdAt: "2026-01-01T00:00:04.000Z",
            },
            {
              turnId: "msg:msg-charlie-queued",
              threadId: bobThreadId,
              authorMemberId: modoId,
              authorPseudo: charlie.pseudo,
              createdAt: "2026-01-01T00:00:05.000Z",
            },
          ],
        },
      });

    const aliceState = buildState(alice);
    const charlieState = buildState(charlie);
    const bobState = buildState(bob);

    // Queued run author pseudo resolution: shows colleague pseudo, hides thread creator's own queued message.
    expect(
      resolveTeamQueuedRunAuthorPseudo({
        teamState: bobState,
        threadId: bobThreadId,
        runId: "run-alice-queued",
      }),
    ).toBe("alice");
    expect(
      resolveTeamQueuedRunAuthorPseudo({
        teamState: bobState,
        threadId: bobThreadId,
        runId: "run-unattributed",
        userMessageId: "msg-charlie-queued",
      }),
    ).toBe("charlie");
    expect(
      resolveTeamQueuedRunAuthorPseudo({
        teamState: bobState,
        threadId: bobThreadId,
        runId: "run-bob-active",
      }),
    ).toBeNull();

    // Alice (owner) on Bob's thread: cannot Send now / steer, DOES get explicit admin Interrupt!
    expect(
      resolveTeamThreadTurnControls({
        teamState: aliceState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: false,
      canPromoteQueuedRun: false,
      canInterrupt: true,
      canRespondToRuntimeRequest: true,
      isExplicitAdminInterrupt: true,
    });
    expect(canCurrentMemberPromoteQueuedRun({ teamState: aliceState, threadId: bobThreadId })).toBe(
      false,
    );
    expect(canCurrentMemberSteerActiveTurn({ teamState: aliceState, threadId: bobThreadId })).toBe(
      false,
    );
    expect(
      canCurrentMemberInterruptThread({
        teamState: aliceState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({ canInterrupt: true, isExplicitAdminInterrupt: true });

    // Bob (creator) on Bob's thread: can Send now, can steer, normal Interrupt (not explicit admin).
    expect(
      resolveTeamThreadTurnControls({
        teamState: bobState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: true,
      canPromoteQueuedRun: true,
      canInterrupt: true,
      canRespondToRuntimeRequest: true,
      isExplicitAdminInterrupt: false,
    });

    // Charlie (modo) on Bob's UNLOCKED thread: cannot Send now / steer / approve, DOES get explicit Interrupt!
    expect(
      resolveTeamThreadTurnControls({
        teamState: charlieState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: false,
      canPromoteQueuedRun: false,
      canInterrupt: true,
      canRespondToRuntimeRequest: false,
      isExplicitAdminInterrupt: true,
    });
    // On a LOCKED thread, Charlie (modo) CANNOT interrupt; Alice (owner) still gets explicit Interrupt.
    const lockedBobAttribution = {
      ...bobState.attributionByThreadId.get(bobThreadId)!,
      locked: true,
      lockedByMemberId: alice.id,
    };
    const charlieLockedState = applyTeamStreamEvent(charlieState, {
      version: 1,
      type: "threadAttributed",
      payload: lockedBobAttribution,
    });
    expect(
      resolveTeamThreadTurnControls({
        teamState: charlieLockedState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: false,
      canPromoteQueuedRun: false,
      canInterrupt: false,
      canRespondToRuntimeRequest: false,
      isExplicitAdminInterrupt: false,
    });
    const aliceLockedState = applyTeamStreamEvent(aliceState, {
      version: 1,
      type: "threadAttributed",
      payload: lockedBobAttribution,
    });
    expect(
      resolveTeamThreadTurnControls({
        teamState: aliceLockedState,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: false,
      canPromoteQueuedRun: false,
      canInterrupt: true,
      canRespondToRuntimeRequest: true,
      isExplicitAdminInterrupt: true,
    });

    // Regular non-creator (Eve) on Bob's thread: cannot Send now, steer, approve, or interrupt —
    // even if activeRunId is null while Eve has the newest queued turn!
    const eve: TeamMember = {
      id: TeamMemberId.make("member-eve"),
      teamId: team.id,
      pseudo: "eve" as TeamPseudo,
      role: "regular",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const eveState = applyTeamStreamEvent(
      applyTeamStreamEvent(charlieState, {
        version: 1,
        type: "snapshot",
        payload: {
          team,
          currentMember: eve,
          members: [alice, bob, charlie, eve],
          views: [defaultView],
          invites: [],
          threadAttributions: [...charlieState.attributionByThreadId.values()],
          followedThreadIds: [],
          latestTurnAttributions: [...charlieState.turnAuthorByTurnId.values()],
        },
      }),
      {
        version: 1,
        type: "turnAttributed",
        payload: {
          turnId: "run-eve-queued",
          threadId: bobThreadId,
          authorMemberId: eve.id,
          authorPseudo: eve.pseudo,
          createdAt: "2026-01-01T00:05:00.000Z",
        },
      },
    );
    expect(
      resolveTeamThreadTurnControls({
        teamState: eveState,
        threadId: bobThreadId,
        activeRunId: null,
        activeUserMessageId: null,
      }),
    ).toEqual({
      isTeamThread: true,
      canSteerActiveTurn: false,
      canPromoteQueuedRun: false,
      canInterrupt: false,
      canRespondToRuntimeRequest: false,
      isExplicitAdminInterrupt: false,
    });

    // Queued-message notification events are deduplicated by queuedRunId and cleaned up on threadRemoved.
    const queuedNotifEvent = {
      version: 1 as const,
      type: "queuedMessageNotification" as const,
      payload: {
        threadId: bobThreadId,
        queuedRunId: "run-charlie-queued-notif",
        senderMemberId: charlie.id,
        senderPseudo: "charlie",
        recipientMemberIds: [bob.id],
        messagePreview: "Please check tests",
        createdAt: "2026-01-01T00:06:00.000Z",
      },
    };
    const bobWithNotif = applyTeamStreamEvent(bobState, queuedNotifEvent);
    expect(bobWithNotif.queuedMessageNotifications).toHaveLength(1);
    expect(applyTeamStreamEvent(bobWithNotif, queuedNotifEvent)).toBe(bobWithNotif);
    const bobAfterRemove = applyTeamStreamEvent(bobWithNotif, {
      version: 1,
      type: "threadRemoved",
      payload: { threadId: bobThreadId },
    });
    expect(bobAfterRemove.queuedMessageNotifications).toHaveLength(0);

    // Queued run management: Charlie (modo) can edit his own queued message, cancel Alice's (not edit),
    // and Alice (owner) can edit/cancel any.
    expect(
      canCurrentMemberManageQueuedRun({
        teamState: charlieState,
        threadId: bobThreadId,
        runId: "run-unattributed",
        userMessageId: "msg-charlie-queued",
        action: "edit",
      }),
    ).toBe(true);
    expect(
      canCurrentMemberManageQueuedRun({
        teamState: charlieState,
        threadId: bobThreadId,
        runId: "run-alice-queued",
        action: "edit",
      }),
    ).toBe(false);
    expect(
      canCurrentMemberManageQueuedRun({
        teamState: charlieState,
        threadId: bobThreadId,
        runId: "run-alice-queued",
        action: "cancel",
      }),
    ).toBe(true);
    expect(
      canCurrentMemberManageQueuedRun({
        teamState: aliceState,
        threadId: bobThreadId,
        runId: "run-unattributed",
        userMessageId: "msg-charlie-queued",
        action: "edit",
      }),
    ).toBe(true);
    // Timeline revert permissions: regular only own tail; modo delete_only on colleagues; owner edit_and_delete.
    const timelineMessages = [
      { id: "msg-1", runId: "run-bob-active" },
      { id: "msg-2", runId: "run-alice-queued" },
    ];
    expect(
      resolveTeamTimelineRevertPermissions({
        teamState: bobState,
        threadId: bobThreadId,
        messages: timelineMessages,
      }),
    ).toEqual(
      new Map([
        ["msg-1", "none"],
        ["msg-2", "none"],
      ]),
    );
    expect(
      resolveTeamTimelineRevertPermissions({
        teamState: charlieState,
        threadId: bobThreadId,
        messages: timelineMessages,
      }),
    ).toEqual(
      new Map([
        ["msg-1", "delete_only"],
        ["msg-2", "delete_only"],
      ]),
    );
    expect(
      resolveTeamTimelineRevertPermissions({
        teamState: aliceState,
        threadId: bobThreadId,
        messages: timelineMessages,
      }),
    ).toEqual(
      new Map([
        ["msg-1", "edit_and_delete"],
        ["msg-2", "edit_and_delete"],
      ]),
    );

    // Sidebar filters: hiding followed threads in unread/mine and excluding authors/scheduled in all view.
    const aliceColleagueThreadId = ThreadId.make("thread-alice-colleague");
    const scheduledThreadId = ThreadId.make("thread-scheduled-all");
    const bobWithFollow = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "threadFollowChanged",
      payload: {
        threadId: aliceColleagueThreadId,
        memberId: bobId,
        isFollowing: true,
      },
    });
    const bobWithColleagueAndScheduled = applyTeamStreamEvent(
      applyTeamStreamEvent(bobWithFollow, {
        version: 1,
        type: "threadAttributed",
        payload: {
          threadId: aliceColleagueThreadId,
          teamId: team.id,
          creatorMemberId: aliceId,
          creatorPseudo: alice.pseudo,
          viewId: defaultView.id,
          locked: false,
          lockedByMemberId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      }),
      {
        version: 1,
        type: "threadAttributed",
        payload: {
          threadId: scheduledThreadId,
          teamId: team.id,
          ownerKind: "team",
          isScheduled: true,
          creatorMemberId: null,
          creatorPseudo: null,
          viewId: defaultView.id,
          locked: false,
          lockedByMemberId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    );
    const filterTeamStates = new Map([[envId, bobWithColleagueAndScheduled]]);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceColleagueThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: false,
        includeFollowedThreads: true,
      }),
    ).toBe(true);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceColleagueThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: false,
        includeFollowedThreads: false,
      }),
    ).toBe(false);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceColleagueThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: false,
        unreadOnly: true,
        hasUnreadLatestEvent: true,
        includeFollowedThreads: false,
      }),
    ).toBe(false);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: aliceColleagueThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: true,
        excludedAuthorKeys: new Set([aliceId]),
      }),
    ).toBe(false);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: scheduledThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: true,
        excludedAuthorKeys: new Set([TEAM_SCHEDULED_THREADS_AUTHOR_KEY]),
      }),
    ).toBe(false);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: scheduledThreadId,
        teamStates: filterTeamStates,
        showColleaguesThreads: true,
        excludedAuthorKeys: new Set([aliceId]),
      }),
    ).toBe(true);

    // Personal mode remains completely unrestricted and never shows explicit admin Interrupt.
    expect(
      resolveTeamThreadTurnControls({
        teamState: EMPTY_TEAM_ENVIRONMENT_STATE,
        threadId: bobThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toEqual({
      isTeamThread: false,
      canSteerActiveTurn: true,
      canPromoteQueuedRun: true,
      canInterrupt: true,
      canRespondToRuntimeRequest: true,
      isExplicitAdminInterrupt: false,
    });
  });

  it("correlates team projects by repository identity, filters environments by ACL, and tracks live thread notes", () => {
    const teamProjectId = ProjectId.make("proj-team-1");
    const localProjectId = ProjectId.make("proj-local-bob");
    const localEnvId = EnvironmentId.make("env-bob-local");
    const gpuEnvId = EnvironmentId.make("env-gpu-restricted");
    const noteId = TeamThreadNoteId.make("note-1");

    let bobState = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: bobThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: bob.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: localEnvId,
            executionEnvironmentLabel: "Bob Laptop",
            isLocalSynced: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [],
        teamProjects: [],
        environments: [
          {
            id: TeamEnvironmentRecordId.make("env-rec-0"),
            teamId,
            environmentId: envId,
            name: "Default Team Environment",
            isDefault: true,
            peerLinkId: null,
            accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        threadNotes: [],
      },
    });

    // Assign project & correlate Bob's local clone via RepositoryIdentity canonicalKey.
    bobState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "projectAssigned",
      payload: {
        projectId: teamProjectId,
        teamId,
        defaultViewId: viewId,
        repoIdentityKey: "github.com/acme/repo",
        assignedByMemberId: aliceId,
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    });
    const teamStates = new Map([[envId, bobState]]);
    const correlated = resolveProjectTeamAssignment({
      project: {
        id: localProjectId,
        environmentId: localEnvId,
        repositoryIdentity: {
          canonicalKey: "github.com/acme/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/repo.git",
          },
        },
      },
      teamStates,
    });
    expect(correlated?.teamEnvironmentId).toBe(envId);
    expect(correlated?.assignment.projectId).toBe(teamProjectId);

    // Attach restricted GPU env -> hidden from regular Bob's listAccessibleTeamEnvironments.
    bobState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "environmentUpserted",
      payload: {
        id: TeamEnvironmentRecordId.make("env-rec-1"),
        teamId,
        environmentId: gpuEnvId,
        name: "GPU Runner",
        isDefault: false,
        peerLinkId: gpuEnvId,
        accessRule: { roles: ["owner", "admin"], memberIds: [] },
        createdAt: "2026-01-01T00:00:02.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
      },
    });
    expect(listAccessibleTeamEnvironments(bobState).map((env) => env.environmentId)).toEqual([
      envId,
    ]);

    // Notes stream updates + pseudo rename propagation.
    bobState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "threadNoteUpserted",
      payload: {
        id: noteId,
        threadId: bobThreadId,
        teamId,
        authorMemberId: aliceId,
        authorPseudo: alice.pseudo,
        authorRole: "owner",
        originalBody: "Please check edge case X",
        originalContentHash: "hash-x",
        editedBody: null,
        editedContentHash: null,
        status: "pending",
        anchorTurnId: "run-1",
        anchorSeq: 1,
        includedInTurnId: null,
        resolvedByMemberId: null,
        resolvedByPseudo: null,
        resolvedAt: null,
        createdAt: "2026-01-01T00:00:03.000Z",
      },
    });
    expect(resolveTeamThreadNotes({ teamState: bobState, threadId: bobThreadId })).toHaveLength(1);
    expect(
      resolveTeamThreadPendingNotes({ teamState: bobState, threadId: bobThreadId }),
    ).toHaveLength(1);
    expect(
      resolveTeamThreadAcceptedNotes({ teamState: bobState, threadId: bobThreadId }),
    ).toHaveLength(0);
    expect(
      canCurrentMemberResolveThreadNotes({
        teamState: bobState,
        threadId: bobThreadId,
        viewingOnLocalExecutionEnvironment: true,
      }),
    ).toBe(true);

    // Pseudo rename updates cached authorPseudo on notes.
    bobState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "memberUpserted",
      payload: { ...alice, pseudo: "alice-lead" as TeamPseudo },
    });
    expect(
      resolveTeamThreadNotes({ teamState: bobState, threadId: bobThreadId })[0]?.authorPseudo,
    ).toBe("alice-lead");

    // Alice viewing Bob's local thread cannot execute, can leave note.
    const aliceState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: alice,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: bobState.threadAttributions,
        followedThreadIds: [],
        latestTurnAttributions: [],
        teamProjects: bobState.teamProjects,
        environments: bobState.environments,
        threadNotes: resolveTeamThreadNotes({ teamState: bobState, threadId: bobThreadId }),
      },
    });
    expect(
      resolveTeamThreadEnvironmentAccessForClient({
        teamState: aliceState,
        threadId: bobThreadId,
        viewingOnLocalExecutionEnvironment: false,
      }),
    ).toMatchObject({ canExecute: false, reason: "other_member_local" });
    expect(canCurrentMemberLeaveThreadNote({ teamState: aliceState, threadId: bobThreadId })).toBe(
      true,
    );
    expect(
      canCurrentMemberResolveThreadNotes({ teamState: aliceState, threadId: bobThreadId }),
    ).toBe(false);

    // Deleting the note removes it from state.
    bobState = applyTeamStreamEvent(bobState, {
      version: 1,
      type: "threadNoteDeleted",
      payload: { noteId, threadId: bobThreadId },
    });
    expect(resolveTeamThreadNotes({ teamState: bobState, threadId: bobThreadId })).toHaveLength(0);
  });

  it("tracks Milestone 6 providers, skills, pre-prompts, assetsRevision, and strict team:<T>:* provider filtering", () => {
    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: bob,
        members: [alice, bob],
        views: [defaultView],
        invites: [],
        threadAttributions: [],
        followedThreadIds: [],
        latestTurnAttributions: [],
        providers: [],
        skills: [],
        preprompts: [],
        assetsRevision: 0,
      },
    });

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "providerUpserted",
      payload: {
        id: TeamProviderId.make("tp-1"),
        teamId,
        providerInstanceId: ProviderInstanceId.make("team-proxy"),
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Team Claude",
        deliveryStrategy: "proxy",
        hasSecret: true,
        upstreamBaseUrl: "https://proxy.example",
        apiKeyHeader: null,
        apiKeyPrefix: null,
        config: {},
        enabled: true,
        updatedByMemberId: aliceId,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "providerUpserted",
      payload: {
        id: TeamProviderId.make("tp-2"),
        teamId,
        providerInstanceId: ProviderInstanceId.make("team-cursor"),
        driver: ProviderDriverKind.make("cursor"),
        displayName: "Team Cursor",
        deliveryStrategy: "remote-only",
        hasSecret: false,
        upstreamBaseUrl: null,
        apiKeyHeader: null,
        apiKeyPrefix: null,
        config: {},
        enabled: true,
        updatedByMemberId: aliceId,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "skillUpserted",
      payload: {
        id: TeamSkillId.make("sk-1"),
        teamId,
        slug: TeamSkillSlug.make("review"),
        providerDriver: "*",
        skillMd: "---\nname: review\ndescription: Review\n---\nBody",
        references: [],
        enabled: true,
        revision: NonNegativeInt.make(1),
        contentHash: "a".repeat(64),
        updatedByMemberId: aliceId,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "prepromptUpserted",
      payload: {
        id: TeamPrepromptId.make("pp-1"),
        teamId,
        name: "Rules",
        providerDriver: "*",
        injectionScope: "turn",
        content: "Follow rules",
        enabled: true,
        revision: NonNegativeInt.make(2),
        contentHash: "b".repeat(64),
        updatedByMemberId: aliceId,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "assetsUpdated",
      payload: { teamId, revision: NonNegativeInt.make(3) },
    });

    expect(state.providers).toHaveLength(2);
    expect(state.skills).toHaveLength(1);
    expect(state.preprompts).toHaveLength(1);
    expect(state.assetsRevision).toBe(3);

    const teamAssignment = {
      teamEnvironmentId: envId,
      team,
      teamState: state,
      assignment: {
        projectId: ProjectId.make("proj-1"),
        teamId,
        defaultViewId: viewId,
        repoIdentityKey: null,
        assignedByMemberId: aliceId,
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    };
    expect(listRemoteOnlyTeamProviders(teamAssignment).map((p) => p.providerInstanceId)).toEqual([
      "team-cursor",
    ]);

    const personalEntry = { instanceId: ProviderInstanceId.make("codex") };
    const teamProxyEntry = {
      instanceId: makeTeamProviderInstanceId(teamId, ProviderInstanceId.make("team-proxy")),
    };
    const memberCodexEntry = {
      instanceId: makeTeamMemberCodexInstanceId(teamId),
    };
    const otherTeamEntry = {
      instanceId: makeTeamProviderInstanceId(
        TeamId.make("team-other"),
        ProviderInstanceId.make("x"),
      ),
    };

    // Strict isolation on team project: ONLY team:<T>:* is returned (never personal or another team).
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, memberCodexEntry, otherTeamEntry],
        teamAssignment,
      }),
    ).toEqual([teamProxyEntry]);

    // On local execution when allowMemberCodexLogin is enabled, locally connected team:<T>:member-codex
    // is exposed alongside team proxy providers even if remote myCodexAuth is not connected.
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, memberCodexEntry, otherTeamEntry],
        teamAssignment: {
          ...teamAssignment,
          team: { ...teamAssignment.team, allowMemberCodexLogin: true },
        },
        isLocalExecution: true,
      }),
    ).toEqual([teamProxyEntry, memberCodexEntry]);

    // When allowMemberCodexLogin is disabled, local member-codex is never exposed.
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, memberCodexEntry, otherTeamEntry],
        teamAssignment: {
          ...teamAssignment,
          team: { ...teamAssignment.team, allowMemberCodexLogin: false },
        },
        isLocalExecution: true,
      }),
    ).toEqual([teamProxyEntry]);

    // In shared Codex seat mode: exposed on Team Server when automationCodexAuth is connected,
    // hidden on local execution, and never offers personal member-codex connect.
    const sharedCodexAssignment = {
      ...teamAssignment,
      team: {
        ...teamAssignment.team,
        allowMemberCodexLogin: false,
        codexSeatMode: "shared" as const,
      },
      teamState: {
        ...teamAssignment.teamState,
        automationCodexAuth: {
          connected: true,
          accountLabel: "team@acme.example",
          planType: "team",
          connectedAt: teamAssignment.team.createdAt,
          updatedAt: teamAssignment.team.updatedAt,
          updatedByMemberId: teamAssignment.team.creatorMemberId,
        },
      },
    };
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, memberCodexEntry, otherTeamEntry],
        teamAssignment: sharedCodexAssignment,
      }),
    ).toEqual([teamProxyEntry, memberCodexEntry]);
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, memberCodexEntry, otherTeamEntry],
        teamAssignment: sharedCodexAssignment,
        isLocalExecution: true,
      }),
    ).toEqual([teamProxyEntry]);
    expect(isMemberCodexConnectAvailable(sharedCodexAssignment)).toBe(false);
    expect(isMemberCodexConnectAvailable(sharedCodexAssignment, { isLocalExecution: true })).toBe(
      false,
    );

    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, otherTeamEntry],
        teamAssignment: {
          ...teamAssignment,
          team: { ...teamAssignment.team, teamType: "personal" },
        },
      }),
    ).toEqual([personalEntry]);

    // Multi-remote fork checkout (origin=alice/app, remoteCanonicalKeys includes team repo) still resolves to team assignment!
    const stateWithRepoAssignment: TeamEnvironmentState = {
      ...state,
      projectAssignmentByRepoKey: new Map([
        [
          "github.com/acme/shared",
          { ...teamAssignment.assignment, repoIdentityKey: "github.com/acme/shared" },
        ],
      ]),
    };
    const forkAssignment = resolveProjectTeamAssignment({
      project: {
        id: ProjectId.make("proj-local-fork"),
        environmentId: EnvironmentId.make("env-local"),
        repositoryIdentity: {
          canonicalKey: "github.com/alice/app",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@github.com:alice/app.git",
          },
          origin: {
            canonicalKey: "github.com/alice/app",
            remoteUrl: "git@github.com:alice/app.git",
          },
          remoteCanonicalKeys: ["github.com/alice/app", "github.com/acme/shared"],
        },
      },
      teamStates: new Map([[envId, stateWithRepoAssignment]]),
    });
    expect(forkAssignment?.team.id).toBe(teamId);

    // Personal project (teamAssignment = null): hides team:<T>:* instances and keeps personal ones!
    expect(
      filterProviderEntriesForTeamProject({
        entries: [personalEntry, teamProxyEntry, otherTeamEntry],
        teamAssignment: null,
      }),
    ).toEqual([personalEntry]);
  });

  it("restricts unread/Done indicators and bold titles to thread author, latest turn author, and followers", () => {
    const teamId = TeamId.make("team-unread-eligibility");
    const viewId = TeamViewId.make("v-default");
    const aliceId = TeamMemberId.make("m-alice");
    const bobId = TeamMemberId.make("m-bob");
    const now = IsoDateTime.make("2026-12-11T10:00:00.000Z");
    const aliceThread = ThreadId.make("t-alice");
    const bobUnfollowedThread = ThreadId.make("t-bob-unfollowed");
    const bobFollowedThread = ThreadId.make("t-bob-followed");
    const bobWithAliceLastTurn = ThreadId.make("t-bob-alice-turn");

    const state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team: {
          creatorMemberId: aliceId,
          teamType: "professional",
          id: teamId,
          name: "Acme",
          defaultViewId: viewId,
          createdAt: now,
          updatedAt: now,
        },
        currentMember: {
          id: aliceId,
          teamId,
          pseudo: TeamPseudo.make("alice"),
          role: "regular",
          status: "active",
          createdAt: now,
          updatedAt: now,
        },
        members: [],
        invites: [],
        views: [],
        environments: [],
        teamProjects: [],
        threadAttributions: [
          {
            threadId: aliceThread,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: TeamPseudo.make("alice"),
            ownerKind: "member",
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: now,
          },
          {
            threadId: bobUnfollowedThread,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: TeamPseudo.make("bob"),
            ownerKind: "member",
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: now,
          },
          {
            threadId: bobFollowedThread,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: TeamPseudo.make("bob"),
            ownerKind: "member",
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: now,
          },
          {
            threadId: bobWithAliceLastTurn,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: TeamPseudo.make("bob"),
            ownerKind: "member",
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: now,
          },
        ],
        latestTurnAttributions: [
          {
            turnId: "run-bob-1",
            threadId: bobUnfollowedThread,
            authorKind: "member",
            authorMemberId: bobId,
            authorPseudo: TeamPseudo.make("bob"),
            createdAt: now,
          },
          {
            turnId: "run-alice-last",
            threadId: bobWithAliceLastTurn,
            authorKind: "member",
            authorMemberId: aliceId,
            authorPseudo: TeamPseudo.make("alice"),
            createdAt: now,
          },
        ],
        followedThreadIds: [bobFollowedThread],
        threadNotes: [],
        providers: [],
        skills: [],
        preprompts: [],
        assetsRevision: NonNegativeInt.make(0),
        myGitHubIdentity: null,
        automationGitHubIdentity: null,
        githubAppConfig: null,
        scheduledTaskMetas: [],
        pinnedThreads: [],
      },
    });

    expect(
      isTeamThreadUnreadIndicatorEligible({
        teamState: state,
        threadId: aliceThread,
        latestRunId: null,
      }),
    ).toBe(true);
    expect(
      isTeamThreadUnreadIndicatorEligible({
        teamState: state,
        threadId: bobUnfollowedThread,
        latestRunId: "run-bob-1",
      }),
    ).toBe(false);
    expect(
      isTeamThreadUnreadIndicatorEligible({
        teamState: state,
        threadId: bobFollowedThread,
        latestRunId: null,
      }),
    ).toBe(true);
    expect(
      isTeamThreadUnreadIndicatorEligible({
        teamState: state,
        threadId: bobWithAliceLastTurn,
        latestRunId: "run-alice-last",
      }),
    ).toBe(true);
  });

  it("applies member-scoped myGitHubIdentityUpdated and automationGitHubIdentityUpdated stream events", () => {
    const teamId = TeamId.make("team-gh");
    const aliceId = TeamMemberId.make("m-alice");
    const bobId = TeamMemberId.make("m-bob");
    const viewId = TeamViewId.make("v-default");
    const now = IsoDateTime.make("2026-11-26T12:00:00.000Z");

    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team: {
          creatorMemberId: null,
          teamType: "professional" as const,
          id: teamId,
          name: "Acme",
          defaultViewId: viewId,
          createdAt: now,
          updatedAt: now,
        },
        currentMember: {
          id: aliceId,
          teamId,
          pseudo: "alice" as never,
          role: "owner",
          status: "active",
          createdAt: now,
          updatedAt: now,
        },
        members: [],
        invites: [],
        views: [],
        threadAttributions: [],
        followedThreadIds: [],
        latestTurnAttributions: [],
        myGitHubIdentity: null,
        automationGitHubIdentity: null,
      },
    });

    // Event for another member is ignored client-side too (defense in depth)
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "myGitHubIdentityUpdated",
      payload: {
        memberId: bobId,
        identity: {
          authMethod: "pat",
          githubLogin: "bob-gh",
          githubName: "Bob",
          githubEmail: "bob@acme.dev",
          apiBaseUrl: "https://api.github.com",
          connectedAt: now,
          updatedAt: now,
        },
      },
    });
    expect(state.myGitHubIdentity).toBeNull();

    // Event for currentMember updates myGitHubIdentity
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "myGitHubIdentityUpdated",
      payload: {
        memberId: aliceId,
        identity: {
          authMethod: "pat",
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
          apiBaseUrl: "https://api.github.com",
          connectedAt: now,
          updatedAt: now,
        },
      },
    });
    expect(state.myGitHubIdentity?.githubLogin).toBe("alice-gh");

    // Automation account updated and cleared
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "automationGitHubIdentityUpdated",
      payload: {
        identity: {
          authMethod: "github_app",
          githubLogin: "acme-bot",
          githubName: "Acme Bot",
          githubEmail: "bot@acme.dev",
          apiBaseUrl: "https://api.github.com",
          updatedByMemberId: aliceId,
          connectedAt: now,
          updatedAt: now,
        },
      },
    });
    expect(state.automationGitHubIdentity?.githubLogin).toBe("acme-bot");

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "automationGitHubIdentityUpdated",
      payload: { identity: null },
    });
    expect(state.automationGitHubIdentity).toBeNull();

    // GitHub App OAuth config updated & cleared, plus reconnect-required identity update
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "githubAppConfigUpdated",
      payload: {
        config: {
          enabled: true,
          mode: "github_app",
          clientId: "Iv1.test",
          webBaseUrl: "https://github.com",
          apiBaseUrl: "https://api.github.com",
          scopes: "",
          hasClientSecret: true,
          updatedAt: now,
        },
      },
    });
    expect(state.githubAppConfig?.clientId).toBe("Iv1.test");
    expect(state.githubAppConfig?.hasClientSecret).toBe(true);

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "myGitHubIdentityUpdated",
      payload: {
        memberId: aliceId,
        identity: {
          authMethod: "github_app",
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
          apiBaseUrl: "https://api.github.com",
          connectedAt: now,
          updatedAt: now,
          hasRefreshToken: false,
          needsReconnect: true,
          reconnectReason: "GitHub authorization revoked.",
        },
      },
    });
    expect(state.myGitHubIdentity?.needsReconnect).toBe(true);
    expect(state.myGitHubIdentity?.reconnectReason).toBe("GitHub authorization revoked.");

    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "githubAppConfigUpdated",
      payload: { config: null },
    });
    expect(state.githubAppConfig).toBeNull();
  });

  it("handles Milestone 8 team-owned threads, and scheduled-task metadata/RBAC", () => {
    const teamThreadId = ThreadId.make("thread-team-auto-1");
    const taskMinId = ScheduledTaskId.make("task-min");
    const taskElevId = ScheduledTaskId.make("task-elev");
    const secondaryViewId = TeamViewId.make("view-ops");
    const now = IsoDateTime.make("2026-11-26T12:00:00.000Z");
    const modoMember: TeamMember = {
      id: bobId,
      teamId,
      pseudo: "charlie" as TeamPseudo,
      role: "modo",
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    const defaultView: TeamView = {
      id: viewId,
      teamId,
      name: "Default",
      description: null,
      isDefault: true,
      readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      createdAt: now,
      updatedAt: now,
    };
    const opsView: TeamView = {
      id: secondaryViewId,
      teamId,
      name: "Ops",
      description: null,
      isDefault: false,
      readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
      postRule: { roles: ["owner", "admin", "modo"], memberIds: [] },
      createdAt: now,
      updatedAt: now,
    };

    let state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: modoMember,
        members: [alice, modoMember],
        views: [defaultView, opsView],
        invites: [],
        threadAttributions: [
          {
            threadId: teamThreadId,
            teamId,
            ownerKind: "team",
            creatorMemberId: null,
            creatorPseudo: null,
            viewId: secondaryViewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: now,
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run-auto-1",
            threadId: teamThreadId,
            authorKind: "team_automation",
            authorMemberId: null,
            authorPseudo: null,
            createdAt: now,
          },
        ],
        environments: [
          {
            id: TeamEnvironmentRecordId.make("tenv-1"),
            teamId,
            environmentId: envId,
            name: "Team Server",
            isDefault: true,
            peerLinkId: null,
            accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: now,
            updatedAt: now,
          },
        ],
        scheduledTaskMetas: [
          {
            taskId: taskMinId,
            ownerKind: "member",
            ownerMemberId: bobId,
            teamId,
            environmentId: envId,
            viewId: secondaryViewId,
            locked: false,
            mcpAccessLevel: "minimal",
            createdByMemberId: bobId,
            updatedByMemberId: bobId,
            createdAt: now,
            updatedAt: now,
          },
          {
            taskId: taskElevId,
            ownerKind: "team",
            ownerMemberId: null,
            teamId,
            environmentId: envId,
            viewId,
            locked: true,
            mcpAccessLevel: "elevated",
            createdByMemberId: aliceId,
            updatedByMemberId: aliceId,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    });

    // Team-owned thread renders with scheduled prefix, hides by default like colleagues, and produces zero notifications.
    expect(isTeamOwnedThread({ teamState: state, threadId: teamThreadId })).toBe(true);
    expect(isTeamColleagueThread({ teamState: state, threadId: teamThreadId })).toBe(true);
    expect(resolveTeamThreadCreatorPseudo({ teamState: state, threadId: teamThreadId })).toBe(
      "scheduled",
    );
    const teamStates = new Map([[envId, state]]);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: teamThreadId,
        teamStates,
        showColleaguesThreads: false,
      }),
    ).toBe(false);
    expect(
      shouldShowThreadInTeamFilter({
        environmentId: envId,
        threadId: teamThreadId,
        teamStates,
        showColleaguesThreads: true,
      }),
    ).toBe(true);
    expect(
      resolveTeamThreadNotificationDecision({
        teamState: state,
        threadId: teamThreadId,
        latestRunId: "run-auto-1",
      }),
    ).toBe("suppress");

    expect(
      resolveTeamQueuedRunAuthorPseudo({
        teamState: state,
        threadId: teamThreadId,
        runId: "run-auto-1",
      }),
    ).toBe(team.name);

    // Modo cannot steer/promote an active automation turn on the team-owned thread,
    // DOES get explicit Interrupt on an UNLOCKED team-owned thread, and loses Interrupt when LOCKED.
    expect(
      canCurrentMemberSteerActiveTurn({
        teamState: state,
        threadId: teamThreadId,
        activeRunId: "run-auto-1",
      }),
    ).toBe(false);
    expect(
      canCurrentMemberPromoteQueuedRun({
        teamState: state,
        threadId: teamThreadId,
        activeRunId: "run-auto-1",
      }),
    ).toBe(false);
    expect(
      canCurrentMemberInterruptThread({
        teamState: state,
        threadId: teamThreadId,
        activeRunId: "run-auto-1",
      }),
    ).toEqual({ canInterrupt: true, isExplicitAdminInterrupt: true });
    const lockedTeamState = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadAttributed",
      payload: {
        ...state.attributionByThreadId.get(teamThreadId)!,
        locked: true,
        lockedByMemberId: alice.id,
      },
    });
    expect(
      canCurrentMemberInterruptThread({
        teamState: lockedTeamState,
        threadId: teamThreadId,
        activeRunId: "run-auto-1",
      }),
    ).toEqual({ canInterrupt: false, isExplicitAdminInterrupt: false });

    // On a locked member-owned thread before turnAttributed lands, the locked-out regular creator
    // must fail closed for interrupt and runtime-request controls (no speculative creator fallback).
    const lockedMemberThreadId = ThreadId.make("thread-m8-locked-member");
    const lockedMemberState = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadAttributed",
      payload: {
        threadId: lockedMemberThreadId,
        teamId,
        ownerKind: "member",
        creatorMemberId: state.currentMember!.id,
        creatorPseudo: state.currentMember!.pseudo,
        viewId,
        locked: true,
        lockedByMemberId: alice.id,
        executionEnvironmentId: envId,
        executionEnvironmentLabel: "Main Server",
        isLocalSynced: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(
      resolveTeamThreadTurnControls({
        teamState: lockedMemberState,
        threadId: lockedMemberThreadId,
        activeRunId: "run-unattributed-locked",
      }),
    ).toMatchObject({
      canInterrupt: false,
      canRespondToRuntimeRequest: false,
      isExplicitAdminInterrupt: false,
    });

    // Scheduled task RBAC for modo: can create & mutate minimal task, cannot configure privileged or mutate elevated task.
    expect(canCurrentMemberCreateTeamScheduledTask(state, envId)).toBe(true);
    expect(
      canCurrentMemberCreateTeamScheduledTask({ ...state, singleAccountMode: true }, envId),
    ).toBe(true);
    expect(
      canCurrentMemberCreateTeamScheduledTask(
        { ...state, singleAccountMode: true, currentMember: alice },
        envId,
      ),
    ).toBe(true);
    expect(canCurrentMemberConfigurePrivilegedTeamScheduledTask(state)).toBe(false);
    const sharedTeamState = {
      ...state,
      singleAccountMode: true,
      scheduledTaskMetaByTaskId: new Map(state.scheduledTaskMetaByTaskId),
    };
    sharedTeamState.scheduledTaskMetaByTaskId.set(taskMinId, {
      ...state.scheduledTaskMetaByTaskId.get(taskMinId)!,
      ownerKind: "team",
      ownerMemberId: null,
    });
    for (const action of ["manage", "pause", "delete"] as const) {
      expect(
        canCurrentMemberMutateTeamScheduledTask({
          teamState: sharedTeamState,
          taskId: taskMinId,
          environmentId: envId,
          action,
        }),
      ).toBe(true);
      expect(
        canCurrentMemberMutateTeamScheduledTask({
          teamState: sharedTeamState,
          taskId: taskElevId,
          environmentId: envId,
          action,
        }),
      ).toBe(action === "pause");
    }
    expect(
      canCurrentMemberCreateTeamScheduledTask(
        { ...sharedTeamState, currentMember: { ...state.currentMember!, role: "regular" } },
        envId,
      ),
    ).toBe(false);

    expect(
      canCurrentMemberMutateTeamScheduledTask({
        teamState: state,
        taskId: taskMinId,
        environmentId: envId,
      }),
    ).toBe(true);
    expect(
      canCurrentMemberMutateTeamScheduledTask({
        teamState: state,
        taskId: taskElevId,
        environmentId: envId,
      }),
    ).toBe(false);
    // Unhydrated / unattributed task fails closed for modo.
    expect(
      canCurrentMemberMutateTeamScheduledTask({
        teamState: state,
        taskId: ScheduledTaskId.make("task-unhydrated"),
        environmentId: envId,
      }),
    ).toBe(false);
    // Unlocked minimal task bound to a locked thread is NOT mutable by modo.
    const lockedThreadId = ThreadId.make("thread-m8-locked-bound");
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "threadAttributed",
      payload: {
        threadId: lockedThreadId,
        teamId,
        ownerKind: "team",
        creatorMemberId: null,
        creatorPseudo: null,
        viewId,
        locked: true,
        lockedByMemberId: null,
        executionEnvironmentId: envId,
        executionEnvironmentLabel: "Main Server",
        isLocalSynced: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(
      canCurrentMemberMutateTeamScheduledTask({
        teamState: state,
        taskId: taskMinId,
        environmentId: envId,
        boundThreadId: lockedThreadId,
      }),
    ).toBe(false);

    // View deletion reassigns scheduledTaskMeta to fallback view; scheduledTaskMetaDeleted removes it.
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "viewDeleted",
      payload: { viewId: secondaryViewId, fallbackViewId: viewId },
    });
    expect(resolveTeamScheduledTaskMeta(state, taskMinId)?.viewId).toBe(viewId);
    state = applyTeamStreamEvent(state, {
      version: 1,
      type: "scheduledTaskMetaDeleted",
      payload: { taskId: taskMinId },
    });
    expect(resolveTeamScheduledTaskMeta(state, taskMinId)).toBeNull();
  });

  it("resolves per-team notification sound presets, local team-project thread teamIds, and connected teams", () => {
    const teamAId = TeamId.make("team-alpha");
    const teamBId = TeamId.make("team-beta");
    const viewAId = TeamViewId.make("view-alpha");
    const localEnvId = EnvironmentId.make("env-local");
    const teamAEnvId = EnvironmentId.make("env-team-a");
    const teamAEnvMirrorId = EnvironmentId.make("env-team-a-mirror");
    const teamBEnvId = EnvironmentId.make("env-team-b");
    const now = IsoDateTime.make("2026-11-27T10:00:00.000Z");

    // Preset resolution: personal -> classic, unconfigured team -> chime, custom -> configured, off -> off
    expect(
      resolveTeamNotificationSoundPreset({
        teamId: null,
        teamNotificationSounds: { [teamAId]: "bell" },
      }),
    ).toBe("classic");
    expect(resolveTeamNotificationSoundPreset({ teamId: undefined })).toBe("classic");
    expect(
      resolveTeamNotificationSoundPreset({
        teamId: teamAId,
        teamNotificationSounds: {},
      }),
    ).toBe(DEFAULT_TEAM_NOTIFICATION_SOUND);
    expect(
      resolveTeamNotificationSoundPreset({
        teamId: teamAId,
        teamNotificationSounds: { [teamAId]: "marimba", [teamBId]: "off" },
      }),
    ).toBe("marimba");
    expect(
      resolveTeamNotificationSoundPreset({
        teamId: teamBId,
        teamNotificationSounds: { [teamAId]: "marimba", [teamBId]: "off" },
      }),
    ).toBe("off");
    expect(
      resolveTeamNotificationSoundPreset({
        teamId: "toString",
        teamNotificationSounds: {},
      }),
    ).toBe("chime");

    // Thread teamId resolution across remote Team Server, local team-assigned project, synced fallback, and personal
    const repoKey = "github.com/acme/platform";
    const teamProjectAssignment = {
      projectId: ProjectId.make("proj-remote"),
      teamId: teamAId,
      defaultViewId: viewAId,
      repoIdentityKey: repoKey,
      assignedByMemberId: aliceId,
      createdAt: now,
      updatedAt: now,
    };
    const syncedLocalThreadId = ThreadId.make("thread-local-synced");
    const teamAState: TeamEnvironmentState = {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      team: {
        creatorMemberId: null,
        teamType: "professional" as const,
        id: teamAId,
        name: "Alpha",
        defaultViewId: viewAId,
        createdAt: now,
        updatedAt: now,
      },
      teamProjects: [teamProjectAssignment],
      projectAssignmentByProjectId: new Map([
        [teamProjectAssignment.projectId, teamProjectAssignment],
      ]),
      projectAssignmentByRepoKey: new Map([[repoKey, teamProjectAssignment]]),
      attributionByThreadId: new Map([
        [
          syncedLocalThreadId,
          {
            threadId: syncedLocalThreadId,
            teamId: teamAId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId: viewAId,
            locked: false,
            lockedByMemberId: null,
            isLocalSynced: true,
            createdAt: now,
          },
        ],
      ]),
    };
    const teamBState = {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      team: {
        creatorMemberId: null,
        teamType: "professional" as const,
        id: teamBId,
        name: "Beta",
        defaultViewId: TeamViewId.make("view-beta"),
        createdAt: now,
        updatedAt: now,
      },
    };
    const teamStates = new Map([
      [localEnvId, EMPTY_TEAM_ENVIRONMENT_STATE],
      [teamAEnvId, teamAState],
      [teamAEnvMirrorId, teamAState],
      [teamBEnvId, teamBState],
    ]);

    // 1. Remote Team Server thread -> resolves teamAId
    expect(
      resolveThreadTeamId({
        environmentId: teamAEnvId,
        threadId: ThreadId.make("thread-remote-1"),
        teamStates,
      }),
    ).toBe(teamAId);

    // 2. Local thread on a project correlated with Team A -> resolves teamAId
    expect(
      resolveThreadTeamId({
        environmentId: localEnvId,
        threadId: ThreadId.make("thread-local-team-project"),
        project: {
          id: ProjectId.make("proj-local-clone"),
          environmentId: localEnvId,
          repositoryIdentity: {
            canonicalKey: "local/platform",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/platform.git",
            },
            displayName: "platform",
            origin: { canonicalKey: repoKey, host: "github.com", owner: "acme", repo: "platform" },
          } as never,
        },
        teamStates,
      }),
    ).toBe(teamAId);

    // 3. Local-synced thread without repositoryIdentity -> resolves via isLocalSynced attribution fallback
    // only when executionEnvironmentId matches (or is unset).
    expect(
      resolveThreadTeamId({
        environmentId: localEnvId,
        threadId: syncedLocalThreadId,
        project: { id: ProjectId.make("proj-uncorrelated"), environmentId: localEnvId },
        teamStates,
      }),
    ).toBe(teamAId);

    const otherLocalEnvId = EnvironmentId.make("env-other-local");
    const pinnedSyncedThreadId = ThreadId.make("thread-local-synced-pinned");
    const teamStatesWithPinned = new Map(teamStates);
    teamStatesWithPinned.set(teamAEnvId, {
      ...teamAState,
      attributionByThreadId: new Map([
        ...teamAState.attributionByThreadId,
        [
          pinnedSyncedThreadId,
          {
            threadId: pinnedSyncedThreadId,
            teamId: teamAId,
            creatorMemberId: aliceId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId: viewAId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: localEnvId,
            isLocalSynced: true,
            createdAt: now,
          },
        ],
      ]),
    });
    expect(
      resolveThreadTeamId({
        environmentId: localEnvId,
        threadId: pinnedSyncedThreadId,
        project: { id: ProjectId.make("proj-uncorrelated"), environmentId: localEnvId },
        teamStates: teamStatesWithPinned,
      }),
    ).toBe(teamAId);
    expect(
      resolveThreadTeamId({
        environmentId: otherLocalEnvId,
        threadId: pinnedSyncedThreadId,
        project: { id: ProjectId.make("proj-uncorrelated"), environmentId: otherLocalEnvId },
        teamStates: teamStatesWithPinned,
      }),
    ).toBeNull();

    // 4. Personal local thread -> null
    expect(
      resolveThreadTeamId({
        environmentId: localEnvId,
        threadId: ThreadId.make("thread-personal-1"),
        project: { id: ProjectId.make("proj-personal"), environmentId: localEnvId },
        teamStates,
      }),
    ).toBeNull();

    // Connected team list deduplicates by team.id and excludes personal environments
    expect(listConnectedTeams(teamStates).map((entry) => entry.team.id)).toEqual([
      teamAId,
      teamBId,
    ]);
  });

  it("P1-5/P1-6/P1-7: resolves t3runner owning teams, teamHubOnly configs, local fork provider isolation, and mirrored local thread deduplication", () => {
    const hubEnvId = EnvironmentId.make("env-hub");
    const runnerEnvId = EnvironmentId.make("env-runner");
    const localEnvId = EnvironmentId.make("env-alice-local");
    const teamId = TeamId.make("team-multi-env");
    const viewId = TeamViewId.make("view-default");
    const aliceId = TeamMemberId.make("member-alice");
    const bobId = TeamMemberId.make("member-bob");
    const now = "2026-11-26T12:00:00.000Z";

    const alice = {
      id: aliceId,
      teamId,
      pseudo: "alice" as TeamPseudo,
      role: "owner" as const,
      status: "active" as const,
      createdAt: now,
      updatedAt: now,
    };
    const teamWorkspace = {
      creatorMemberId: null,
      teamType: "professional" as const,
      id: teamId,
      name: "Hub Team",
      defaultViewId: viewId,
      createdAt: now,
      updatedAt: now,
    };
    const syncedThreadId = ThreadId.make("thread-alice-local-synced");
    const bobSyncedThreadId = ThreadId.make("thread-bob-local-synced");
    const hubState = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team: teamWorkspace,
        currentMember: alice,
        members: [alice],
        views: [
          {
            id: viewId,
            teamId,
            name: "Default",
            description: null,
            isDefault: true,
            readRule: { roles: ["owner", "admin", "modo", "regular"], memberIds: [] },
            postRule: { roles: ["owner", "admin", "modo", "regular"], memberIds: [] },
            createdAt: now,
            updatedAt: now,
          },
        ],
        invites: [],
        threadAttributions: [
          {
            threadId: syncedThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId,
            locked: true,
            lockedByMemberId: aliceId,
            executionEnvironmentId: localEnvId,
            executionEnvironmentLabel: "Alice Laptop",
            isLocalSynced: true,
            createdAt: now,
          },
          {
            threadId: bobSyncedThreadId,
            teamId,
            creatorMemberId: bobId,
            creatorPseudo: "bob" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: EnvironmentId.make("env-bob-local"),
            executionEnvironmentLabel: "Bob Laptop",
            isLocalSynced: true,
            createdAt: now,
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [],
        teamProjects: [],
        environments: [
          {
            id: TeamEnvironmentRecordId.make("te-hub"),
            teamId,
            environmentId: hubEnvId,
            name: "Hub",
            isDefault: true,
            peerLinkId: null,
            accessRule: { roles: ["owner", "admin", "modo", "regular"], memberIds: [] },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: TeamEnvironmentRecordId.make("te-runner"),
            teamId,
            environmentId: runnerEnvId,
            name: "Shared Runner",
            isDefault: false,
            peerLinkId: null,
            accessRule: { roles: ["owner", "admin", "modo", "regular"], memberIds: [] },
            createdAt: now,
            updatedAt: now,
          },
        ],
        providers: [
          {
            id: "tp-remote" as never,
            teamId,
            providerInstanceId: ProviderInstanceId.make("claude-remote"),
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Remote Claude",
            deliveryStrategy: "remote-only",
            upstreamBaseUrl: null,
            apiKeyHeader: null,
            apiKeyPrefix: null,
            hasSecret: true,
            config: {},
            enabled: true,
            updatedByMemberId: aliceId,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "tp-proxy" as never,
            teamId,
            providerInstanceId: ProviderInstanceId.make("codex-proxy"),
            driver: ProviderDriverKind.make("codex"),
            displayName: "Team Codex Proxy",
            deliveryStrategy: "proxy",
            upstreamBaseUrl: "https://proxy.example.com",
            apiKeyHeader: "authorization",
            apiKeyPrefix: "Bearer ",
            hasSecret: true,
            config: {},
            enabled: true,
            updatedByMemberId: aliceId,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
    });
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([
      [hubEnvId, hubState],
      [runnerEnvId, EMPTY_TEAM_ENVIRONMENT_STATE],
      [localEnvId, EMPTY_TEAM_ENVIRONMENT_STATE],
    ]);

    // P1-5: resolveOwningTeamEnvironment resolves both direct hub and attached t3runner.
    expect(
      resolveOwningTeamEnvironment({ environmentId: hubEnvId, teamStates })?.teamEnvironmentId,
    ).toBe(hubEnvId);
    expect(
      resolveOwningTeamEnvironment({ environmentId: runnerEnvId, teamStates })?.teamEnvironmentId,
    ).toBe(hubEnvId);
    expect(resolveOwningTeamEnvironment({ environmentId: localEnvId, teamStates })).toBeNull();
    expect(
      isTeamHubOnlyServerConfig({
        environment: { capabilities: { teamHubOnly: true } },
      } as never),
    ).toBe(true);
    expect(
      isTeamHubOnlyServerConfig({
        environment: { capabilities: {} },
      } as never),
    ).toBe(false);

    // P1-6: Local fork excludes remote-only and personal providers and picks compatible team provider.
    const remoteTeamInstanceId = ProviderInstanceId.make(`team:${teamId}:claude-remote`);
    const proxyTeamInstanceId = ProviderInstanceId.make(`team:${teamId}:codex-proxy`);
    const personalInstanceId = ProviderInstanceId.make("codex");
    const sourceRemoteSelection = {
      instanceId: remoteTeamInstanceId,
      model: "claude-sonnet-4-6",
    };
    const localProviders = [
      {
        instanceId: personalInstanceId,
        driver: "codex" as const,
        enabled: true,
        status: "ready" as const,
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      },
      {
        instanceId: remoteTeamInstanceId,
        driver: "claudeAgent" as const,
        enabled: true,
        status: "ready" as const,
        models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
      },
      {
        instanceId: proxyTeamInstanceId,
        driver: "codex" as const,
        enabled: true,
        status: "ready" as const,
        models: [{ slug: "gpt-5.4-team", name: "GPT-5.4 Team" }],
      },
    ];
    expect(
      resolveTeamForkModelSelection({
        sourceModelSelection: sourceRemoteSelection,
        targetProviders: localProviders as never,
        teamState: hubState,
        isLocalTarget: true,
      }),
    ).toEqual({
      instanceId: proxyTeamInstanceId,
      model: "gpt-5.4-team",
    });
    // When only remote-only / personal providers exist on local target, returns null (blocks invalid fork).
    expect(
      resolveTeamForkModelSelection({
        sourceModelSelection: sourceRemoteSelection,
        targetProviders: localProviders.slice(0, 2) as never,
        teamState: hubState,
        isLocalTarget: true,
      }),
    ).toBeNull();
    const personalHubState = {
      ...hubState,
      views: hubState.views.map((view) => ({
        ...view,
        readRule: { all: true, roles: [], memberIds: [] },
      })),
      team: { ...hubState.team!, teamType: "personal" as const },
    };
    expect(listCreatableTeamViews(personalHubState)).toEqual([]);
    expect(listCreatableTeamViews(personalHubState, true).length).toBeGreaterThan(0);
    const creatorState = {
      ...personalHubState,
      team: { ...personalHubState.team, creatorMemberId: alice.id },
    };
    expect(listCreatableTeamViews(creatorState).length).toBeGreaterThan(0);
    const promotedColleague = {
      ...creatorState,
      currentMember: { ...alice, id: bob.id, role: "owner" as const },
    };
    expect(listCreatableTeamViews(promotedColleague)).toEqual([]);
    expect(
      resolveTeamForkModelSelection({
        sourceModelSelection: sourceRemoteSelection,
        targetProviders: localProviders as never,
        teamState: personalHubState,
        isLocalTarget: true,
      }),
    ).toEqual({ instanceId: personalInstanceId, model: "gpt-5.4" });
    expect(
      resolveTeamForkModelSelection({
        sourceModelSelection: sourceRemoteSelection,
        targetProviders: localProviders as never,
        teamState: personalHubState,
        isLocalTarget: false,
      }),
    ).toBeNull();
    // Remote target preserves remote-only team provider.
    expect(
      resolveTeamForkModelSelection({
        sourceModelSelection: sourceRemoteSelection,
        targetProviders: localProviders as never,
        teamState: hubState,
        isLocalTarget: false,
      }),
    ).toEqual(sourceRemoteSelection);

    // P1-7: Mirrored row deduplication & local row team metadata hydration.
    const liveLocalThreadKeys = new Set([`${localEnvId}\0${syncedThreadId}`]);
    expect(
      isDuplicateMirroredLocalTeamThread({
        environmentId: hubEnvId,
        threadId: syncedThreadId,
        teamStates,
        liveLocalThreadKeys,
      }),
    ).toBe(true);
    // Not a duplicate when local thread is absent (e.g. viewing from another device).
    expect(
      isDuplicateMirroredLocalTeamThread({
        environmentId: hubEnvId,
        threadId: syncedThreadId,
        teamStates,
        liveLocalThreadKeys: new Set(),
      }),
    ).toBe(false);
    // Colleague's local-synced thread is never hidden.
    expect(
      isDuplicateMirroredLocalTeamThread({
        environmentId: hubEnvId,
        threadId: bobSyncedThreadId,
        teamStates,
        liveLocalThreadKeys,
      }),
    ).toBe(false);
    const correlated = resolveCorrelatedLocalSyncedTeamThread({
      environmentId: localEnvId,
      threadId: syncedThreadId,
      teamStates,
    });
    expect(correlated?.teamEnvironmentId).toBe(hubEnvId);
    expect(correlated?.attribution.locked).toBe(true);
    expect(correlated?.attribution.creatorPseudo).toBe("alice");

    const runnerTeamStates = new Map(teamStates).set(hubEnvId, {
      ...hubState,
      attributionByThreadId: new Map(hubState.attributionByThreadId).set(syncedThreadId, {
        ...correlated!.attribution,
        isLocalSynced: false,
        executionEnvironmentId: runnerEnvId,
      }),
    });
    expect(
      resolveCorrelatedLocalSyncedTeamThread({
        environmentId: runnerEnvId,
        threadId: syncedThreadId,
        teamStates: runnerTeamStates,
      })?.teamEnvironmentId,
    ).toBe(hubEnvId);

    const member = hubState.currentMember!;
    const snooze = {
      threadId: syncedThreadId,
      snoozedUntil: "2026-11-29T00:00:00Z",
      snoozedAt: now,
      lastSnoozeWakeAt: null,
    };
    const snoozed = applyTeamStreamEvent(hubState, {
      version: 1,
      type: "threadSnoozeChanged",
      payload: { memberId: member.id, threadId: syncedThreadId, snooze },
    });
    expect(snoozed.snoozedByThreadId.get(syncedThreadId)).toEqual(snooze);
    const pin = { threadId: syncedThreadId, pinnedAt: now, pinOrderKey: "a0" };
    const pinned = applyTeamStreamEvent(hubState, {
      version: 1,
      type: "threadPinUpdated",
      payload: { memberId: member.id, threadId: syncedThreadId, pin },
    });
    expect(pinned.pinnedByThreadId.get(syncedThreadId)).toEqual(pin);
    const visited = applyTeamStreamEvent(hubState, {
      version: 1,
      type: "threadVisitUpdated",
      payload: { memberId: member.id, threadId: syncedThreadId, lastVisitedAt: now },
    });
    expect(visited.visitedByThreadId.get(syncedThreadId)).toBe(now);
    expect(
      applyTeamStreamEvent(hubState, {
        version: 1,
        type: "threadVisitUpdated",
        payload: {
          memberId: TeamMemberId.make("other"),
          threadId: syncedThreadId,
          lastVisitedAt: now,
        },
      }),
    ).toBe(hubState);
    expect(
      applyTeamStreamEvent(visited, {
        version: 1,
        type: "threadRemoved",
        payload: { threadId: syncedThreadId },
      }).visitedByThreadId.has(syncedThreadId),
    ).toBe(false);
    expect(
      applyTeamStreamEvent(
        { ...EMPTY_TEAM_ENVIRONMENT_STATE, pinnedByThreadId: new Map([[syncedThreadId, pin]]) },
        { version: 1, type: "threadRemoved", payload: { threadId: syncedThreadId } },
      ).pinnedByThreadId.size,
    ).toBe(0);
    expect(
      applyTeamStreamEvent(hubState, {
        version: 1,
        type: "threadPinUpdated",
        payload: { memberId: TeamMemberId.make("other"), threadId: syncedThreadId, pin },
      }),
    ).toBe(hubState);
    expect(
      applyTeamStreamEvent(pinned, {
        version: 1,
        type: "threadRemoved",
        payload: { threadId: syncedThreadId },
      }).pinnedByThreadId.has(syncedThreadId),
    ).toBe(false);
    expect(
      applyTeamStreamEvent(snoozed, {
        version: 1,
        type: "threadFollowChanged",
        payload: { memberId: member.id, threadId: syncedThreadId, isFollowing: false },
      }).snoozedByThreadId.has(syncedThreadId),
    ).toBe(false);
  });

  it("resolves pseudo prefix for non-creator messages on colleague and team threads", () => {
    const teamId = TeamId.make("team-msg-author");
    const viewId = TeamViewId.make("view-msg-author");
    const alanId = TeamMemberId.make("member-alan");
    const eloisId = TeamMemberId.make("member-elois");
    const alanThreadId = ThreadId.make("thread-alan");
    const teamThreadId = ThreadId.make("thread-team-owned");

    const state = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team: {
          id: teamId,
          name: "Moonsong",
          teamType: "professional",
          creatorMemberId: alanId,
          defaultViewId: viewId,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        currentMember: {
          id: eloisId,
          teamId,
          pseudo: TeamPseudo.make("elois"),
          role: "admin",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        members: [
          {
            id: alanId,
            teamId,
            pseudo: TeamPseudo.make("alan"),
            role: "owner",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: eloisId,
            teamId,
            pseudo: TeamPseudo.make("elois"),
            role: "admin",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        views: [],
        invites: [],
        threadAttributions: [
          {
            threadId: alanThreadId,
            teamId,
            ownerKind: "member",
            creatorMemberId: alanId,
            creatorPseudo: TeamPseudo.make("alan"),
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: EnvironmentId.make("env-1"),
            executionEnvironmentLabel: "Main",
            isLocalSynced: false,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            threadId: teamThreadId,
            teamId,
            ownerKind: "team",
            creatorMemberId: null,
            creatorPseudo: null,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: EnvironmentId.make("env-1"),
            executionEnvironmentLabel: "Main",
            isLocalSynced: false,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run-legacy-elois",
            threadId: alanThreadId,
            authorMemberId: eloisId,
            authorPseudo: TeamPseudo.make("elois"),
            createdAt: "2026-01-01T00:01:00.000Z",
          },
        ],
      },
    });

    // Creator's own message on their thread has no prefix.
    expect(
      resolveTeamMessageAuthorPrefix({
        teamState: state,
        threadId: alanThreadId,
        message: {
          id: "msg-1",
          context: { teamAuthor: { memberId: alanId, pseudo: "alan" } },
        },
      }),
    ).toBeNull();

    // Colleague posting on Alan's thread gets prefixed with their pseudo.
    expect(
      resolveTeamMessageAuthorPrefix({
        teamState: state,
        threadId: alanThreadId,
        message: {
          id: "msg-2",
          context: {
            teamAuthor: { memberId: eloisId, pseudo: "elois", threadCreatorPseudo: "alan" },
          },
        },
      }),
    ).toBe("elois");

    // Pre-existing turn without message.context.teamAuthor falls back to turnAuthorByTurnId.
    expect(
      resolveTeamMessageAuthorPrefix({
        teamState: state,
        threadId: alanThreadId,
        message: {
          id: "msg-legacy",
          runId: "run-legacy-elois",
        },
      }),
    ).toBe("elois");

    // Member posting on a team-owned thread gets prefixed too.
    expect(
      resolveTeamMessageAuthorPrefix({
        teamState: state,
        threadId: teamThreadId,
        message: {
          id: "msg-3",
          context: { teamAuthor: { memberId: alanId, pseudo: "alan" } },
        },
      }),
    ).toBe("alan");
  });

  it("tracks queued-run edit locks in team state and hides Send now from creator during colleague active turns", () => {
    const aliceId = TeamMemberId.make("member-lock-alice");
    const bobId = TeamMemberId.make("member-lock-bob");
    const lockThreadId = ThreadId.make("thread-lock-1");
    let aliceState = applyTeamStreamEvent(EMPTY_TEAM_ENVIRONMENT_STATE, {
      version: 1,
      type: "snapshot",
      payload: {
        team,
        currentMember: { ...alice, id: aliceId },
        members: [
          { ...alice, id: aliceId },
          { ...bob, id: bobId },
        ],
        views: [defaultView],
        invites: [],
        threadAttributions: [
          {
            threadId: lockThreadId,
            teamId,
            creatorMemberId: aliceId,
            creatorPseudo: alice.pseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        followedThreadIds: [],
        latestTurnAttributions: [
          {
            turnId: "run-bob-active",
            threadId: lockThreadId,
            authorMemberId: bobId,
            authorPseudo: bob.pseudo,
            createdAt: "2026-01-01T00:01:00.000Z",
          },
        ],
      },
    });

    // Alice created the thread, but Bob owns the running turn -> Alice cannot Send now / steer.
    expect(
      canCurrentMemberPromoteQueuedRun({
        teamState: aliceState,
        threadId: lockThreadId,
        activeRunId: "run-bob-active",
      }),
    ).toBe(false);
    // Once idle (no active run), Alice (creator) can promote again.
    expect(
      canCurrentMemberPromoteQueuedRun({
        teamState: aliceState,
        threadId: lockThreadId,
      }),
    ).toBe(true);

    // Bob's lock is visible to Alice; Alice's own lock resolves to null.
    aliceState = applyTeamStreamEvent(aliceState, {
      version: 1,
      type: "queuedRunEditLockChanged",
      payload: {
        threadId: lockThreadId,
        runId: "run-q-1",
        lock: {
          threadId: lockThreadId,
          runId: "run-q-1",
          memberId: bobId,
          pseudo: bob.pseudo,
          lockedAt: "2026-01-01T00:02:00.000Z",
        },
      },
    });
    expect(
      resolveTeamQueuedRunEditLock({
        teamState: aliceState,
        threadId: lockThreadId,
        runId: "run-q-1",
      })?.pseudo,
    ).toBe("bob");
    aliceState = applyTeamStreamEvent(aliceState, {
      version: 1,
      type: "queuedRunEditLockChanged",
      payload: {
        threadId: lockThreadId,
        runId: "run-q-2",
        lock: {
          threadId: lockThreadId,
          runId: "run-q-2",
          memberId: aliceId,
          pseudo: alice.pseudo,
          lockedAt: "2026-01-01T00:02:00.000Z",
        },
      },
    });
    expect(
      resolveTeamQueuedRunEditLock({
        teamState: aliceState,
        threadId: lockThreadId,
        runId: "run-q-2",
      }),
    ).toBeNull();
    aliceState = applyTeamStreamEvent(aliceState, {
      version: 1,
      type: "queuedRunEditLockChanged",
      payload: { threadId: lockThreadId, runId: "run-q-1", lock: null },
    });
    expect(
      resolveTeamQueuedRunEditLock({
        teamState: aliceState,
        threadId: lockThreadId,
        runId: "run-q-1",
      }),
    ).toBeNull();
  });

  it("filters Antigravity team seat entries and connect prompts across shared and per_member modes", () => {
    const teamId = TeamId.make("team-agy");
    const teamEnvId = EnvironmentId.make("env-team-agy");
    const seatId = makeTeamAntigravitySeatInstanceId(teamId);
    const personalId = ProviderInstanceId.make("antigravity");
    const entries = [
      { instanceId: seatId, driverKind: ProviderDriverKind.make("antigravity") },
      { instanceId: personalId, driverKind: ProviderDriverKind.make("antigravity") },
    ];
    const baseTeam: TeamWorkspace = {
      id: teamId,
      name: "Agy Team",
      teamType: "professional",
      creatorMemberId: TeamMemberId.make("member-owner"),
      defaultViewId: TeamViewId.make("view-default"),
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    };
    const makeAssignment = (
      seatMode: "disabled" | "shared" | "per_member",
      opts: {
        readonly sharedConnected?: boolean;
        readonly memberConnected?: boolean;
        readonly singleAccountMode?: boolean;
      } = {},
    ) => ({
      team: { ...baseTeam, antigravitySeatMode: seatMode },
      teamEnvironmentId: teamEnvId,
      teamState: {
        ...EMPTY_TEAM_ENVIRONMENT_STATE,
        team: { ...baseTeam, antigravitySeatMode: seatMode },
        singleAccountMode: opts.singleAccountMode ?? true,
        sharedAntigravityAuth: opts.sharedConnected
          ? {
              connected: true,
              accountEmail: "team@acme.example",
              updatedByMemberId: null,
              connectedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
            }
          : null,
        myAntigravityAuth: opts.memberConnected
          ? {
              connected: true,
              accountEmail: "alice@acme.example",
              connectedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
              updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
            }
          : null,
      },
      assignment: {
        projectId: ProjectId.make("proj-agy"),
        teamId,
        defaultViewId: TeamViewId.make("view-default"),
        repoIdentityKey: "github.com/acme/agy",
        assignedByMemberId: TeamMemberId.make("member-owner"),
        createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      },
    });

    // Shared mode: visible on Team Server when connected, never on local execution.
    const sharedConnected = makeAssignment("shared", { sharedConnected: true });
    expect(
      filterProviderEntriesForTeamProject({
        entries,
        teamAssignment: sharedConnected,
        isLocalExecution: false,
      }).map((entry) => entry.instanceId),
    ).toEqual([seatId]);
    expect(
      filterProviderEntriesForTeamProject({
        entries,
        teamAssignment: sharedConnected,
        isLocalExecution: true,
      }),
    ).toEqual([]);
    expect(
      isAntigravitySeatConnectAvailable(makeAssignment("shared", { sharedConnected: false }), {
        isLocalExecution: false,
      }),
    ).toBe(false);

    // Per-member mode: visible on Team Server only when member is connected; prompts when not.
    const perMemberDisconnected = makeAssignment("per_member", { memberConnected: false });
    expect(
      filterProviderEntriesForTeamProject({
        entries,
        teamAssignment: perMemberDisconnected,
        isLocalExecution: false,
      }),
    ).toEqual([]);
    expect(
      isAntigravitySeatConnectAvailable(perMemberDisconnected, { isLocalExecution: false }),
    ).toBe(true);
    expect(
      isAntigravitySeatConnectAvailable(perMemberDisconnected, {
        isLocalExecution: true,
        localAntigravityConnected: false,
      }),
    ).toBe(true);
    expect(
      isAntigravitySeatConnectAvailable(perMemberDisconnected, {
        isLocalExecution: true,
        localAntigravityConnected: true,
      }),
    ).toBe(false);

    const perMemberConnected = makeAssignment("per_member", { memberConnected: true });
    expect(
      filterProviderEntriesForTeamProject({
        entries,
        teamAssignment: perMemberConnected,
        isLocalExecution: false,
      }).map((entry) => entry.instanceId),
    ).toEqual([seatId]);
    expect(isAntigravitySeatConnectAvailable(perMemberConnected, { isLocalExecution: false })).toBe(
      false,
    );
  });
});
