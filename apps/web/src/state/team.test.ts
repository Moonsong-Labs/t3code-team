import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  ALL_TEAM_ROLES,
  EnvironmentId,
  ProjectId,
  TeamEnvironmentRecordId,
  TeamId,
  TeamMemberId,
  TeamThreadNoteId,
  TeamViewId,
  ThreadId,
  type TeamMember,
  type TeamPseudo,
  type TeamThreadNote,
  type TeamView,
} from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { m } from "~/i18n/messages";
import { teamMissingGitHubComposerBannerItem } from "../components/team/teamComposerBanner";
import { resolveSidebarWorkspaceState } from "../components/team/TeamWorkspaceBar.logic";
import { resolveThreadTeamContext } from "../components/team/threadTeamContext";
import { environmentSummaries } from "./presentation";
import {
  cycleTeamSidebarFilterMode,
  readTeamThreadLocation,
  readTeamThreadNotesForSend,
  readTeamThreadWorkspacePermissions,
  resetAllThreadsAuthorFilter,
  resolveTeamSidebarFilterMode,
  setShowColleaguesThreads,
  setShowFollowedThreads,
  setShowUnreadThreadsOnly,
  setTeamSidebarFilterMode,
  teamEnvironment,
  toggleAllThreadsAuthorExcluded,
  toggleShowColleaguesThreads,
  toggleShowFollowedThreads,
  toggleShowUnreadThreadsOnly,
} from "./team";

const NOW = "2026-01-01T00:00:00.000Z";
const hubEnv = EnvironmentId.make("env-hub");
const localEnv = EnvironmentId.make("env-local");
const runnerEnv = EnvironmentId.make("env-runner");
const teamId = TeamId.make("team-acme");
const viewId = TeamViewId.make("view-default");
const creatorId = TeamMemberId.make("member-creator");
const colleagueId = TeamMemberId.make("member-colleague");

function makeMember(
  id: TeamMemberId,
  pseudo: string,
  role: TeamMember["role"] = "owner",
  status: TeamMember["status"] = "active",
): TeamMember {
  return {
    id,
    teamId,
    pseudo: pseudo as TeamPseudo,
    role,
    status,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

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

function makeTeamState(overrides?: Partial<TeamEnvironmentState>): TeamEnvironmentState {
  const member = overrides?.currentMember ?? makeMember(creatorId, "alice", "owner");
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
    views: [defaultView],
    memberById: new Map([[member.id, member]]),
    viewById: new Map([[defaultView.id, defaultView]]),
    ...overrides,
  };
}

function makeNote(
  id: string,
  threadId: ThreadId,
  status: TeamThreadNote["status"],
): TeamThreadNote {
  return {
    id: TeamThreadNoteId.make(id),
    threadId,
    teamId,
    authorMemberId: colleagueId,
    authorPseudo: "bob" as TeamPseudo,
    authorRole: "regular",
    originalBody: `Body ${id}`,
    originalContentHash: `hash-${id}`,
    editedBody: null,
    editedContentHash: null,
    status,
    anchorTurnId: null,
    anchorSeq: 1,
    includedInTurnId: null,
    resolvedByMemberId: null,
    resolvedByPseudo: null,
    resolvedAt: null,
    createdAt: NOW,
  };
}

function stubWindowStorage(): { readonly store: Map<string, string> } & Disposable {
  const store = new Map<string, string>();
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    },
  });
  return {
    store,
    [Symbol.dispose]() {
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
    },
  };
}

describe("teamThreadLocationAtom & teamThreadWorkspacePermissionsAtom", () => {
  it("returns null from teamThreadLocationAtom for unattributed Personal Team threads and resolves attributed/correlated threads", () => {
    const attributedThread = ThreadId.make("thread-attributed");
    const unattributedThread = ThreadId.make("thread-unattributed");
    const syncedLocalThread = ThreadId.make("thread-local-synced");

    const personalState = makeTeamState({
      team: {
        id: teamId,
        name: "Personal Hub",
        teamType: "personal",
        creatorMemberId: creatorId,
        defaultViewId: viewId,
        createdAt: NOW,
        updatedAt: NOW,
      },
      attributionByThreadId: new Map([
        [
          attributedThread,
          {
            threadId: attributedThread,
            teamId,
            creatorMemberId: creatorId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: hubEnv,
            isLocalSynced: false,
            createdAt: NOW,
          },
        ],
        [
          syncedLocalThread,
          {
            threadId: syncedLocalThread,
            teamId,
            creatorMemberId: creatorId,
            creatorPseudo: "alice" as TeamPseudo,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: localEnv,
            isLocalSynced: true,
            createdAt: NOW,
          },
        ],
      ]),
    });

    const registry = AtomRegistry.make({
      initialValues: [
        [environmentSummaries.connectedEnvironmentIdsAtom, new Set([hubEnv, localEnv])],
        [teamEnvironment.state(hubEnv), AsyncResult.success(personalState)],
        [teamEnvironment.state(localEnv), AsyncResult.success(EMPTY_TEAM_ENVIRONMENT_STATE)],
      ],
    });
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };

    expect(readTeamThreadLocation(hubEnv, unattributedThread, registry)).toBeNull();
    expect(readTeamThreadLocation(hubEnv, attributedThread, registry)).toMatchObject({
      teamEnvironmentId: hubEnv,
      threadId: attributedThread,
    });
    expect(readTeamThreadLocation(localEnv, syncedLocalThread, registry)).toMatchObject({
      teamEnvironmentId: hubEnv,
      threadId: syncedLocalThread,
    });
  });

  it("enforces Personal Team colleague isolation, creator handoff restriction, suspended denial, and Professional admin vs regular permissions", () => {
    const threadId = ThreadId.make("thread-perm-1");
    const makeRegistry = (state: TeamEnvironmentState) =>
      AtomRegistry.make({
        initialValues: [
          [environmentSummaries.connectedEnvironmentIdsAtom, new Set([hubEnv])],
          [teamEnvironment.state(hubEnv), AsyncResult.success(state)],
        ],
      });

    // 1. Personal Team colleague (even with role="owner") has all workspace permissions forced false.
    const colleagueOwner = makeMember(colleagueId, "bob", "owner", "active");
    const personalColleagueReg = makeRegistry(
      makeTeamState({
        team: {
          id: teamId,
          name: "Personal",
          teamType: "personal",
          creatorMemberId: creatorId,
          defaultViewId: viewId,
          createdAt: NOW,
          updatedAt: NOW,
        },
        currentMember: colleagueOwner,
        members: [colleagueOwner],
        memberById: new Map([[colleagueOwner.id, colleagueOwner]]),
      }),
    );
    using _r1 = { [Symbol.dispose]: () => personalColleagueReg.dispose() };
    expect(readTeamThreadWorkspacePermissions(hubEnv, threadId, personalColleagueReg)).toEqual({
      canPost: false,
      canExecute: false,
      canPromoteToProject: false,
      canHandoff: false,
    });

    // 2. Personal Team creator can post/execute/promote, but canHandoff is forced false on Personal Teams.
    const creator = makeMember(creatorId, "alice", "owner", "active");
    const personalCreatorReg = makeRegistry(
      makeTeamState({
        team: {
          id: teamId,
          name: "Personal",
          teamType: "personal",
          creatorMemberId: creatorId,
          defaultViewId: viewId,
          createdAt: NOW,
          updatedAt: NOW,
        },
        currentMember: creator,
      }),
    );
    using _r2 = { [Symbol.dispose]: () => personalCreatorReg.dispose() };
    expect(readTeamThreadWorkspacePermissions(hubEnv, threadId, personalCreatorReg)).toEqual({
      canPost: true,
      canExecute: true,
      canPromoteToProject: true,
      canHandoff: false,
    });

    // 3. Suspended member on Professional Team is denied all permissions on attributed threads.
    const suspended = makeMember(colleagueId, "bob", "admin", "suspended");
    const suspendedReg = makeRegistry(
      makeTeamState({
        currentMember: suspended,
        members: [suspended],
        memberById: new Map([[suspended.id, suspended]]),
        attributionByThreadId: new Map([
          [
            threadId,
            {
              threadId,
              teamId,
              creatorMemberId: creatorId,
              creatorPseudo: "alice" as TeamPseudo,
              viewId,
              locked: false,
              lockedByMemberId: null,
              executionEnvironmentId: hubEnv,
              isLocalSynced: false,
              createdAt: NOW,
            },
          ],
        ]),
      }),
    );
    using _r3 = { [Symbol.dispose]: () => suspendedReg.dispose() };
    expect(readTeamThreadWorkspacePermissions(hubEnv, threadId, suspendedReg)).toEqual({
      canPost: false,
      canExecute: false,
      canPromoteToProject: false,
      canHandoff: false,
    });

    // 4. Professional Team: active regular member can post/execute/handoff, but cannot promoteToProject.
    const regular = makeMember(colleagueId, "bob", "regular", "active");
    const regularReg = makeRegistry(
      makeTeamState({
        currentMember: regular,
        members: [regular],
        memberById: new Map([[regular.id, regular]]),
      }),
    );
    using _r4 = { [Symbol.dispose]: () => regularReg.dispose() };
    expect(readTeamThreadWorkspacePermissions(hubEnv, threadId, regularReg)).toEqual({
      canPost: true,
      canExecute: true,
      canPromoteToProject: false,
      canHandoff: true,
    });

    // 5. Professional Team: active owner can also promoteToProject.
    const ownerReg = makeRegistry(makeTeamState({ currentMember: creator }));
    using _r5 = { [Symbol.dispose]: () => ownerReg.dispose() };
    expect(readTeamThreadWorkspacePermissions(hubEnv, threadId, ownerReg)).toEqual({
      canPost: true,
      canExecute: true,
      canPromoteToProject: true,
      canHandoff: true,
    });
  });
});

describe("readTeamThreadNotesForSend, resolveThreadTeamContext & teamMissingGitHubComposerBannerItem", () => {
  it("excludes isCreatorPersonalProject from both readTeamThreadNotesForSend and resolveThreadTeamContext", () => {
    const personalProjectId = ProjectId.make("proj-personal");
    const sharedProjectId = ProjectId.make("proj-shared");
    const threadId = ThreadId.make("thread-notes-1");
    const pendingNote = makeNote("note-p1", threadId, "pending");
    const acceptedNote = makeNote("note-a1", threadId, "accepted");

    const personalState = makeTeamState({
      team: {
        id: teamId,
        name: "Personal",
        teamType: "personal",
        creatorMemberId: creatorId,
        defaultViewId: viewId,
        createdAt: NOW,
        updatedAt: NOW,
      },
      projectAssignmentByProjectId: new Map([
        [
          sharedProjectId,
          {
            projectId: sharedProjectId,
            teamId,
            defaultViewId: viewId,
            repoIdentityKey: null,
            assignedByMemberId: creatorId,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      ]),
      threadNotesByThreadId: new Map([[threadId, [pendingNote, acceptedNote]]]),
    });

    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>([[hubEnv, personalState]]);
    const registry = AtomRegistry.make({
      initialValues: [[teamEnvironment.state(hubEnv), AsyncResult.success(personalState)]],
    });
    using _cleanup = { [Symbol.dispose]: () => registry.dispose() };

    const unassignedPersonalProject = { id: personalProjectId, environmentId: hubEnv };
    expect(
      resolveThreadTeamContext({
        environmentId: hubEnv,
        threadId,
        project: unassignedPersonalProject,
        teamStates,
      }).teamEnvironmentId,
    ).toBeNull();
    expect(
      readTeamThreadNotesForSend(
        {
          environmentId: hubEnv,
          threadId,
          project: unassignedPersonalProject,
          connectedEnvironmentIds: [hubEnv],
        },
        registry,
      ),
    ).toMatchObject({ teamEnvironmentId: null, pendingNotes: [], acceptedNotes: [] });

    const assignedSharedProject = { id: sharedProjectId, environmentId: hubEnv };
    expect(
      resolveThreadTeamContext({
        environmentId: hubEnv,
        threadId,
        project: assignedSharedProject,
        teamStates,
      }),
    ).toMatchObject({
      teamEnvironmentId: hubEnv,
      pendingNotes: [pendingNote],
      acceptedNotes: [acceptedNote],
    });
    expect(
      readTeamThreadNotesForSend(
        {
          environmentId: hubEnv,
          threadId,
          project: assignedSharedProject,
          connectedEnvironmentIds: [hubEnv],
        },
        registry,
      ),
    ).toMatchObject({
      teamEnvironmentId: hubEnv,
      pendingNotes: [pendingNote],
      acceptedNotes: [acceptedNote],
    });
  });

  it("resolves attached runner threads without project assignment and gates teamMissingGitHubComposerBannerItem", () => {
    const proState = makeTeamState({
      environmentById: new Map([
        [
          runnerEnv,
          {
            id: TeamEnvironmentRecordId.make("runner-rec"),
            teamId,
            environmentId: runnerEnv,
            name: "Runner",
            isDefault: false,
            peerLinkId: runnerEnv,
            accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      ]),
    });
    const context = resolveThreadTeamContext({
      environmentId: runnerEnv,
      threadId: ThreadId.make("runner-thread"),
      project: null,
      teamStates: new Map([
        [hubEnv, proState],
        [runnerEnv, EMPTY_TEAM_ENVIRONMENT_STATE],
      ]),
    });
    expect(context.teamEnvironmentId).toBe(hubEnv);
    expect(context.isViewingOnLocalExecutionEnvironment).toBe(false);

    // Missing GitHub shows warning banner unless autoSharePending or connected without reconnect.
    expect(teamMissingGitHubComposerBannerItem(context, m)?.variant).toBe("warning");
    expect(
      teamMissingGitHubComposerBannerItem({ ...context, autoSharePending: true }, m),
    ).toBeNull();
    expect(
      teamMissingGitHubComposerBannerItem({ teamEnvironmentId: null, teamState: proState }, m),
    ).toBeNull();
    expect(
      teamMissingGitHubComposerBannerItem(
        { teamEnvironmentId: hubEnv, teamState: EMPTY_TEAM_ENVIRONMENT_STATE },
        m,
      ),
    ).toBeNull();

    const connectedIdentity = {
      authMethod: "pat" as const,
      githubLogin: "alice",
      githubName: "Alice",
      githubEmail: "alice@example.com",
      apiBaseUrl: "https://api.github.com",
      connectedAt: NOW,
      updatedAt: NOW,
    };
    expect(
      teamMissingGitHubComposerBannerItem(
        {
          teamEnvironmentId: hubEnv,
          teamState: { ...proState, myGitHubIdentity: connectedIdentity },
        },
        m,
      ),
    ).toBeNull();
    expect(
      teamMissingGitHubComposerBannerItem(
        {
          teamEnvironmentId: hubEnv,
          teamState: {
            ...proState,
            myGitHubIdentity: { ...connectedIdentity, needsReconnect: true },
          },
        },
        m,
      ),
    ).not.toBeNull();

    // Personal colleague never gets the missing-GitHub banner; Personal creator does.
    const personalColleagueState = makeTeamState({
      team: { ...proState.team!, teamType: "personal", creatorMemberId: creatorId },
      currentMember: makeMember(colleagueId, "bob", "owner"),
    });
    expect(
      teamMissingGitHubComposerBannerItem(
        { teamEnvironmentId: hubEnv, teamState: personalColleagueState },
        m,
      ),
    ).toBeNull();
    expect(
      teamMissingGitHubComposerBannerItem(
        {
          teamEnvironmentId: hubEnv,
          teamState: { ...personalColleagueState, currentMember: makeMember(creatorId, "alice") },
        },
        m,
      ),
    ).not.toBeNull();
  });
});

describe("sidebar filter-mode atoms & workspace bar visibility predicates", () => {
  it("keeps mine/unread/all filter modes mutually exclusive and manages excluded authors and followed toggle", () => {
    using storage = stubWindowStorage();
    using _reset = {
      [Symbol.dispose]() {
        setTeamSidebarFilterMode("mine");
        setShowFollowedThreads(true);
        resetAllThreadsAuthorFilter();
      },
    };

    expect(resolveTeamSidebarFilterMode(false, false)).toBe("mine");
    expect(resolveTeamSidebarFilterMode(true, false)).toBe("all");
    expect(resolveTeamSidebarFilterMode(false, true)).toBe("unread");
    expect(resolveTeamSidebarFilterMode(true, true)).toBe("unread");

    // Switching to unread clears showColleagues; switching to all clears unread.
    setTeamSidebarFilterMode("all");
    expect(storage.store.get("t3code:team:show-colleagues-threads")).toBe("true");
    expect(storage.store.get("t3code:team:show-unread-threads-only")).toBe("false");

    setShowUnreadThreadsOnly(true);
    expect(storage.store.get("t3code:team:show-unread-threads-only")).toBe("true");
    expect(storage.store.get("t3code:team:show-colleagues-threads")).toBe("false");

    // Cycling walks unread -> all -> mine -> unread.
    expect(cycleTeamSidebarFilterMode()).toBe("all");
    expect(cycleTeamSidebarFilterMode()).toBe("mine");
    expect(cycleTeamSidebarFilterMode()).toBe("unread");

    // Toggling colleagues out of unread clears unread and enters all.
    expect(toggleShowColleaguesThreads()).toBe(true);
    expect(storage.store.get("t3code:team:show-unread-threads-only")).toBe("false");
    expect(toggleShowUnreadThreadsOnly()).toBe(true);
    expect(storage.store.get("t3code:team:show-colleagues-threads")).toBe("false");
    setShowColleaguesThreads(false);
    expect(storage.store.get("t3code:team:show-unread-threads-only")).toBe("false");

    // Excluded authors toggle and reset cleanly.
    resetAllThreadsAuthorFilter();
    toggleAllThreadsAuthorExcluded("__scheduled__");
    toggleAllThreadsAuthorExcluded(colleagueId);
    expect(JSON.parse(storage.store.get("t3code:team:all-threads-excluded-authors")!)).toEqual([
      "__scheduled__",
      colleagueId,
    ]);
    toggleAllThreadsAuthorExcluded("__scheduled__");
    expect(JSON.parse(storage.store.get("t3code:team:all-threads-excluded-authors")!)).toEqual([
      colleagueId,
    ]);
    resetAllThreadsAuthorFilter();
    expect(storage.store.has("t3code:team:all-threads-excluded-authors")).toBe(false);

    // Followed toggle flips and persists.
    setShowFollowedThreads(true);
    expect(toggleShowFollowedThreads()).toBe(false);
    expect(storage.store.get("t3code:team:show-followed-threads")).toBe("false");
    expect(toggleShowFollowedThreads()).toBe(true);
  });

  it("evaluates sidebar workspace visibility across personal, company, reconnecting, and Personal creator modes", () => {
    const personalProject = { environmentId: localEnv, id: ProjectId.make("personal") };
    const teamProject = {
      environmentId: localEnv,
      id: ProjectId.make("team-project"),
      repositoryIdentity: {
        canonicalKey: "acme/team-project",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/team-project.git",
        },
      },
    };
    const remoteProject = { environmentId: runnerEnv, id: ProjectId.make("remote-project") };
    const projects = [personalProject, teamProject, remoteProject];
    const projectMap = new Map(projects.map((p) => [`${p.environmentId}:${p.id}`, p]));
    const threads = projects.map((p) => ({
      environmentId: p.environmentId,
      projectId: p.id,
      id: ThreadId.make(`thread:${p.id}`),
    }));

    const proState = makeTeamState({
      projectAssignmentByRepoKey: new Map([
        [
          teamProject.repositoryIdentity.canonicalKey,
          {
            projectId: teamProject.id,
            teamId,
            defaultViewId: viewId,
            assignedByMemberId: creatorId,
            repoIdentityKey: teamProject.repositoryIdentity.canonicalKey,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      ]),
      environmentById: new Map([
        [
          runnerEnv,
          {
            id: TeamEnvironmentRecordId.make("runner-rec"),
            teamId,
            environmentId: runnerEnv,
            name: "Runner",
            isDefault: false,
            peerLinkId: runnerEnv,
            accessRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      ]),
      attributionByThreadId: new Map([
        [
          threads[1]!.id,
          {
            threadId: threads[1]!.id,
            teamId,
            creatorMemberId: creatorId,
            creatorPseudo: null,
            viewId,
            locked: false,
            lockedByMemberId: null,
            executionEnvironmentId: localEnv,
            isLocalSynced: true,
            createdAt: NOW,
          },
        ],
      ]),
    });

    // 1. Personal mode (no connected teams): bar hidden, all entities visible.
    const personalOnly = resolveSidebarWorkspaceState({
      states: new Map(),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: true,
      directTeamWeb: false,
    });
    expect(personalOnly.showBar).toBe(false);
    expect(projects.filter(personalOnly.projectVisible).map((p) => p.id)).toEqual([
      "personal",
      "team-project",
      "remote-project",
    ]);

    // 2. Company-only while reconnecting (no snapshots yet): personal items stay hidden.
    const companyReconnecting = resolveSidebarWorkspaceState({
      states: new Map(),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: false,
      directTeamWeb: false,
    });
    expect(projects.filter(companyReconnecting.projectVisible)).toEqual([]);
    expect(threads.filter(companyReconnecting.threadVisible)).toEqual([]);

    // 3. Sole company workspace (personal disabled): bar hidden, personal excluded.
    const soleCompany = resolveSidebarWorkspaceState({
      states: new Map([[hubEnv, proState]]),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: false,
      directTeamWeb: false,
    });
    expect(soleCompany.showBar).toBe(false);
    expect(soleCompany.activeTeam).toBe(teamId);
    expect(projects.filter(soleCompany.projectVisible).map((p) => p.id)).toEqual([
      "team-project",
      "remote-project",
    ]);
    expect(threads.filter(soleCompany.threadVisible).map((t) => t.id)).toEqual([
      "thread:team-project",
      "thread:remote-project",
    ]);

    // 4. Two company workspaces with personal disabled: bar shown, no "me", defaults to first team.
    const otherTeamId = TeamId.make("team-other");
    const twoCompanies = resolveSidebarWorkspaceState({
      states: new Map([
        [hubEnv, proState],
        [
          EnvironmentId.make("other"),
          { ...proState, team: { ...proState.team!, id: otherTeamId, name: "Other" } },
        ],
      ]),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: false,
      directTeamWeb: false,
    });
    expect(twoCompanies.showBar).toBe(true);
    expect(twoCompanies.personalEnabled).toBe(false);
    expect(twoCompanies.activeTeam).toBe(teamId);

    // 5. Personal creator on local host keeps "me" selectable even with personalWorkspaceSetting=false,
    //    unless accessed via directTeamWeb.
    const personalCreatorState: TeamEnvironmentState = {
      ...proState,
      team: { ...proState.team!, teamType: "personal", creatorMemberId: creatorId },
      projectAssignmentByProjectId: new Map([
        [
          teamProject.id,
          {
            projectId: teamProject.id,
            teamId,
            defaultViewId: viewId,
            repoIdentityKey: null,
            assignedByMemberId: creatorId,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      ]),
    };
    const creatorLocal = resolveSidebarWorkspaceState({
      states: new Map([[localEnv, personalCreatorState]]),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: false,
      directTeamWeb: false,
    });
    expect(creatorLocal.personalEnabled).toBe(true);
    expect(creatorLocal.showBar).toBe(true);
    expect(projects.filter(creatorLocal.projectVisible).map((p) => p.id)).toEqual(["personal"]);

    const creatorDirectWeb = resolveSidebarWorkspaceState({
      states: new Map([[localEnv, personalCreatorState]]),
      projects: projectMap,
      selectedTeamId: null,
      personalWorkspaceSetting: false,
      directTeamWeb: true,
    });
    expect(creatorDirectWeb.personalEnabled).toBe(false);
  });
});
