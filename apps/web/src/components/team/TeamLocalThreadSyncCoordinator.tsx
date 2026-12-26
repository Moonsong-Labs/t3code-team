import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  extractProjectRepoIdentityKeys,
  resolveProjectTeamAssignment,
  resolveTeamNotificationSoundPreset,
} from "@t3tools/client-runtime/team";
import { NonNegativeInt, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  resolveTeamCodexSeatMode,
  TeamMemberId,
  type TeamId,
  type TeamSyncLocalBindingInput,
  type TeamSyncLocalThreadInput,
  type TeamThreadNoteId,
} from "@t3tools/contracts/team";
import { useRouter } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";
import { StickyNoteIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { environmentSessionStatesAtom, preparedConnectionsAtom } from "~/state/session";
import { readLocalThreadAccess, teamEnvironment, useTeamStatesByEnvironment } from "~/state/team";
import { environmentThreadStateAtom } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";
import { toastManager } from "../ui/toast";

export const STREAMING_SYNC_THROTTLE_MS = 750;

export interface StreamingSyncThrottleController {
  readonly schedule: (
    key: string,
    options: { readonly isActive: boolean; readonly immediate?: boolean },
  ) => void;
  readonly flushAllPending: () => void;
  readonly clear: (key: string) => void;
  readonly dispose: () => void;
}

export function createStreamingSyncThrottleController(input: {
  readonly throttleMs?: number;
  readonly onFlush: (key: string) => void;
  readonly now?: () => number;
}): StreamingSyncThrottleController {
  const throttleMs = input.throttleMs ?? STREAMING_SYNC_THROTTLE_MS;
  const now = input.now ?? Date.now;
  const timerByKey = new Map<string, ReturnType<typeof setTimeout>>();
  const lastSentAtByKey = new Map<string, number>();
  const wasActiveByKey = new Map<string, boolean>();

  const cancelTimer = (key: string) => {
    const existing = timerByKey.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      timerByKey.delete(key);
    }
  };

  const flushNow = (key: string) => {
    cancelTimer(key);
    lastSentAtByKey.set(key, now());
    input.onFlush(key);
  };

  return {
    schedule(key, options) {
      const prevActive = wasActiveByKey.get(key) === true;
      wasActiveByKey.set(key, options.isActive);
      // Flush immediately on turn start (inactive -> active), terminal/idle states, or explicit immediate flushes.
      if (!options.isActive || options.immediate || !prevActive) {
        flushNow(key);
        return;
      }
      if (timerByKey.has(key)) {
        return;
      }
      const lastSentAt = lastSentAtByKey.get(key);
      const elapsed = lastSentAt === undefined ? throttleMs : now() - lastSentAt;
      if (elapsed >= throttleMs) {
        flushNow(key);
        return;
      }
      const delayMs = Math.max(0, throttleMs - elapsed);
      const timer = setTimeout(() => {
        timerByKey.delete(key);
        lastSentAtByKey.set(key, now());
        input.onFlush(key);
      }, delayMs);
      timerByKey.set(key, timer);
    },
    flushAllPending() {
      for (const [key, timer] of Array.from(timerByKey.entries())) {
        clearTimeout(timer);
        timerByKey.delete(key);
        lastSentAtByKey.set(key, now());
        input.onFlush(key);
      }
    },
    clear(key) {
      cancelTimer(key);
      lastSentAtByKey.delete(key);
      wasActiveByKey.delete(key);
    },
    dispose() {
      this.flushAllPending();
      lastSentAtByKey.clear();
      wasActiveByKey.clear();
    },
  };
}

export function isLocalSyncConversationMessage<
  Message extends { readonly role: string; readonly workflowScript?: boolean | undefined },
>(message: Message): message is Message & { readonly role: "user" | "assistant" } {
  return !message.workflowScript && (message.role === "user" || message.role === "assistant");
}

function buildLocalSyncPayload(input: {
  readonly localEnvironmentId: EnvironmentId;
  readonly localEnvironmentLabel: string;
  readonly teamProjectId: TeamSyncLocalThreadInput["projectId"];
  readonly defaultViewId: TeamSyncLocalThreadInput["viewId"];
  readonly initialLocked?: boolean;
  readonly shell: ReturnType<typeof useQuietThreadShells>[number];
}): {
  readonly payload: TeamSyncLocalThreadInput;
  readonly hasLoadedDetail: boolean;
  readonly hasLiveDetail: boolean;
} {
  const {
    localEnvironmentId,
    localEnvironmentLabel,
    teamProjectId,
    defaultViewId,
    initialLocked,
    shell,
  } = input;
  const detailResult = appAtomRegistry.get(
    environmentThreadStateAtom(localEnvironmentId, shell.id),
  );
  const detailState = AsyncResult.value(detailResult);
  const detail =
    Option.isSome(detailState) && Option.isSome(detailState.value.data)
      ? detailState.value.data.value
      : null;

  // Defer run mirroring until authoritative thread detail loads so we never fabricate ordinal: 1
  // for a multi-run thread's latest run (which would collide with real run #1 on SQLite's
  // unique (thread_id, ordinal) index).
  const runs: TeamSyncLocalThreadInput["runs"] = detail
    ? detail.runs.map((run) => ({
        id: run.id as string,
        ordinal: run.ordinal,
        status: run.status === "preparing" ? "starting" : run.status,
        userMessageId: (run.userMessageId ?? `msg:${run.id}`) as string,
        createdAt: DateTime.formatIso(run.requestedAt),
        completedAt: run.completedAt ? DateTime.formatIso(run.completedAt) : null,
      }))
    : [];

  const messages: TeamSyncLocalThreadInput["messages"] = detail
    ? detail.messages.filter(isLocalSyncConversationMessage).map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        runId: message.runId,
        createdAt: DateTime.formatIso(message.createdAt),
        updatedAt: DateTime.formatIso(message.updatedAt),
      }))
    : [];

  const hasLiveDetail =
    detail !== null &&
    Option.isSome(detailState) &&
    (detailState.value.status === "live" || detailState.value.status === "deleted");

  return {
    hasLoadedDetail: detail !== null,
    hasLiveDetail,
    payload: {
      threadId: shell.id,
      projectId: teamProjectId,
      ...(defaultViewId ? { viewId: defaultViewId } : {}),
      ...(initialLocked ? { locked: true } : {}),
      executionEnvironmentId: localEnvironmentId,
      executionEnvironmentLabel: localEnvironmentLabel,
      title: shell.title.trim() || m(msg("Untitled thread")),
      branch: shell.branch,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      createdAt: shell.createdAt,
      updatedAt: shell.updatedAt,
      ...(shell.lastVisitedAt != null ? { lastVisitedAt: shell.lastVisitedAt } : {}),
      ...(Option.isSome(detailState) && detailState.value.sequence > 0
        ? { syncSeq: NonNegativeInt.make(detailState.value.sequence) }
        : {}),
      ...(shell.archivedAt !== null ? { archivedAt: shell.archivedAt } : { archivedAt: null }),
      ...(shell.deletedAt !== null ? { deletedAt: shell.deletedAt } : { deletedAt: null }),
      runs,
      messages,
    },
  };
}

function isRunActive(status: string | null | undefined): boolean {
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

/**
 * Ensures the thread detail stream has caught up with a settled shell before releasing the sync
 * subscription; otherwise a shell update landing ahead of `run.updated` would leave the mirrored
 * team thread stuck in `running`.
 */
export function isLocalSyncDetailSettledForShell(
  shell: Pick<ReturnType<typeof useQuietThreadShells>[number], "deletedAt" | "latestRun">,
  detail: {
    readonly runs: ReadonlyArray<{
      readonly id: string;
      readonly status: string;
      readonly completedAt: unknown;
    }>;
  } | null,
): boolean {
  if (shell.deletedAt !== null) return true;
  if (detail === null) return false;
  const latestRun = shell.latestRun;
  if (latestRun === null) return true;
  const matchedRun = detail.runs.find((run) => run.id === latestRun.runId);
  if (matchedRun === undefined) return false;
  if (!isRunActive(latestRun.status) && matchedRun.status !== latestRun.status) return false;
  if (latestRun.completedAt !== null && matchedRun.completedAt === null) return false;
  return true;
}

function buildShellFingerprint(input: {
  readonly shell: ReturnType<typeof useQuietThreadShells>[number];
  readonly teamProjectId: TeamSyncLocalThreadInput["projectId"];
  readonly defaultViewId: TeamSyncLocalThreadInput["viewId"];
  readonly initialLocked?: boolean;
}): string {
  const { shell, teamProjectId, defaultViewId, initialLocked } = input;
  return [
    teamProjectId,
    defaultViewId ?? "",
    initialLocked ? "1" : "0",
    shell.title,
    shell.branch ?? "",
    shell.updatedAt,
    shell.lastVisitedAt ?? "",
    shell.archivedAt ?? "",
    shell.deletedAt ?? "",
    shell.latestRun?.runId ?? "",
    shell.latestRun?.status ?? "",
    shell.latestRun?.completedAt ?? "",
  ].join("\0");
}

interface SyncEntry {
  readonly syncKey: string;
  readonly shell: ReturnType<typeof useQuietThreadShells>[number];
  readonly localEnvironmentId: EnvironmentId;
  readonly localEnvironmentLabel: string;
  readonly teamEnvironmentId: EnvironmentId;
  readonly teamProjectId: TeamSyncLocalThreadInput["projectId"];
  readonly defaultViewId: TeamSyncLocalThreadInput["viewId"];
  readonly initialLocked: boolean;
  readonly shellFingerprint: string;
  readonly isActive: boolean;
}

const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 30_000;
const MAX_SYNC_RETRIES = 6;
const PERMANENT_SYNC_ERROR_CODES = new Set(["forbidden", "invalid_input", "not_found"]);
const SYNCED_SHELL_FINGERPRINTS_STORAGE_KEY = "t3code:team:local-synced-shell-fingerprints";
const MAX_PERSISTED_SHELL_FINGERPRINTS = 500;

function readPersistedSyncedShellFingerprints(): Map<string, string> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = window.localStorage.getItem(SYNCED_SHELL_FINGERPRINTS_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Map();
    const map = new Map<string, string>();
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        typeof item[1] === "string"
      ) {
        map.set(item[0], item[1]);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function writePersistedSyncedShellFingerprints(map: ReadonlyMap<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Array.from(map.entries()).slice(-MAX_PERSISTED_SHELL_FINGERPRINTS);
    if (entries.length === 0) {
      window.localStorage.removeItem(SYNCED_SHELL_FINGERPRINTS_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(SYNCED_SHELL_FINGERPRINTS_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function isPermanentSyncError(failure: unknown): boolean {
  if (typeof failure !== "object" || failure === null) return false;
  const code = "code" in failure ? (failure as { readonly code?: unknown }).code : undefined;
  return typeof code === "string" && PERMANENT_SYNC_ERROR_CODES.has(code);
}

function isValidHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// SSH connections format `displayUrl` as `user@host` and relay connections omit it (or carry a
// non-active LAN URL alongside a relay route); prefer the active prepared connection's HTTP base URL.
function resolveTeamServerBindingUrl(input: {
  readonly preparedHttpBaseUrl: string | null | undefined;
  readonly displayUrl: string | null | undefined;
  readonly relayManaged?: boolean;
}): string | null {
  if (isValidHttpUrl(input.preparedHttpBaseUrl)) {
    return input.preparedHttpBaseUrl.trim();
  }
  if (!input.relayManaged && isValidHttpUrl(input.displayUrl)) {
    return input.displayUrl.trim();
  }
  return null;
}

interface DesiredLocalBinding {
  readonly teamEnvId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId;
  readonly memberId: string;
  readonly sessionRotationGen: number;
  readonly teamId: TeamId;
  readonly teamName: string;
  readonly teamType: TeamSyncLocalBindingInput["teamType"];
  readonly teamServerUrl: string;
  readonly providers: TeamSyncLocalBindingInput["providers"];
  readonly projects: TeamSyncLocalBindingInput["projects"];
  readonly assetsRevision: number;
  readonly allowMemberCodexLogin: boolean;
  readonly codexSeatMode: TeamSyncLocalBindingInput["codexSeatMode"];
  readonly antigravitySeatMode: TeamSyncLocalBindingInput["antigravitySeatMode"];
  readonly antigravityAuthMethod: TeamSyncLocalBindingInput["antigravityAuthMethod"];
  readonly antigravityGcpProject: string | null;
  readonly antigravityGcpLocation: string | null;
  readonly fingerprint: string;
}

/**
 * Coordinates two Milestone 5 background flows at app root:
 * 1. Mirrors local-environment team-project threads (metadata, runs, transcript) to their correlated Team Server.
 * 2. Fires owner notifications when a colleague leaves a new pending thread note.
 */
export function TeamLocalThreadSyncCoordinator() {
  const router = useRouter();
  const { environments } = useEnvironments();
  const environmentIds = environmentIdsKey(environments.map((env) => env.environmentId));
  const preparedConnections = useAtomValue(preparedConnectionsAtom(environmentIds));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const threadShells = useQuietThreadShells(true);
  const teamStates = useTeamStatesByEnvironment();
  const syncLocalThread = useAtomCommand(teamEnvironment.syncLocalThread, { reportFailure: false });
  const issueLocalSyncToken = useAtomCommand(teamEnvironment.issueLocalSyncToken, {
    reportFailure: false,
  });
  const syncLocalBinding = useAtomCommand(teamEnvironment.syncLocalBinding, {
    reportFailure: false,
  });
  const removeLocalBinding = useAtomCommand(teamEnvironment.removeLocalBinding, {
    reportFailure: false,
  });
  const notifyLocalAssetsUpdated = useAtomCommand(teamEnvironment.notifyLocalAssetsUpdated, {
    reportFailure: false,
  });

  const localSyncTokenByTeamEnvRef = useRef(new Map<EnvironmentId, string>());
  const syncedBindingFingerprintByTeamIdRef = useRef(new Map<TeamId, string>());
  const syncedAssetsRevisionByTeamIdRef = useRef(new Map<TeamId, number>());
  const boundTeamIdsRef = useRef(new Set<TeamId>());
  const envIdByBoundTeamIdRef = useRef(new Map<TeamId, EnvironmentId>());
  const connectedActiveMemberByEnvIdRef = useRef(new Map<EnvironmentId, string>());
  const connectedSessionIdByEnvIdRef = useRef(new Map<EnvironmentId, string>());
  const sessionRotationGenByEnvIdRef = useRef(new Map<EnvironmentId, number>());
  const bindingDesiredByTeamIdRef = useRef(new Map<TeamId, DesiredLocalBinding>());
  const bindingInFlightTeamIdsRef = useRef(new Set<TeamId>());
  const bindingPendingRemoveByTeamIdRef = useRef(new Map<TeamId, EnvironmentId>());
  const bindingRetryAttemptsByTeamIdRef = useRef(new Map<TeamId, number>());
  const bindingRetryTimerByTeamIdRef = useRef(new Map<TeamId, ReturnType<typeof setTimeout>>());
  const unmountedRef = useRef(false);

  const syncedPayloadFingerprintByKeyRef = useRef(new Map<string, string>());
  const persistedShellFingerprintByKeyRef = useRef<Map<string, string> | null>(null);
  const syncedShellFingerprintByKeyRef = useRef<Map<string, string> | null>(null);
  const persistFlushScheduledRef = useRef(false);
  const syncInFlightFingerprintByKeyRef = useRef(new Map<string, string>());
  const pendingRetryByKeyRef = useRef(new Map<string, SyncEntry>());
  const latestEntryByKeyRef = useRef(new Map<string, SyncEntry>());
  const pendingClosingEntriesByKeyRef = useRef(new Map<string, SyncEntry>());
  const retryAttemptsByKeyRef = useRef(new Map<string, number>());
  const retryScheduledFingerprintByKeyRef = useRef(new Map<string, string>());
  const retryTimerByKeyRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const liveTeamEnvIdsRef = useRef(new Set<EnvironmentId>());
  const subscriptionsByKeyRef = useRef(new Map<string, () => void>());
  const executeSyncRef = useRef<(syncKey: string, options?: { readonly force?: boolean }) => void>(
    () => {},
  );
  const streamingThrottleRef = useRef<StreamingSyncThrottleController | null>(null);

  const seenNoteIdsRef = useRef(new Set<TeamThreadNoteId>());
  const initializedTeamEnvsRef = useRef(new Set<EnvironmentId>());

  // Clean up all detail subscriptions and timers only on unmount (flushing any pending throttled
  // streaming snapshots first so final state is never lost), and flush on visibility-hide / pagehide.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes persistent background sync subscriptions and timers on unmount
  useEffect(() => {
    unmountedRef.current = false;
    const subscriptions = subscriptionsByKeyRef.current;
    const retryTimers = retryTimerByKeyRef.current;
    const bindingRetryTimers = bindingRetryTimerByTeamIdRef.current;
    const throttle = createStreamingSyncThrottleController({
      throttleMs: STREAMING_SYNC_THROTTLE_MS,
      onFlush: (syncKey) => {
        executeSyncRef.current(syncKey);
      },
    });
    streamingThrottleRef.current = throttle;
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        throttle.flushAllPending();
      }
    };
    const handlePageHide = () => {
      throttle.flushAllPending();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", handlePageHide);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", handlePageHide);
      }
      throttle.dispose();
      streamingThrottleRef.current = null;
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      unmountedRef.current = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      for (const timer of bindingRetryTimers.values()) clearTimeout(timer);
      bindingRetryTimers.clear();
    };
  }, []);

  // 1. Local-to-Team thread mirroring for local threads whose project correlates to a Team Server.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes dirty or active local team-project thread snapshots to the remote Team Server without subscribing to idle historical threads
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    if (persistedShellFingerprintByKeyRef.current === null) {
      persistedShellFingerprintByKeyRef.current = readPersistedSyncedShellFingerprints();
    }
    if (syncedShellFingerprintByKeyRef.current === null) {
      syncedShellFingerprintByKeyRef.current = new Map(persistedShellFingerprintByKeyRef.current);
    }
    const schedulePersistFlush = () => {
      if (persistFlushScheduledRef.current) return;
      persistFlushScheduledRef.current = true;
      queueMicrotask(() => {
        persistFlushScheduledRef.current = false;
        if (persistedShellFingerprintByKeyRef.current !== null) {
          writePersistedSyncedShellFingerprints(persistedShellFingerprintByKeyRef.current);
        }
      });
    };
    const setSyncedShellFingerprint = (
      syncKey: string,
      fingerprint: string,
      options?: { readonly persist?: boolean },
    ) => {
      const memoryMap = syncedShellFingerprintByKeyRef.current!;
      if (memoryMap.get(syncKey) !== fingerprint) {
        memoryMap.delete(syncKey);
        memoryMap.set(syncKey, fingerprint);
      }
      const persistedMap = persistedShellFingerprintByKeyRef.current!;
      if (options?.persist === true) {
        if (persistedMap.get(syncKey) !== fingerprint) {
          persistedMap.delete(syncKey);
          persistedMap.set(syncKey, fingerprint);
          while (persistedMap.size > MAX_PERSISTED_SHELL_FINGERPRINTS) {
            const oldestKey = persistedMap.keys().next().value;
            if (oldestKey === undefined) break;
            persistedMap.delete(oldestKey);
          }
          schedulePersistFlush();
        }
      } else if (persistedMap.has(syncKey) && persistedMap.get(syncKey) !== fingerprint) {
        // Newer unsettled state invalidates any older persisted fingerprint.
        persistedMap.delete(syncKey);
        schedulePersistFlush();
      }
    };
    const deleteSyncedShellFingerprint = (
      syncKey: string,
      options?: { readonly persist?: boolean },
    ) => {
      syncedShellFingerprintByKeyRef.current!.delete(syncKey);
      if (
        options?.persist !== false &&
        persistedShellFingerprintByKeyRef.current!.delete(syncKey)
      ) {
        schedulePersistFlush();
      }
    };
    const localEnv = environments.find((env) => env.environmentId === primaryEnvironmentId);
    const localLabel = localEnv?.label ?? "Local";
    const localProjectsById = new Map(
      projects
        .filter((project) => project.environmentId === primaryEnvironmentId)
        .map((project) => [project.id, project] as const),
    );
    const currentEntriesByKey = new Map<string, SyncEntry>();

    for (const shell of threadShells) {
      if (shell.environmentId !== primaryEnvironmentId) continue;
      const localProject = localProjectsById.get(shell.projectId);
      if (!localProject) continue;
      const savedAccess = readLocalThreadAccess(shell.environmentId, shell.id);
      const targetId = savedAccess?.teamEnvironmentId;
      const targetState = targetId ? teamStates.get(targetId) : undefined;
      if (targetId && !targetState) continue;
      const assignment = resolveProjectTeamAssignment({
        project: localProject,
        teamStates: targetId && targetState ? new Map([[targetId, targetState]]) : teamStates,
      });
      if (!assignment || assignment.teamEnvironmentId === primaryEnvironmentId) continue;
      const syncKey = `${assignment.teamEnvironmentId}\0${shell.id}`;
      const existingAttribution = assignment.teamState.attributionByThreadId.get(shell.id);
      const isClosed = shell.deletedAt !== null || shell.archivedAt !== null;
      // If the Team Server does not have an attribution for this thread (e.g. reset/new team),
      // ignore any stale persisted local fingerprint so the thread gets mirrored.
      if (existingAttribution === undefined && !isClosed) {
        deleteSyncedShellFingerprint(syncKey);
      }
      // Never start syncing threads that were already archived/deleted before ever being synced,
      // but DO propagate delete/archive transitions for threads already mirrored to the Team Server.
      if (
        isClosed &&
        existingAttribution === undefined &&
        !syncedShellFingerprintByKeyRef.current!.has(syncKey)
      ) {
        continue;
      }
      const defaultViewId =
        existingAttribution?.viewId ??
        savedAccess?.viewId ??
        assignment.assignment.defaultViewId ??
        undefined;
      const initialLocked = existingAttribution === undefined && savedAccess?.locked === true;
      const shellFingerprint = buildShellFingerprint({
        shell,
        teamProjectId: assignment.assignment.projectId,
        defaultViewId,
        initialLocked,
      });
      const entry: SyncEntry = {
        syncKey,
        shell,
        localEnvironmentId: primaryEnvironmentId,
        localEnvironmentLabel: localLabel,
        teamEnvironmentId: assignment.teamEnvironmentId,
        teamProjectId: assignment.assignment.projectId,
        defaultViewId,
        initialLocked,
        shellFingerprint,
        isActive: isRunActive(shell.latestRun?.status),
      };
      currentEntriesByKey.set(syncKey, entry);
      latestEntryByKeyRef.current.set(syncKey, entry);
    }

    const currentLiveTeamEnvIds = new Set<EnvironmentId>();
    const newlyLiveTeamEnvIds = new Set<EnvironmentId>();
    for (const [envId, state] of teamStates) {
      if (state.team != null) {
        currentLiveTeamEnvIds.add(envId);
        if (!liveTeamEnvIdsRef.current.has(envId)) {
          newlyLiveTeamEnvIds.add(envId);
        }
      }
    }
    liveTeamEnvIdsRef.current = currentLiveTeamEnvIds;

    // Reset retry exhaustion/backoff for any sync entries whose Team Server just reconnected.
    if (newlyLiveTeamEnvIds.size > 0) {
      for (const [syncKey, entry] of latestEntryByKeyRef.current) {
        if (!newlyLiveTeamEnvIds.has(entry.teamEnvironmentId)) continue;
        retryAttemptsByKeyRef.current.delete(syncKey);
        retryScheduledFingerprintByKeyRef.current.delete(syncKey);
        const timer = retryTimerByKeyRef.current.get(syncKey);
        if (timer !== undefined) {
          clearTimeout(timer);
          retryTimerByKeyRef.current.delete(syncKey);
        }
      }
    }

    // Propagate archive/delete transitions when a previously-synced thread disappears from active
    // `threadShells` while its local project is STILL assigned to the same live Team Server
    // (avoiding false archives when a project is unassigned or Team Server state transiently drops).
    for (const [syncKey, previousEntry] of Array.from(latestEntryByKeyRef.current.entries())) {
      if (currentEntriesByKey.has(syncKey)) {
        if (pendingClosingEntriesByKeyRef.current.delete(syncKey)) {
          retryAttemptsByKeyRef.current.delete(syncKey);
          retryScheduledFingerprintByKeyRef.current.delete(syncKey);
          const timer = retryTimerByKeyRef.current.get(syncKey);
          if (timer !== undefined) {
            clearTimeout(timer);
            retryTimerByKeyRef.current.delete(syncKey);
          }
        }
        continue;
      }
      const unsubscribe = subscriptionsByKeyRef.current.get(syncKey);
      if (unsubscribe) {
        unsubscribe();
        subscriptionsByKeyRef.current.delete(syncKey);
      }
      const localProject = localProjectsById.get(previousEntry.shell.projectId);
      const stillAssignedToSameTeam =
        localProject !== undefined &&
        resolveProjectTeamAssignment({ project: localProject, teamStates })?.teamEnvironmentId ===
          previousEntry.teamEnvironmentId;
      const teamStateLive = currentLiveTeamEnvIds.has(previousEntry.teamEnvironmentId);
      const wasSynced = syncedShellFingerprintByKeyRef.current!.has(syncKey);
      if (
        stillAssignedToSameTeam &&
        teamStateLive &&
        wasSynced &&
        !pendingClosingEntriesByKeyRef.current.has(syncKey)
      ) {
        const detailResult = appAtomRegistry.get(
          environmentThreadStateAtom(previousEntry.localEnvironmentId, previousEntry.shell.id),
        );
        const detailState = AsyncResult.value(detailResult);
        const detail =
          Option.isSome(detailState) && Option.isSome(detailState.value.data)
            ? detailState.value.data.value
            : null;
        const nowIso = new Date().toISOString();
        const deletedAt =
          detail?.thread.deletedAt != null ? DateTime.formatIso(detail.thread.deletedAt) : null;
        const archivedAt =
          detail?.thread.archivedAt != null
            ? DateTime.formatIso(detail.thread.archivedAt)
            : deletedAt === null
              ? nowIso
              : null;
        const closingShell = {
          ...previousEntry.shell,
          updatedAt: nowIso,
          archivedAt,
          deletedAt,
        };
        const closingEntry: SyncEntry = {
          ...previousEntry,
          shell: closingShell,
          shellFingerprint: buildShellFingerprint({
            shell: closingShell,
            teamProjectId: previousEntry.teamProjectId,
            defaultViewId: previousEntry.defaultViewId,
          }),
          isActive: false,
        };
        pendingClosingEntriesByKeyRef.current.set(syncKey, closingEntry);
        latestEntryByKeyRef.current.set(syncKey, closingEntry);
      } else if (!pendingClosingEntriesByKeyRef.current.has(syncKey)) {
        latestEntryByKeyRef.current.delete(syncKey);
        if (teamStateLive) {
          deleteSyncedShellFingerprint(syncKey);
        } else {
          // Preserve only settled fingerprints across transient disconnects; drop unsettled in-memory entries.
          const persisted = persistedShellFingerprintByKeyRef.current!.get(syncKey);
          if (persisted !== undefined) {
            syncedShellFingerprintByKeyRef.current!.set(syncKey, persisted);
          } else {
            syncedShellFingerprintByKeyRef.current!.delete(syncKey);
          }
        }
        syncedPayloadFingerprintByKeyRef.current.delete(syncKey);
        streamingThrottleRef.current?.clear(syncKey);
        retryAttemptsByKeyRef.current.delete(syncKey);
        retryScheduledFingerprintByKeyRef.current.delete(syncKey);
        const timer = retryTimerByKeyRef.current.get(syncKey);
        if (timer !== undefined) {
          clearTimeout(timer);
          retryTimerByKeyRef.current.delete(syncKey);
        }
      }
    }

    const releaseSubscriptionIfSettled = (
      syncKey: string,
      syncedDetail?: { readonly runs: TeamSyncLocalThreadInput["runs"] } | null,
      hasLiveDetail?: boolean,
    ) => {
      if (!subscriptionsByKeyRef.current.has(syncKey)) return;
      const latest = latestEntryByKeyRef.current.get(syncKey);
      if (!latest || latest.isActive) return;
      if (
        syncInFlightFingerprintByKeyRef.current.has(syncKey) ||
        pendingRetryByKeyRef.current.has(syncKey) ||
        retryTimerByKeyRef.current.has(syncKey)
      ) {
        return;
      }
      if (syncedShellFingerprintByKeyRef.current!.get(syncKey) !== latest.shellFingerprint) return;
      let detailToCheck: { readonly runs: TeamSyncLocalThreadInput["runs"] } | null;
      let detailIsLive: boolean;
      if (syncedDetail !== undefined && hasLiveDetail !== undefined) {
        detailToCheck = syncedDetail;
        detailIsLive = hasLiveDetail;
      } else {
        const current = buildLocalSyncPayload({
          localEnvironmentId: latest.localEnvironmentId,
          localEnvironmentLabel: latest.localEnvironmentLabel,
          teamProjectId: latest.teamProjectId,
          defaultViewId: latest.defaultViewId,
          initialLocked: latest.initialLocked,
          shell: latest.shell,
        });
        const currentFingerprint = JSON.stringify({ ...current.payload, syncSeq: undefined });
        if (syncedPayloadFingerprintByKeyRef.current.get(syncKey) !== currentFingerprint) return;
        detailToCheck = current.hasLoadedDetail ? { runs: current.payload.runs } : null;
        detailIsLive = current.hasLiveDetail;
      }
      if (latest.shell.deletedAt === null && !detailIsLive) return;
      if (!isLocalSyncDetailSettledForShell(latest.shell, detailToCheck)) return;
      const unsubscribe = subscriptionsByKeyRef.current.get(syncKey);
      if (unsubscribe) {
        unsubscribe();
        subscriptionsByKeyRef.current.delete(syncKey);
      }
    };

    const executeSync = (syncKey: string, options?: { readonly force?: boolean }) => {
      const entry = latestEntryByKeyRef.current.get(syncKey);
      if (!entry) return;
      const isClosingRequest = pendingClosingEntriesByKeyRef.current.get(syncKey) === entry;
      if (!liveTeamEnvIdsRef.current.has(entry.teamEnvironmentId)) {
        return;
      }
      const {
        payload: basePayload,
        hasLoadedDetail,
        hasLiveDetail,
      } = buildLocalSyncPayload({
        localEnvironmentId: entry.localEnvironmentId,
        localEnvironmentLabel: entry.localEnvironmentLabel,
        teamProjectId: entry.teamProjectId,
        defaultViewId: entry.defaultViewId,
        initialLocked: entry.initialLocked,
        shell: entry.shell,
      });
      const syncedDetail = hasLoadedDetail ? { runs: basePayload.runs } : null;
      const canPersistSettledDetail =
        !isClosingRequest &&
        !entry.isActive &&
        (entry.shell.deletedAt !== null || hasLiveDetail) &&
        isLocalSyncDetailSettledForShell(entry.shell, syncedDetail);
      const fingerprint = JSON.stringify({ ...basePayload, syncSeq: undefined });
      if (syncedPayloadFingerprintByKeyRef.current.get(syncKey) === fingerprint) {
        setSyncedShellFingerprint(syncKey, entry.shellFingerprint, {
          persist: canPersistSettledDetail,
        });
        if (isClosingRequest) {
          pendingClosingEntriesByKeyRef.current.delete(syncKey);
          if (latestEntryByKeyRef.current.get(syncKey) === entry) {
            latestEntryByKeyRef.current.delete(syncKey);
          }
          deleteSyncedShellFingerprint(syncKey);
          syncedPayloadFingerprintByKeyRef.current.delete(syncKey);
          streamingThrottleRef.current?.clear(syncKey);
          retryAttemptsByKeyRef.current.delete(syncKey);
          retryScheduledFingerprintByKeyRef.current.delete(syncKey);
        } else {
          releaseSubscriptionIfSettled(syncKey, syncedDetail, hasLiveDetail);
        }
        return;
      }
      if (!options?.force) {
        const scheduledFingerprint = retryScheduledFingerprintByKeyRef.current.get(syncKey);
        if (
          scheduledFingerprint === fingerprint &&
          (retryTimerByKeyRef.current.has(syncKey) ||
            (retryAttemptsByKeyRef.current.get(syncKey) ?? 0) >= MAX_SYNC_RETRIES)
        ) {
          return;
        }
      }
      const inFlightKey = `${fingerprint}\0${canPersistSettledDetail ? "1" : "0"}`;
      const inFlightFingerprint = syncInFlightFingerprintByKeyRef.current.get(syncKey);
      if (inFlightFingerprint !== undefined) {
        if (inFlightFingerprint !== inFlightKey) {
          pendingRetryByKeyRef.current.set(syncKey, entry);
        }
        return;
      }
      const existingTimer = retryTimerByKeyRef.current.get(syncKey);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        retryTimerByKeyRef.current.delete(syncKey);
      }
      syncInFlightFingerprintByKeyRef.current.set(syncKey, inFlightKey);
      pendingRetryByKeyRef.current.delete(syncKey);
      let shouldRelease = false;
      void syncLocalThread({
        environmentId: entry.teamEnvironmentId,
        input: basePayload,
      })
        .then((result) => {
          if (result._tag === "Success") {
            syncedPayloadFingerprintByKeyRef.current.set(syncKey, fingerprint);
            setSyncedShellFingerprint(syncKey, entry.shellFingerprint, {
              persist: canPersistSettledDetail,
            });
            retryAttemptsByKeyRef.current.delete(syncKey);
            retryScheduledFingerprintByKeyRef.current.delete(syncKey);
            if (isClosingRequest) {
              if (pendingClosingEntriesByKeyRef.current.get(syncKey) === entry) {
                pendingClosingEntriesByKeyRef.current.delete(syncKey);
                if (latestEntryByKeyRef.current.get(syncKey) === entry) {
                  latestEntryByKeyRef.current.delete(syncKey);
                }
                deleteSyncedShellFingerprint(syncKey);
                syncedPayloadFingerprintByKeyRef.current.delete(syncKey);
                streamingThrottleRef.current?.clear(syncKey);
              }
            } else {
              shouldRelease = true;
            }
          } else {
            const squashed = squashAtomCommandFailure(result);
            if (isPermanentSyncError(squashed)) {
              retryAttemptsByKeyRef.current.delete(syncKey);
              retryScheduledFingerprintByKeyRef.current.delete(syncKey);
              if (
                isClosingRequest &&
                pendingClosingEntriesByKeyRef.current.get(syncKey) === entry
              ) {
                pendingClosingEntriesByKeyRef.current.delete(syncKey);
                if (latestEntryByKeyRef.current.get(syncKey) === entry) {
                  latestEntryByKeyRef.current.delete(syncKey);
                }
              }
              return;
            }
            const attempt = (retryAttemptsByKeyRef.current.get(syncKey) ?? 0) + 1;
            retryAttemptsByKeyRef.current.set(syncKey, attempt);
            retryScheduledFingerprintByKeyRef.current.set(syncKey, fingerprint);
            if (attempt <= MAX_SYNC_RETRIES) {
              const delayMs = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
              const timer = setTimeout(() => {
                retryTimerByKeyRef.current.delete(syncKey);
                executeSyncRef.current(syncKey, { force: true });
              }, delayMs);
              retryTimerByKeyRef.current.set(syncKey, timer);
            }
          }
        })
        .finally(() => {
          syncInFlightFingerprintByKeyRef.current.delete(syncKey);
          const pending = pendingRetryByKeyRef.current.get(syncKey);
          if (pending) {
            pendingRetryByKeyRef.current.delete(syncKey);
            scheduleSync(pending.syncKey);
          } else if (shouldRelease) {
            releaseSubscriptionIfSettled(syncKey, syncedDetail, hasLiveDetail);
          }
        });
    };

    executeSyncRef.current = executeSync;

    const scheduleSync = (syncKey: string, options?: { readonly immediate?: boolean }) => {
      const entry = latestEntryByKeyRef.current.get(syncKey);
      if (!entry) return;
      const isClosingRequest = pendingClosingEntriesByKeyRef.current.get(syncKey) === entry;
      streamingThrottleRef.current?.schedule(syncKey, {
        isActive: entry.isActive && !isClosingRequest,
        immediate: options?.immediate === true || isClosingRequest,
      });
    };

    for (const [syncKey, entry] of currentEntriesByKey) {
      const isDirty =
        syncedShellFingerprintByKeyRef.current!.get(syncKey) !== entry.shellFingerprint;
      if (!isDirty && !entry.isActive) {
        releaseSubscriptionIfSettled(syncKey);
        continue;
      }
      if (!subscriptionsByKeyRef.current.has(syncKey)) {
        const atom = environmentThreadStateAtom(entry.localEnvironmentId, entry.shell.id);
        const unsubscribe = appAtomRegistry.subscribe(atom, () => {
          scheduleSync(syncKey);
        });
        subscriptionsByKeyRef.current.set(syncKey, unsubscribe);
      }
      scheduleSync(syncKey);
    }

    for (const syncKey of pendingClosingEntriesByKeyRef.current.keys()) {
      scheduleSync(syncKey, { immediate: true });
    }
  }, [environments, primaryEnvironmentId, projects, syncLocalThread, teamStates, threadShells]);

  // 2. Owner notifications when a colleague leaves a new pending note on a thread owned by currentMember.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fires in-app/desktop notifications when newly arriving team thread notes target the current member's threads
  useEffect(() => {
    for (const [teamEnvId, state] of teamStates) {
      if (state.team === null || state.currentMember === null) continue;
      const isInitialLoad = !initializedTeamEnvsRef.current.has(teamEnvId);
      const currentMemberId = state.currentMember.id;

      for (const [threadId, notes] of state.threadNotesByThreadId) {
        const attribution = state.attributionByThreadId.get(threadId);
        for (const note of notes) {
          if (seenNoteIdsRef.current.has(note.id)) continue;
          seenNoteIdsRef.current.add(note.id);
          if (isInitialLoad) continue;
          if (note.status !== "pending") continue;
          if (note.authorMemberId === currentMemberId) continue;
          // Fail closed if thread attribution has not loaded yet so non-owners never receive spurious alerts.
          if (!attribution || attribution.creatorMemberId !== currentMemberId) continue;

          const targetEnvId: EnvironmentId =
            attribution?.isLocalSynced && attribution.executionEnvironmentId
              ? attribution.executionEnvironmentId
              : teamEnvId;
          const title = m(msg`New note from ${{ author: note.authorPseudo }}`);
          const bodyPreview =
            note.originalBody.length > 140
              ? `${note.originalBody.slice(0, 137)}…`
              : note.originalBody;
          const settings = getClientSettings();
          const { notificationMode: mode, inAppNotificationsEnabled } = settings;
          const teamId = state.team.id;
          const soundPreset = resolveTeamNotificationSoundPreset({
            teamId,
            teamNotificationSounds: settings.teamNotificationSounds,
          });
          if (hasNotificationSound(mode) && soundPreset !== "off") {
            void playNotificationSound(
              "input",
              () => {
                const latest = getClientSettings();
                return (
                  hasNotificationSound(latest.notificationMode) &&
                  resolveTeamNotificationSoundPreset({
                    teamId,
                    teamNotificationSounds: latest.teamNotificationSounds,
                  }) !== "off"
                );
              },
              soundPreset,
            );
          }
          if (inAppNotificationsEnabled) {
            const toastId = toastManager.add({
              type: "info",
              title,
              description: bodyPreview,
              data: {
                hideCopyButton: true,
                leadingIcon: <StickyNoteIcon aria-hidden className="size-4 text-info-foreground" />,
              },
              actionProps: {
                children: m(msg("Open thread")),
                onClick: () => {
                  toastManager.close(toastId);
                  void router.navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId: targetEnvId, threadId: threadId as ThreadId },
                  });
                },
              },
            });
          }
          if (
            hasDesktopNotifications(mode) &&
            !(document.visibilityState === "visible" && document.hasFocus()) &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          ) {
            try {
              const desktopNotification = new Notification(title, {
                body: bodyPreview,
                tag: `team-note:${note.id}`,
                silent: true,
              });
              desktopNotification.onclick = () => {
                window.focus();
                void router.navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId: targetEnvId, threadId: threadId as ThreadId },
                });
              };
            } catch {
              // Some browsers expose Notification but reject desktop presentation.
            }
          }
        }
      }
      initializedTeamEnvsRef.current.add(teamEnvId);
    }
  }, [router, teamStates]);

  // 3. Milestone 6: Sync connected Team Servers' providers, project mappings, member token,
  // and live assetsRevision to the local primary t3server so virtual team:<teamId>:* instances
  // and isolated team skill/pre-prompt profiles stay automatically provisioned.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes Team Server provider/asset bindings to local t3server as team state updates
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    const activeTeamIds = new Set<TeamId>();
    const connectedActiveEnvIds = new Set<EnvironmentId>();
    const envById = new Map(environments.map((env) => [env.environmentId, env] as const));
    const preparedHttpBaseUrlByEnvId = new Map<EnvironmentId, string>();
    const sessionIdByEnvId = new Map<EnvironmentId, string>();
    environments.forEach((env, index) => {
      const prepared = Option.getOrNull(preparedConnections[index] ?? Option.none());
      if (prepared?.httpBaseUrl) {
        preparedHttpBaseUrlByEnvId.set(env.environmentId, prepared.httpBaseUrl);
      }
      const sessionResult = sessionStates[index];
      const sessionId =
        sessionResult !== undefined
          ? (AsyncResult.getOrElse(sessionResult, () => null)?.sessionId ?? null)
          : null;
      if (sessionId !== null) {
        sessionIdByEnvId.set(env.environmentId, sessionId);
      }
    });

    const clearBindingRetryTimer = (teamId: TeamId) => {
      const timer = bindingRetryTimerByTeamIdRef.current.get(teamId);
      if (timer !== undefined) {
        clearTimeout(timer);
        bindingRetryTimerByTeamIdRef.current.delete(teamId);
      }
    };

    const invalidateEnvSyncToken = (envId: EnvironmentId) => {
      localSyncTokenByTeamEnvRef.current.delete(envId);
      sessionRotationGenByEnvIdRef.current.set(
        envId,
        (sessionRotationGenByEnvIdRef.current.get(envId) ?? 0) + 1,
      );
    };

    const scheduleBindingRetry = (teamId: TeamId, failedFingerprint: string) => {
      if (unmountedRef.current) return;
      const attempt = bindingRetryAttemptsByTeamIdRef.current.get(teamId) ?? 0;
      if (attempt >= MAX_SYNC_RETRIES) return;
      bindingRetryAttemptsByTeamIdRef.current.set(teamId, attempt + 1);
      clearBindingRetryTimer(teamId);
      const delayMs = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
      const timer = setTimeout(() => {
        bindingRetryTimerByTeamIdRef.current.delete(teamId);
        if (unmountedRef.current) return;
        if (bindingDesiredByTeamIdRef.current.get(teamId)?.fingerprint === failedFingerprint) {
          flushTeamBinding(teamId);
        }
      }, delayMs);
      bindingRetryTimerByTeamIdRef.current.set(teamId, timer);
    };

    const runBindingQueue = async (teamId: TeamId) => {
      while (!unmountedRef.current) {
        const pendingRemovePrimaryEnvId = bindingPendingRemoveByTeamIdRef.current.get(teamId);
        if (pendingRemovePrimaryEnvId !== undefined) {
          bindingPendingRemoveByTeamIdRef.current.delete(teamId);
          bindingDesiredByTeamIdRef.current.delete(teamId);
          syncedBindingFingerprintByTeamIdRef.current.delete(teamId);
          syncedAssetsRevisionByTeamIdRef.current.delete(teamId);
          clearBindingRetryTimer(teamId);
          bindingRetryAttemptsByTeamIdRef.current.delete(teamId);
          await removeLocalBinding({
            environmentId: pendingRemovePrimaryEnvId,
            input: { teamId },
          });
          continue;
        }

        const desired = bindingDesiredByTeamIdRef.current.get(teamId);
        if (!desired) break;
        if (syncedBindingFingerprintByTeamIdRef.current.get(teamId) === desired.fingerprint) {
          const syncedRevision = syncedAssetsRevisionByTeamIdRef.current.get(teamId) ?? -1;
          if (desired.assetsRevision > syncedRevision) {
            syncedAssetsRevisionByTeamIdRef.current.set(teamId, desired.assetsRevision);
            void notifyLocalAssetsUpdated({
              environmentId: desired.primaryEnvironmentId,
              input: {
                teamId,
                revision: NonNegativeInt.make(Math.max(0, desired.assetsRevision)),
              },
            });
          }
          break;
        }

        let memberToken = localSyncTokenByTeamEnvRef.current.get(desired.teamEnvId);
        if (!memberToken) {
          const issued = await issueLocalSyncToken({
            environmentId: desired.teamEnvId,
            input: {},
          });
          if (unmountedRef.current) break;
          if (issued._tag === "Success") {
            const tokenStillValid =
              connectedActiveMemberByEnvIdRef.current.get(desired.teamEnvId) === desired.memberId &&
              (sessionRotationGenByEnvIdRef.current.get(desired.teamEnvId) ?? 0) ===
                desired.sessionRotationGen;
            if (!tokenStillValid) {
              continue;
            }
            memberToken = issued.value.token;
            localSyncTokenByTeamEnvRef.current.set(desired.teamEnvId, memberToken);
          } else {
            const stillCurrent =
              !bindingPendingRemoveByTeamIdRef.current.has(teamId) &&
              bindingDesiredByTeamIdRef.current.get(teamId)?.fingerprint === desired.fingerprint;
            if (stillCurrent) {
              if (isPermanentSyncError(squashAtomCommandFailure(issued))) {
                clearBindingRetryTimer(teamId);
                bindingRetryAttemptsByTeamIdRef.current.set(teamId, MAX_SYNC_RETRIES);
              } else {
                scheduleBindingRetry(teamId, desired.fingerprint);
              }
              break;
            }
            continue;
          }
        }

        // Discard superseded writes before calling syncLocalBinding so stale URLs/tokens are
        // never persisted and removed bindings are never resurrected.
        if (
          unmountedRef.current ||
          bindingPendingRemoveByTeamIdRef.current.has(teamId) ||
          bindingDesiredByTeamIdRef.current.get(teamId)?.fingerprint !== desired.fingerprint
        ) {
          continue;
        }

        const synced = await syncLocalBinding({
          environmentId: desired.primaryEnvironmentId,
          input: {
            teamId: desired.teamId,
            teamName: desired.teamName,
            teamType: desired.teamType,
            teamServerUrl: desired.teamServerUrl,
            memberId: TeamMemberId.make(desired.memberId),
            memberToken,
            providers: [...desired.providers],
            projects: desired.projects,
            assetsRevision: NonNegativeInt.make(Math.max(0, desired.assetsRevision)),
            allowMemberCodexLogin: desired.allowMemberCodexLogin,
            ...(desired.codexSeatMode !== undefined
              ? { codexSeatMode: desired.codexSeatMode }
              : {}),
            ...(desired.antigravitySeatMode !== undefined
              ? { antigravitySeatMode: desired.antigravitySeatMode }
              : {}),
            ...(desired.antigravityAuthMethod !== undefined
              ? { antigravityAuthMethod: desired.antigravityAuthMethod }
              : {}),
            antigravityGcpProject: desired.antigravityGcpProject,
            antigravityGcpLocation: desired.antigravityGcpLocation,
          },
        });
        if (unmountedRef.current) break;

        const stillCurrent =
          !bindingPendingRemoveByTeamIdRef.current.has(teamId) &&
          bindingDesiredByTeamIdRef.current.get(teamId)?.fingerprint === desired.fingerprint;

        if (synced._tag === "Success" && synced.value?.synced === true) {
          bindingRetryAttemptsByTeamIdRef.current.delete(teamId);
          clearBindingRetryTimer(teamId);
          // Record what the server actually persisted so an A -> B -> A revert re-writes A.
          syncedBindingFingerprintByTeamIdRef.current.set(teamId, desired.fingerprint);
          syncedAssetsRevisionByTeamIdRef.current.set(teamId, synced.value.assetsRevision);
          if (stillCurrent) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("t3:team-local-binding-synced", {
                  detail: {
                    teamId,
                    localAntigravityAuth: synced.value.localAntigravityAuth ?? null,
                  },
                }),
              );
            }
            const latestDesired = bindingDesiredByTeamIdRef.current.get(teamId);
            if (
              latestDesired !== undefined &&
              latestDesired.assetsRevision > synced.value.assetsRevision
            ) {
              syncedAssetsRevisionByTeamIdRef.current.set(teamId, latestDesired.assetsRevision);
              void notifyLocalAssetsUpdated({
                environmentId: latestDesired.primaryEnvironmentId,
                input: {
                  teamId,
                  revision: NonNegativeInt.make(Math.max(0, latestDesired.assetsRevision)),
                },
              });
            }
            break;
          }
          continue;
        }

        if (synced._tag !== "Success") {
          // Transport failure has an unknown server outcome; clear the cached fingerprint so
          // an A -> B (lost reply) -> A revert reconciles A even during retry backoff.
          syncedBindingFingerprintByTeamIdRef.current.delete(teamId);
        }

        if (stillCurrent) {
          if (synced._tag !== "Success" && isPermanentSyncError(squashAtomCommandFailure(synced))) {
            clearBindingRetryTimer(teamId);
            bindingRetryAttemptsByTeamIdRef.current.set(teamId, MAX_SYNC_RETRIES);
          } else {
            scheduleBindingRetry(teamId, desired.fingerprint);
          }
          break;
        }
      }
    };

    const flushTeamBinding = (teamId: TeamId) => {
      if (bindingInFlightTeamIdsRef.current.has(teamId)) return;
      bindingInFlightTeamIdsRef.current.add(teamId);
      void runBindingQueue(teamId).finally(() => {
        bindingInFlightTeamIdsRef.current.delete(teamId);
      });
    };

    for (const [teamEnvId, state] of teamStates) {
      if (teamEnvId === primaryEnvironmentId) continue;
      if (
        state.team === null ||
        state.currentMember === null ||
        state.currentMember.status !== "active"
      ) {
        continue;
      }
      connectedActiveEnvIds.add(teamEnvId);
    }

    // Preserve cached sync tokens and binding fingerprints across transient disconnects when
    // the bound sessionId is known, so reconnecting on the same session and URL does not mint
    // a new token and cause ProviderInstanceRegistry to interrupt active local turns.
    for (const trackedEnvId of connectedActiveMemberByEnvIdRef.current.keys()) {
      if (connectedActiveEnvIds.has(trackedEnvId)) continue;
      const envStillRegistered = envById.has(trackedEnvId);
      const envTeamState = teamStates.get(trackedEnvId);
      // Disconnected/reconnecting environments are absent from `teamStates`; an explicit
      // connected snapshot with `team: null` or non-active `currentMember` must evict.
      const keepSessionAcrossTransientDisconnect =
        envStillRegistered &&
        envTeamState === undefined &&
        connectedSessionIdByEnvIdRef.current.has(trackedEnvId);
      if (!keepSessionAcrossTransientDisconnect) {
        connectedActiveMemberByEnvIdRef.current.delete(trackedEnvId);
        connectedSessionIdByEnvIdRef.current.delete(trackedEnvId);
        invalidateEnvSyncToken(trackedEnvId);
      }
      for (const [boundTeamId, boundEnvId] of envIdByBoundTeamIdRef.current) {
        if (boundEnvId === trackedEnvId) {
          if (!keepSessionAcrossTransientDisconnect) {
            syncedBindingFingerprintByTeamIdRef.current.delete(boundTeamId);
          }
          bindingDesiredByTeamIdRef.current.delete(boundTeamId);
          clearBindingRetryTimer(boundTeamId);
          bindingRetryAttemptsByTeamIdRef.current.delete(boundTeamId);
        }
      }
    }

    for (const [teamEnvId, state] of teamStates) {
      if (teamEnvId === primaryEnvironmentId) continue;
      if (
        state.team === null ||
        state.currentMember === null ||
        state.currentMember.status !== "active"
      ) {
        continue;
      }
      const env = envById.get(teamEnvId);
      const teamId = state.team.id;
      const teamName = state.team.name;
      const previousConnectedMember = connectedActiveMemberByEnvIdRef.current.get(teamEnvId);
      if (previousConnectedMember !== state.currentMember.id) {
        connectedActiveMemberByEnvIdRef.current.set(teamEnvId, state.currentMember.id);
        connectedSessionIdByEnvIdRef.current.delete(teamEnvId);
        invalidateEnvSyncToken(teamEnvId);
        syncedBindingFingerprintByTeamIdRef.current.delete(teamId);
      }

      // Relay (T3 Connect) DPoP sessions expire after 1 hour and rotate seamlessly in place;
      // invalidate the old session-bound local-sync token so the local server never hits 403.
      const currentSessionId = sessionIdByEnvId.get(teamEnvId);
      if (currentSessionId !== undefined) {
        const previousSessionId = connectedSessionIdByEnvIdRef.current.get(teamEnvId);
        if (previousSessionId === undefined) {
          connectedSessionIdByEnvIdRef.current.set(teamEnvId, currentSessionId);
        } else if (previousSessionId !== currentSessionId) {
          connectedSessionIdByEnvIdRef.current.set(teamEnvId, currentSessionId);
          invalidateEnvSyncToken(teamEnvId);
          syncedBindingFingerprintByTeamIdRef.current.delete(teamId);
        }
      }
      const sessionRotationGen = sessionRotationGenByEnvIdRef.current.get(teamEnvId) ?? 0;

      activeTeamIds.add(teamId);
      envIdByBoundTeamIdRef.current.set(teamId, teamEnvId);
      bindingPendingRemoveByTeamIdRef.current.delete(teamId);

      const teamServerUrl = resolveTeamServerBindingUrl({
        preparedHttpBaseUrl: preparedHttpBaseUrlByEnvId.get(teamEnvId),
        displayUrl: env?.displayUrl,
        relayManaged: env?.relayManaged === true,
      });
      if (!teamServerUrl) {
        bindingDesiredByTeamIdRef.current.delete(teamId);
        clearBindingRetryTimer(teamId);
        bindingRetryAttemptsByTeamIdRef.current.delete(teamId);
        continue;
      }

      const localProjects = projects.filter(
        (project) => project.environmentId === primaryEnvironmentId,
      );
      const projectsPayload = state.teamProjects.map((assignment) => {
        const matchedLocal =
          localProjects.find((p) => p.id === assignment.projectId) ??
          (assignment.repoIdentityKey !== null
            ? localProjects.find((p) =>
                extractProjectRepoIdentityKeys(p.repositoryIdentity).includes(
                  assignment.repoIdentityKey!,
                ),
              )
            : undefined);
        return {
          localProjectId: matchedLocal?.id ?? assignment.projectId,
          teamProjectId: assignment.projectId,
          repoIdentityKey: assignment.repoIdentityKey,
        };
      });
      const bindingFingerprint = JSON.stringify({
        teamType: state.team.teamType,
        teamId,
        teamName,
        teamServerUrl,
        sessionRotationGen,
        allowMemberCodexLogin: state.team.allowMemberCodexLogin === true,
        codexSeatMode: resolveTeamCodexSeatMode(state.team),
        antigravitySeatMode: state.team.antigravitySeatMode ?? "disabled",
        antigravityAuthMethod: state.team.antigravityAuthMethod ?? "oauth-personal",
        antigravityGcpProject: state.team.antigravityGcpProject ?? null,
        antigravityGcpLocation: state.team.antigravityGcpLocation ?? null,
        providers: state.providers,
        projects: projectsPayload,
      });

      const previousBindingFingerprint = syncedBindingFingerprintByTeamIdRef.current.get(teamId);
      const previousDesiredFingerprint = bindingDesiredByTeamIdRef.current.get(teamId)?.fingerprint;
      const previousRevision = syncedAssetsRevisionByTeamIdRef.current.get(teamId) ?? -1;

      boundTeamIdsRef.current.add(teamId);
      bindingDesiredByTeamIdRef.current.set(teamId, {
        teamEnvId,
        primaryEnvironmentId,
        memberId: state.currentMember.id,
        sessionRotationGen,
        teamId,
        teamName,
        teamType: state.team.teamType,
        teamServerUrl,
        providers: [...state.providers],
        projects: projectsPayload,
        assetsRevision: state.assetsRevision,
        allowMemberCodexLogin: state.team.allowMemberCodexLogin === true,
        codexSeatMode: resolveTeamCodexSeatMode(state.team),
        antigravitySeatMode: state.team.antigravitySeatMode ?? "disabled",
        antigravityAuthMethod: state.team.antigravityAuthMethod ?? "oauth-personal",
        antigravityGcpProject: state.team.antigravityGcpProject ?? null,
        antigravityGcpLocation: state.team.antigravityGcpLocation ?? null,
        fingerprint: bindingFingerprint,
      });

      if (previousDesiredFingerprint !== bindingFingerprint) {
        clearBindingRetryTimer(teamId);
        bindingRetryAttemptsByTeamIdRef.current.delete(teamId);
      }
      if (previousBindingFingerprint !== bindingFingerprint) {
        if (
          previousDesiredFingerprint !== bindingFingerprint ||
          (!bindingRetryTimerByTeamIdRef.current.has(teamId) &&
            (bindingRetryAttemptsByTeamIdRef.current.get(teamId) ?? 0) < MAX_SYNC_RETRIES)
        ) {
          flushTeamBinding(teamId);
        }
      } else if (
        !bindingInFlightTeamIdsRef.current.has(teamId) &&
        state.assetsRevision > previousRevision
      ) {
        syncedAssetsRevisionByTeamIdRef.current.set(teamId, state.assetsRevision);
        void notifyLocalAssetsUpdated({
          environmentId: primaryEnvironmentId,
          input: {
            teamId,
            revision: NonNegativeInt.make(Math.max(0, state.assetsRevision)),
          },
        });
      }
    }

    // Only purge local bindings when the Team Server environment was explicitly removed
    // OR the Team Server affirmatively reports that membership is no longer active.
    // Transient offline/disconnect states (state.team === null while env stays registered)
    // preserve local bindings so offline laptops keep their team providers and skills.
    for (const previousTeamId of boundTeamIdsRef.current) {
      if (activeTeamIds.has(previousTeamId)) continue;
      const boundEnvId = envIdByBoundTeamIdRef.current.get(previousTeamId);
      const envStillRegistered = boundEnvId !== undefined && envById.has(boundEnvId);
      const envTeamState = boundEnvId !== undefined ? teamStates.get(boundEnvId) : undefined;
      const explicitlyRevoked =
        envTeamState?.team !== null &&
        envTeamState?.currentMember !== null &&
        envTeamState?.currentMember !== undefined &&
        envTeamState.currentMember.status !== "active";
      if (!envStillRegistered || explicitlyRevoked) {
        boundTeamIdsRef.current.delete(previousTeamId);
        envIdByBoundTeamIdRef.current.delete(previousTeamId);
        syncedBindingFingerprintByTeamIdRef.current.delete(previousTeamId);
        syncedAssetsRevisionByTeamIdRef.current.delete(previousTeamId);
        bindingDesiredByTeamIdRef.current.delete(previousTeamId);
        clearBindingRetryTimer(previousTeamId);
        bindingRetryAttemptsByTeamIdRef.current.delete(previousTeamId);
        if (boundEnvId !== undefined) {
          connectedActiveMemberByEnvIdRef.current.delete(boundEnvId);
          connectedSessionIdByEnvIdRef.current.delete(boundEnvId);
          invalidateEnvSyncToken(boundEnvId);
        }
        bindingPendingRemoveByTeamIdRef.current.set(previousTeamId, primaryEnvironmentId);
        flushTeamBinding(previousTeamId);
      }
    }
  }, [
    environments,
    issueLocalSyncToken,
    notifyLocalAssetsUpdated,
    preparedConnections,
    primaryEnvironmentId,
    projects,
    removeLocalBinding,
    sessionStates,
    syncLocalBinding,
    teamStates,
  ]);

  return null;
}
