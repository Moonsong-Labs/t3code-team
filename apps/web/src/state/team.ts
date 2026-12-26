import { resolveThreadTeamContext } from "../components/team/threadTeamContext";
import { useAtomValue } from "@effect/atom-react";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  canCurrentMemberChangeThreadView,
  canCurrentMemberToggleThreadLock,
  createTeamEnvironmentAtoms,
  EMPTY_TEAM_ENVIRONMENT_STATE,
  isCreatorPersonalProject,
  isFollowingTeamThread,
  isTeamColleagueThread,
  isTeamThreadLocked,
  listAccessibleTeamEnvironments,
  listAccessibleTeamViews,
  previewTeamInviteEffect,
  redeemTeamInviteAndConnectEffect,
  resolveCorrelatedLocalSyncedTeamThread,
  resolveProjectTeamAssignment,
  resolveTeamThreadAcceptedNotes,
  resolveTeamThreadCreatorPseudo,
  resolveTeamThreadEnvironmentAccessForClient,
  resolveTeamThreadPendingNotes,
  resolveTeamThreadPostPermission,
  resolveTeamThreadTurnControls,
  resolveTeamThreadView,
  TEAM_THREAD_ENV_ACCESS_ALLOWED,
  TEAM_THREAD_POST_ALLOWED,
  TEAM_THREAD_TURN_CONTROLS_DEFAULT,
  type ResolvedProjectTeamAssignment,
  type TeamEnvironmentState,
  type TeamInviteJoinInput,
  type TeamInvitePreviewInput,
  type TeamThreadPostPermission,
  type TeamThreadTurnControls,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  canManageTeamProjects,
  type TeamEnvironment,
  isTeamAdminRole,
  type TeamThreadEnvironmentAccess,
  type TeamThreadNote,
  type TeamView,
  type TeamViewId,
} from "@t3tools/contracts/team";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironments } from "./environments";
import { environmentSummaries } from "./presentation";

const SHOW_COLLEAGUES_THREADS_STORAGE_KEY = "t3code:team:show-colleagues-threads";
const SHOW_UNREAD_THREADS_ONLY_STORAGE_KEY = "t3code:team:show-unread-threads-only";
const SHOW_FOLLOWED_THREADS_STORAGE_KEY = "t3code:team:show-followed-threads";
const ALL_THREADS_EXCLUDED_AUTHORS_STORAGE_KEY = "t3code:team:all-threads-excluded-authors";

function readStoredBoolean(key: string, defaultValue = false): boolean {
  if (typeof window === "undefined") return defaultValue;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return defaultValue;
    return raw === "true";
  } catch {
    return defaultValue;
  }
}

function readStoredStringSet(key: string): ReadonlySet<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((entry): entry is string => typeof entry === "string"));
  } catch {
    return new Set();
  }
}

function writeStoredStringSet(key: string, values: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (values.size === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, JSON.stringify([...values]));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function writeStoredBoolean(key: string, value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

const initialUnreadOnly = readStoredBoolean(SHOW_UNREAD_THREADS_ONLY_STORAGE_KEY);
const initialShowColleagues = initialUnreadOnly
  ? false
  : readStoredBoolean(SHOW_COLLEAGUES_THREADS_STORAGE_KEY);

const showColleaguesThreadsAtom = Atom.make(initialShowColleagues).pipe(
  Atom.keepAlive,
  Atom.withLabel("team:show-colleagues-threads"),
);

const showUnreadThreadsOnlyAtom = Atom.make(initialUnreadOnly).pipe(
  Atom.keepAlive,
  Atom.withLabel("team:show-unread-threads-only"),
);

const showFollowedThreadsAtom = Atom.make(
  readStoredBoolean(SHOW_FOLLOWED_THREADS_STORAGE_KEY, true),
).pipe(Atom.keepAlive, Atom.withLabel("team:show-followed-threads"));

const excludedAllThreadsAuthorsAtom = Atom.make<ReadonlySet<string>>(
  readStoredStringSet(ALL_THREADS_EXCLUDED_AUTHORS_STORAGE_KEY),
).pipe(Atom.keepAlive, Atom.withLabel("team:all-threads-excluded-authors"));

export function useShowColleaguesThreads(): boolean {
  return useAtomValue(showColleaguesThreadsAtom);
}

export function setShowColleaguesThreads(next: boolean): void {
  appAtomRegistry.set(showColleaguesThreadsAtom, next);
  writeStoredBoolean(SHOW_COLLEAGUES_THREADS_STORAGE_KEY, next);
  // Keep sidebar filter modes mutually exclusive so toggling colleagues never gets stuck in unread-only.
  appAtomRegistry.set(showUnreadThreadsOnlyAtom, false);
  writeStoredBoolean(SHOW_UNREAD_THREADS_ONLY_STORAGE_KEY, false);
}

export function toggleShowColleaguesThreads(): boolean {
  const next = !appAtomRegistry.get(showColleaguesThreadsAtom);
  setShowColleaguesThreads(next);
  return next;
}

export type TeamSidebarFilterMode = "mine" | "unread" | "all";

export function resolveTeamSidebarFilterMode(
  showColleagues: boolean,
  showUnreadOnly: boolean,
): TeamSidebarFilterMode {
  if (showUnreadOnly) return "unread";
  if (showColleagues) return "all";
  return "mine";
}

export function useTeamSidebarFilterMode(): TeamSidebarFilterMode {
  const showColleagues = useShowColleaguesThreads();
  const showUnreadOnly = useShowUnreadThreadsOnly();
  return resolveTeamSidebarFilterMode(showColleagues, showUnreadOnly);
}

export function setTeamSidebarFilterMode(mode: TeamSidebarFilterMode): void {
  if (mode === "unread") {
    setShowUnreadThreadsOnly(true);
    return;
  }
  setShowColleaguesThreads(mode === "all");
}

export function cycleTeamSidebarFilterMode(): TeamSidebarFilterMode {
  const current = resolveTeamSidebarFilterMode(
    appAtomRegistry.get(showColleaguesThreadsAtom),
    appAtomRegistry.get(showUnreadThreadsOnlyAtom),
  );
  const next: TeamSidebarFilterMode =
    current === "mine" ? "unread" : current === "unread" ? "all" : "mine";
  setTeamSidebarFilterMode(next);
  return next;
}

export function useShowUnreadThreadsOnly(): boolean {
  return useAtomValue(showUnreadThreadsOnlyAtom);
}

export function setShowUnreadThreadsOnly(next: boolean): void {
  appAtomRegistry.set(showUnreadThreadsOnlyAtom, next);
  writeStoredBoolean(SHOW_UNREAD_THREADS_ONLY_STORAGE_KEY, next);
  if (next) {
    appAtomRegistry.set(showColleaguesThreadsAtom, false);
    writeStoredBoolean(SHOW_COLLEAGUES_THREADS_STORAGE_KEY, false);
  }
}

export function toggleShowUnreadThreadsOnly(): boolean {
  const next = !appAtomRegistry.get(showUnreadThreadsOnlyAtom);
  setShowUnreadThreadsOnly(next);
  return next;
}

export function useShowFollowedThreads(): boolean {
  return useAtomValue(showFollowedThreadsAtom);
}

export function setShowFollowedThreads(next: boolean): void {
  appAtomRegistry.set(showFollowedThreadsAtom, next);
  writeStoredBoolean(SHOW_FOLLOWED_THREADS_STORAGE_KEY, next);
}

export function toggleShowFollowedThreads(): boolean {
  const next = !appAtomRegistry.get(showFollowedThreadsAtom);
  setShowFollowedThreads(next);
  return next;
}

export function useExcludedAllThreadsAuthors(): ReadonlySet<string> {
  return useAtomValue(excludedAllThreadsAuthorsAtom);
}

export function setExcludedAllThreadsAuthors(next: ReadonlySet<string>): void {
  const copy = new Set(next);
  appAtomRegistry.set(excludedAllThreadsAuthorsAtom, copy);
  writeStoredStringSet(ALL_THREADS_EXCLUDED_AUTHORS_STORAGE_KEY, copy);
}

export function toggleAllThreadsAuthorExcluded(authorKey: string): void {
  const current = appAtomRegistry.get(excludedAllThreadsAuthorsAtom);
  const next = new Set(current);
  if (next.has(authorKey)) {
    next.delete(authorKey);
  } else {
    next.add(authorKey);
  }
  setExcludedAllThreadsAuthors(next);
}

export function resetAllThreadsAuthorFilter(): void {
  setExcludedAllThreadsAuthors(new Set());
}

export const teamEnvironment = createTeamEnvironmentAtoms(connectionAtomRuntime);

/** Returns null while the environment's team state stream has not resolved yet. */
export function readTeamEnvironmentStateFromRegistry(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): TeamEnvironmentState | null {
  const result = registry.get(teamEnvironment.state(environmentId));
  return result._tag === "Success" ? result.value : null;
}

const emptyTeamResultAtom = Atom.make<AsyncResult.AsyncResult<TeamEnvironmentState, unknown>>(
  AsyncResult.success(EMPTY_TEAM_ENVIRONMENT_STATE),
).pipe(Atom.withLabel("team:empty-state"));

const teamStatesByEnvironmentAtom = environmentAtomList("team:states", (environmentId) =>
  teamEnvironment.state(environmentId),
);

const teamStatesMapAtom = Atom.family((idsKey: string) =>
  Atom.make((get): ReadonlyMap<EnvironmentId, TeamEnvironmentState> => {
    const map = new Map<EnvironmentId, TeamEnvironmentState>();
    if (idsKey.length === 0) return map;
    const ids = idsKey.split("\n") as Array<EnvironmentId>;
    const results = get(teamStatesByEnvironmentAtom(idsKey));
    for (let index = 0; index < ids.length; index += 1) {
      const environmentId = ids[index]!;
      const result = results[index];
      if (result?._tag === "Success") {
        map.set(environmentId, result.value);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`team:states-map:${idsKey}`)),
);

const connectedTeamStatesAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, TeamEnvironmentState> => {
    const connectedIds = [...get(environmentSummaries.connectedEnvironmentIdsAtom)];
    return get(teamStatesMapAtom(environmentIdsKey(connectedIds)));
  },
).pipe(Atom.withLabel("team:connected-states"));

const teamThreadLocationAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const separatorIndex = threadKey.indexOf("\0");
    if (separatorIndex === -1) return null;
    const environmentId = threadKey.slice(0, separatorIndex) as EnvironmentId;
    const threadId = threadKey.slice(separatorIndex + 1) as ThreadId;
    const result = get(teamEnvironment.state(environmentId));
    if (result._tag === "Success" && result.value.team !== null) {
      if (
        result.value.team.teamType === "personal" &&
        !result.value.attributionByThreadId.has(threadId)
      ) {
        return null;
      }
      return { teamState: result.value, teamEnvironmentId: environmentId, threadId };
    }
    const correlated = resolveCorrelatedLocalSyncedTeamThread({
      environmentId,
      threadId,
      teamStates: get(connectedTeamStatesAtom),
    });
    return correlated ? { ...correlated, threadId } : null;
  }).pipe(Atom.withLabel(`team:thread-location:${threadKey}`)),
);

const teamThreadCreatorPseudoAtom = Atom.family((threadKey: string) =>
  Atom.make((get): string | null => {
    const location = get(teamThreadLocationAtom(threadKey));
    return location === null ? null : resolveTeamThreadCreatorPseudo(location);
  }).pipe(Atom.withLabel(`team:thread-creator-pseudo:${threadKey}`)),
);

const FOLLOW_STATE_NONE = {
  canFollow: false,
  isFollowing: false,
  targetTeamEnvironmentId: null,
} as const;

const teamThreadFollowStateAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const location = get(teamThreadLocationAtom(threadKey));
    if (location === null || !isTeamColleagueThread(location)) return FOLLOW_STATE_NONE;
    return {
      canFollow: true,
      isFollowing: isFollowingTeamThread(location),
      targetTeamEnvironmentId: location.teamEnvironmentId,
    } as const;
  }).pipe(Atom.withLabel(`team:thread-follow-state:${threadKey}`)),
);

export function readTeamThreadLocation(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  return registry.get(teamThreadLocationAtom(`${environmentId}\0${threadId}`));
}

export function readIsPersonalTeamPeerThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  const location = readTeamThreadLocation(environmentId, threadId);
  return location?.teamState.team?.teamType === "personal" && isTeamColleagueThread(location);
}

export function useTeamThreadLocation(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  return useAtomValue(
    teamThreadLocationAtom(
      environmentId === null || threadId === null ? "" : `${environmentId}\0${threadId}`,
    ),
  );
}

export function useTeamEnvironmentState(environmentId: EnvironmentId | null): TeamEnvironmentState {
  const result = useAtomValue(
    environmentId === null ? emptyTeamResultAtom : teamEnvironment.state(environmentId),
  );
  return result._tag === "Success" ? result.value : EMPTY_TEAM_ENVIRONMENT_STATE;
}

export function useCanManageTeamServerSetting(environmentId: EnvironmentId | null): boolean {
  const teamState = useTeamEnvironmentState(environmentId);
  if (teamState.team === null) return true;
  return (
    teamState.currentMember !== null &&
    teamState.currentMember.status === "active" &&
    isTeamAdminRole(teamState.currentMember.role)
  );
}

export function useTeamStatesByEnvironment(): ReadonlyMap<EnvironmentId, TeamEnvironmentState> {
  const { environments } = useEnvironments();
  const connectedIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  return useAtomValue(teamStatesMapAtom(environmentIdsKey(connectedIds)));
}

export function useTeamThreadCreatorPseudo(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string | null {
  return useAtomValue(teamThreadCreatorPseudoAtom(`${environmentId}\0${threadId}`));
}

export function useTeamThreadFollowState(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(teamThreadFollowStateAtom(`${environmentId}\0${threadId}`));
}

export function readTeamThreadFollowActionState(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly isFollowing: boolean } | null {
  const state = appAtomRegistry.get(teamThreadFollowStateAtom(`${environmentId}\0${threadId}`));
  if (state.targetTeamEnvironmentId === null) return null;
  const canMutate = appAtomRegistry.get(
    state.isFollowing
      ? teamEnvironment.unfollowThread.permissionAtom(state.targetTeamEnvironmentId)
      : teamEnvironment.followThread.permissionAtom(state.targetTeamEnvironmentId),
  );
  if (!canMutate) return null;
  return { isFollowing: state.isFollowing };
}

export interface TeamThreadAccessViewState {
  readonly isTeamThread: boolean;
  readonly teamEnvironmentId: EnvironmentId | null;
  readonly view: TeamView | null;
  readonly locked: boolean;
  readonly canChangeView: boolean;
  readonly canToggleLock: boolean;
  readonly accessibleViews: ReadonlyArray<TeamView>;
}

const EMPTY_THREAD_ACCESS_STATE: TeamThreadAccessViewState = {
  isTeamThread: false,
  teamEnvironmentId: null,
  view: null,
  locked: false,
  canChangeView: false,
  canToggleLock: false,
  accessibleViews: [],
};

const teamThreadAccessStateAtom = Atom.family((threadKey: string) =>
  Atom.make((get): TeamThreadAccessViewState => {
    const location = get(teamThreadLocationAtom(threadKey));
    if (location === null) return EMPTY_THREAD_ACCESS_STATE;
    const { teamState, teamEnvironmentId, threadId } = location;
    return {
      isTeamThread: true,
      teamEnvironmentId,
      view: resolveTeamThreadView({ teamState, threadId }),
      locked: isTeamThreadLocked({ teamState, threadId }),
      canChangeView: canCurrentMemberChangeThreadView(teamState, threadId),
      canToggleLock: canCurrentMemberToggleThreadLock(teamState, threadId),
      accessibleViews: listAccessibleTeamViews(teamState),
    };
  }).pipe(Atom.withLabel(`team:thread-access-state:${threadKey}`)),
);

const teamThreadPostPermissionAtom = Atom.family((threadKey: string) =>
  Atom.make((get): TeamThreadPostPermission => {
    const location = get(teamThreadLocationAtom(threadKey));
    return location === null ? TEAM_THREAD_POST_ALLOWED : resolveTeamThreadPostPermission(location);
  }).pipe(Atom.withLabel(`team:thread-post-permission:${threadKey}`)),
);

export function useTeamThreadAccessState(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): TeamThreadAccessViewState {
  return useAtomValue(teamThreadAccessStateAtom(`${environmentId}\0${threadId}`));
}

export function useTeamThreadPostPermission(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): TeamThreadPostPermission {
  return useAtomValue(teamThreadPostPermissionAtom(`${environmentId}\0${threadId}`));
}

export function readTeamThreadPostPermission(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): TeamThreadPostPermission {
  return appAtomRegistry.get(teamThreadPostPermissionAtom(`${environmentId}\0${threadId}`));
}

export interface TeamThreadWorkspacePermissions {
  readonly canPost: boolean;
  readonly canExecute: boolean;
  readonly canPromoteToProject: boolean;
  readonly canHandoff: boolean;
}

const TEAM_THREAD_WORKSPACE_PERMISSIONS_ALLOWED: TeamThreadWorkspacePermissions = {
  canPost: true,
  canExecute: true,
  canPromoteToProject: true,
  canHandoff: true,
};

const teamThreadWorkspacePermissionsAtom = Atom.family((threadKey: string) =>
  Atom.make((get): TeamThreadWorkspacePermissions => {
    const separatorIndex = threadKey.indexOf("\0");
    if (separatorIndex === -1) return TEAM_THREAD_WORKSPACE_PERMISSIONS_ALLOWED;
    const environmentId = threadKey.slice(0, separatorIndex) as EnvironmentId;
    const directResult = get(teamEnvironment.state(environmentId));
    const directState = directResult._tag === "Success" ? directResult.value : null;
    const directTeam = directState?.team ?? null;
    const location = get(teamThreadLocationAtom(threadKey));
    if (location === null && directTeam === null) {
      return TEAM_THREAD_WORKSPACE_PERMISSIONS_ALLOWED;
    }
    const teamState = location?.teamState ?? directState;
    const team = teamState?.team ?? directTeam;
    const currentMember = teamState?.currentMember ?? null;
    const isActiveMember =
      team !== null &&
      currentMember !== null &&
      currentMember.teamId === team.id &&
      currentMember.status === "active";
    const isPersonalCreator =
      team?.teamType === "personal" && isActiveMember && currentMember.id === team.creatorMemberId;
    const canPost =
      location !== null
        ? resolveTeamThreadPostPermission(location).canPost
        : team?.teamType === "personal"
          ? isPersonalCreator
          : isActiveMember;
    const canExecute =
      location !== null
        ? resolveTeamThreadEnvironmentAccessForClient({
            teamState: location.teamState,
            threadId: location.threadId,
            viewingOnLocalExecutionEnvironment: location.teamEnvironmentId !== environmentId,
          }).canExecute
        : team?.teamType === "personal"
          ? isPersonalCreator
          : isActiveMember;
    const isTeamAdmin =
      team === null
        ? true
        : team.teamType === "personal"
          ? isPersonalCreator
          : isActiveMember && canManageTeamProjects(currentMember.role);
    return {
      canPost,
      canExecute,
      canPromoteToProject: canPost && canExecute && isTeamAdmin,
      canHandoff: canPost && canExecute && directTeam?.teamType !== "personal",
    };
  }).pipe(Atom.withLabel(`team:thread-workspace-permissions:${threadKey}`)),
);

export function readTeamThreadWorkspacePermissions(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): TeamThreadWorkspacePermissions {
  return registry.get(teamThreadWorkspacePermissionsAtom(`${environmentId}\0${threadId}`));
}

export function useTeamThreadWorkspacePermissions(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): TeamThreadWorkspacePermissions {
  const key = environmentId != null && threadId != null ? `${environmentId}\0${threadId}` : "";
  return useAtomValue(teamThreadWorkspacePermissionsAtom(key));
}

export function useTeamThreadTurnControls(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activeRunId?: string | null;
  readonly activeUserMessageId?: string | null;
  readonly activeMessageContextAuthorMemberId?: string | null;
}): TeamThreadTurnControls {
  const directTeamState = useTeamEnvironmentState(input.environmentId);
  const teamLocation = useTeamThreadLocation(input.environmentId, input.threadId);
  const teamState = teamLocation?.teamState ?? directTeamState;
  if (teamState.team === null) {
    return TEAM_THREAD_TURN_CONTROLS_DEFAULT;
  }
  return resolveTeamThreadTurnControls({
    teamState,
    threadId: input.threadId,
    activeRunId: input.activeRunId,
    activeUserMessageId: input.activeUserMessageId,
    activeMessageContextAuthorMemberId: input.activeMessageContextAuthorMemberId,
  });
}

export interface TeamThreadAccessMenuState {
  readonly teamEnvironmentId?: EnvironmentId | null;
  readonly teamView: {
    readonly currentViewId: TeamViewId | null;
    readonly views: ReadonlyArray<{ readonly id: TeamViewId; readonly name: string }>;
  } | null;
  readonly teamLock: {
    readonly isLocked: boolean;
  } | null;
}

export function readTeamThreadAccessActionState(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): TeamThreadAccessMenuState {
  const access = appAtomRegistry.get(teamThreadAccessStateAtom(`${environmentId}\0${threadId}`));
  if (!access.isTeamThread || access.teamEnvironmentId === null) {
    return { teamEnvironmentId: null, teamView: null, teamLock: null };
  }
  const targetEnvId = access.teamEnvironmentId;
  const canMutateView =
    access.canChangeView &&
    appAtomRegistry.get(teamEnvironment.setThreadView.permissionAtom(targetEnvId));
  const canMutateLock =
    access.canToggleLock &&
    appAtomRegistry.get(teamEnvironment.setThreadLocked.permissionAtom(targetEnvId));
  return {
    teamEnvironmentId: targetEnvId,
    teamView: canMutateView
      ? {
          currentViewId: access.view?.id ?? null,
          views: access.accessibleViews.map((view) => ({ id: view.id, name: view.name })),
        }
      : null,
    teamLock: canMutateLock ? { isLocked: access.locked } : null,
  };
}

export interface TeamDraftAccessOptions {
  readonly teamEnvironmentId: EnvironmentId | null;
  readonly viewId: TeamViewId | null;
  readonly locked: boolean;
}

const EMPTY_DRAFT_ACCESS_OPTIONS: TeamDraftAccessOptions = {
  teamEnvironmentId: null,
  viewId: null,
  locked: false,
};

const teamDraftAccessOptionsMapAtom = Atom.make<ReadonlyMap<string, TeamDraftAccessOptions>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("team:draft-access-options"));

const teamDraftAccessOptionsForKeyAtom = Atom.family((draftKey: string) =>
  Atom.make(
    (get): TeamDraftAccessOptions =>
      get(teamDraftAccessOptionsMapAtom).get(draftKey) ?? EMPTY_DRAFT_ACCESS_OPTIONS,
  ).pipe(Atom.withLabel(`team:draft-access-options:${draftKey}`)),
);

export function useTeamDraftAccessOptions(draftKey: string): TeamDraftAccessOptions {
  return useAtomValue(teamDraftAccessOptionsForKeyAtom(draftKey));
}

export function readTeamDraftAccessOptions(draftKey: string): TeamDraftAccessOptions {
  return (
    appAtomRegistry.get(teamDraftAccessOptionsMapAtom).get(draftKey) ?? EMPTY_DRAFT_ACCESS_OPTIONS
  );
}

export function setTeamDraftViewId(
  draftKey: string,
  viewId: TeamViewId | null,
  teamEnvironmentId: EnvironmentId,
): void {
  const current = appAtomRegistry.get(teamDraftAccessOptionsMapAtom);
  const existing = current.get(draftKey);
  const locked = existing?.teamEnvironmentId === teamEnvironmentId && existing.locked;
  const next = new Map(current);
  next.set(draftKey, { viewId, locked, teamEnvironmentId });
  appAtomRegistry.set(teamDraftAccessOptionsMapAtom, next);
}

export function setTeamDraftLocked(
  draftKey: string,
  locked: boolean,
  teamEnvironmentId: EnvironmentId,
): void {
  const current = appAtomRegistry.get(teamDraftAccessOptionsMapAtom);
  const existing = current.get(draftKey);
  const viewId = existing?.teamEnvironmentId === teamEnvironmentId ? existing.viewId : null;
  const next = new Map(current);
  next.set(draftKey, { viewId, locked, teamEnvironmentId });
  appAtomRegistry.set(teamDraftAccessOptionsMapAtom, next);
}

export function clearTeamDraftAccessOptions(draftKey: string): void {
  const current = appAtomRegistry.get(teamDraftAccessOptionsMapAtom);
  if (!current.has(draftKey)) return;
  const next = new Map(current);
  next.delete(draftKey);
  appAtomRegistry.set(teamDraftAccessOptionsMapAtom, next);
}

const localThreadAccess = new Map<string, TeamDraftAccessOptions>();
const localThreadAccessKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `t3code:team:local-thread-access:${environmentId}:${threadId}`;

export function readLocalThreadAccess(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): TeamDraftAccessOptions | null {
  const key = localThreadAccessKey(environmentId, threadId);
  const cached = localThreadAccess.get(key);
  if (cached !== undefined) return cached;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    const saved = JSON.parse(raw) as TeamDraftAccessOptions | null;
    return saved &&
      typeof saved.teamEnvironmentId === "string" &&
      (saved.viewId === null || typeof saved.viewId === "string") &&
      typeof saved.locked === "boolean"
      ? saved
      : null;
  } catch {
    return null;
  }
}

export function prepareTeamThreadAccess(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  access: TeamDraftAccessOptions | null,
) {
  if (!access?.teamEnvironmentId) return {};
  if (access.teamEnvironmentId === environmentId) {
    return {
      ...(access.viewId !== null ? { teamViewId: access.viewId } : {}),
      ...(access.locked ? { teamLocked: true } : {}),
    };
  }
  const key = localThreadAccessKey(environmentId, threadId);
  localThreadAccess.set(key, access);
  try {
    window.localStorage.setItem(key, JSON.stringify(access));
  } catch {
    // The current tab retains the selection if browser storage is unavailable.
  }
  return {};
}

export function clearLocalThreadAccess(environmentId: EnvironmentId, threadId: ThreadId): void {
  const key = localThreadAccessKey(environmentId, threadId);
  localThreadAccess.delete(key);
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Browser storage may be unavailable.
  }
}

export const previewTeamInvite = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:team:preview-invite",
  execute: (input: TeamInvitePreviewInput) => previewTeamInviteEffect(input),
});

export const redeemTeamInvite = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:team:redeem-invite",
  execute: (input: TeamInviteJoinInput) => redeemTeamInviteAndConnectEffect(input),
});

export interface ResolvedThreadTeamContext {
  readonly teamEnvironmentId: EnvironmentId | null;
  readonly teamState: TeamEnvironmentState;
  readonly isViewingOnLocalExecutionEnvironment: boolean;
  readonly envAccess: TeamThreadEnvironmentAccess;
  readonly canLeaveNote: boolean;
  readonly canResolveNotes: boolean;
  readonly notes: ReadonlyArray<TeamThreadNote>;
  readonly pendingNotes: ReadonlyArray<TeamThreadNote>;
  readonly acceptedNotes: ReadonlyArray<TeamThreadNote>;
}

const EMPTY_NOTES: ReadonlyArray<TeamThreadNote> = [];

export function useProjectTeamAssignment(
  project:
    | {
        readonly id: ProjectId;
        readonly environmentId: EnvironmentId;
        readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
      }
    | null
    | undefined,
): ResolvedProjectTeamAssignment | null {
  const teamStates = useTeamStatesByEnvironment();
  return resolveProjectTeamAssignment({ project, teamStates });
}

export function useAccessibleTeamEnvironments(
  teamEnvironmentId: EnvironmentId | null,
): ReadonlyArray<TeamEnvironment> {
  const teamState = useTeamEnvironmentState(teamEnvironmentId);
  return listAccessibleTeamEnvironments(teamState);
}

/**
 * Resolves team context, environment execution access, and thread notes for either:
 * - a thread opened on a Team Server directly, or
 * - a local-environment thread belonging to a team-assigned project (correlated via repo identity).
 */
export function useTeamThreadContext(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly project:
    | {
        readonly id: ProjectId;
        readonly environmentId: EnvironmentId;
        readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
      }
    | null
    | undefined;
}): ResolvedThreadTeamContext {
  const teamStates = useTeamStatesByEnvironment();
  return resolveThreadTeamContext({ ...input, teamStates });
}

export function readTeamThreadNotesForSend(
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly project:
      | {
          readonly id: ProjectId;
          readonly environmentId: EnvironmentId;
          readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
        }
      | null
      | undefined;
    readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  },
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): {
  readonly teamEnvironmentId: EnvironmentId | null;
  readonly isViewingOnLocalExecutionEnvironment: boolean;
  readonly envAccess: TeamThreadEnvironmentAccess;
  readonly pendingNotes: ReadonlyArray<TeamThreadNote>;
  readonly acceptedNotes: ReadonlyArray<TeamThreadNote>;
} {
  const direct = readTeamEnvironmentStateFromRegistry(registry, input.environmentId);
  if (
    direct !== null &&
    direct.team !== null &&
    !(input.project && isCreatorPersonalProject(direct, input.project.id))
  ) {
    return {
      teamEnvironmentId: input.environmentId,
      isViewingOnLocalExecutionEnvironment: false,
      envAccess: resolveTeamThreadEnvironmentAccessForClient({
        teamState: direct,
        threadId: input.threadId,
        viewingOnLocalExecutionEnvironment: false,
      }),
      pendingNotes: resolveTeamThreadPendingNotes({ teamState: direct, threadId: input.threadId }),
      acceptedNotes: resolveTeamThreadAcceptedNotes({
        teamState: direct,
        threadId: input.threadId,
      }),
    };
  }
  if (input.project) {
    const teamStates = new Map<EnvironmentId, TeamEnvironmentState>();
    for (const envId of input.connectedEnvironmentIds) {
      const state = readTeamEnvironmentStateFromRegistry(registry, envId);
      if (state !== null && state.team !== null) {
        teamStates.set(envId, state);
      }
    }
    const assignment = resolveProjectTeamAssignment({ project: input.project, teamStates });
    if (assignment !== null) {
      return {
        teamEnvironmentId: assignment.teamEnvironmentId,
        isViewingOnLocalExecutionEnvironment: true,
        envAccess: resolveTeamThreadEnvironmentAccessForClient({
          teamState: assignment.teamState,
          threadId: input.threadId,
          viewingOnLocalExecutionEnvironment: true,
        }),
        pendingNotes: resolveTeamThreadPendingNotes({
          teamState: assignment.teamState,
          threadId: input.threadId,
        }),
        acceptedNotes: resolveTeamThreadAcceptedNotes({
          teamState: assignment.teamState,
          threadId: input.threadId,
        }),
      };
    }
  }
  return {
    teamEnvironmentId: null,
    isViewingOnLocalExecutionEnvironment: false,
    envAccess: TEAM_THREAD_ENV_ACCESS_ALLOWED,
    pendingNotes: EMPTY_NOTES,
    acceptedNotes: EMPTY_NOTES,
  };
}

const teamThreadNoteModeMapAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("team:thread-note-mode"),
);

const teamThreadNoteModeForKeyAtom = Atom.family((threadKey: string) =>
  Atom.make((get): boolean => get(teamThreadNoteModeMapAtom)[threadKey] === true).pipe(
    Atom.withLabel(`team:thread-note-mode:${threadKey}`),
  ),
);

export function useTeamThreadNoteMode(threadKey: string): boolean {
  return useAtomValue(teamThreadNoteModeForKeyAtom(threadKey));
}

export function readTeamThreadNoteMode(threadKey: string): boolean {
  return appAtomRegistry.get(teamThreadNoteModeMapAtom)[threadKey] === true;
}

export function setTeamThreadNoteMode(threadKey: string, enabled: boolean): void {
  const current = appAtomRegistry.get(teamThreadNoteModeMapAtom);
  if ((current[threadKey] === true) === enabled) return;
  if (enabled) {
    appAtomRegistry.set(teamThreadNoteModeMapAtom, { ...current, [threadKey]: true });
  } else {
    const { [threadKey]: _removed, ...rest } = current;
    appAtomRegistry.set(teamThreadNoteModeMapAtom, rest);
  }
}

export interface TeamForkDialogRequest {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly sourceThreadTitle: string;
  readonly teamEnvironmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

const teamForkDialogRequestAtom = Atom.make<TeamForkDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("team:fork-dialog-request"),
);

export function useTeamForkDialogRequest(): TeamForkDialogRequest | null {
  return useAtomValue(teamForkDialogRequestAtom);
}

export function openTeamForkDialog(request: TeamForkDialogRequest): void {
  appAtomRegistry.set(teamForkDialogRequestAtom, request);
}

export function closeTeamForkDialog(): void {
  appAtomRegistry.set(teamForkDialogRequestAtom, null);
}
