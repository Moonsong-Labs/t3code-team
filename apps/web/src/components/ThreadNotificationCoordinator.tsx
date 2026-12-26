import { m } from "~/i18n/messages";
import { getMessages, msg, mSource } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  resolveTeamNotificationSoundPreset,
  resolveThreadTeamId,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { TeamId, TeamQueuedMessageNotification } from "@t3tools/contracts/team";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  ListPlusIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { isWindowsPlatform } from "../lib/utils";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { readTeamEnvironmentStateFromRegistry, teamEnvironment } from "../state/team";
import { environmentThreadShells } from "../state/threads";
import {
  formatTeamNotificationThreadTitle,
  formatTeamQueuedMessageNotification,
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  resolveTeamEnvironmentThreadNotificationDecision,
  setNotificationBadge,
  teamQueuedMessageNotificationTag,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { readTeamThreadLocation } from "../state/team";
import {
  isTeamSnoozeActive,
  isTeamThreadSnoozedForNotification,
  overlayTeamThreadSnooze,
} from "./team/threadSnooze";
import { teamNotificationSnoozeAction } from "./team/notificationSnooze";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { toastManager } from "./ui/toast";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

type DeferredNotificationReason = "team_loading" | "thread_attribution" | "turn_attribution";
const RESTING_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** No run is working or queued, and no background work holds the last run's completion. */
const isAtRest = (thread: OrchestrationV2ThreadShell) =>
  RESTING_STATUSES.has(thread.status) && (thread.pendingBackgroundTasks ?? []).length === 0;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  readonly owningTeamByThread: Map<ThreadId, EnvironmentId>;
  deferred: Map<
    ThreadId,
    {
      readonly state: NotificationState;
      readonly kind: ThreadNotificationKind;
      reason: DeferredNotificationReason;
    }
  >;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      notification: Notification;
      isQueuedMessage?: boolean;
      visitedAtMs: number;
    }
  >();
  const badged = new Set<string>();
  const macDesktop = window.desktopBridge?.getClientPlatform() === "darwin";
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let notificationSequence = 0;
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`);

  const notificationTeamEnvironment = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const location = readTeamThreadLocation(environmentId, threadId, registry);
    const known = watched.get(environmentId)?.owningTeamByThread;
    if (location !== null && location.teamEnvironmentId !== environmentId) {
      known?.set(threadId, location.teamEnvironmentId);
    }
    return location?.teamEnvironmentId ?? known?.get(threadId) ?? environmentId;
  };
  const notificationTeamState = (environmentId: EnvironmentId, threadId: ThreadId) =>
    readTeamEnvironmentStateFromRegistry(
      registry,
      notificationTeamEnvironment(environmentId, threadId),
    );
  const notificationSnoozed = (
    environmentId: EnvironmentId,
    state: NotificationState,
    now: number,
  ) => {
    const teamState = notificationTeamState(environmentId, state.thread.id);
    return (
      isTeamThreadSnoozedForNotification(teamState, state.thread.id, now) ||
      isSnoozedForNotification(
        overlayTeamThreadSnooze(state.thread, teamState, {
          overlayVisit:
            notificationTeamEnvironment(environmentId, state.thread.id) === environmentId,
        }),
        state.completedAt,
        now,
      )
    );
  };

  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  /** The thread in the open tab of the route thread's panel. */
  const activePanelThreadId = (byThreadKey = useRightPanelStore.getState().byThreadKey) => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return null;
    const activeRef = { environmentId, threadId };
    if (isThreadPoppedOut(activeRef)) return null;
    const surface = selectActiveRightPanelSurface(byThreadKey, activeRef);
    return surface?.kind === "thread" ? surface.threadId : null;
  };
  /** Whether the main window shows the thread: on its own route, or a side chat as the open panel tab. */
  const isOnScreen = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const active = activeThread();
    if (active.environmentId !== environmentId || active.threadId === undefined) return false;
    if (active.threadId === thread.id) return true;
    return thread.lineage.sideChat === true && activePanelThreadId() === thread.id;
  };
  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  const forgetNotification = (tag: string, notification: Notification) => {
    if (pending.get(tag)?.notification !== notification) return;
    pending.delete(tag);
    if (badged.delete(tag)) setNotificationBadge(badged.size);
  };
  const trackNotification = (
    environmentId: EnvironmentId,
    threadOrId: EnvironmentThreadShell | ThreadId,
    notification: Notification,
    options?: { readonly isQueuedMessage?: boolean },
  ) => {
    const threadId = typeof threadOrId === "string" ? threadOrId : threadOrId.id;
    const tag =
      options?.isQueuedMessage === true
        ? notification.tag
        : threadNotificationTag(environmentId, threadId);
    pending.get(tag)?.notification.close();
    pending.set(tag, {
      environmentId,
      threadId,
      notification,
      visitedAtMs:
        typeof threadOrId === "string"
          ? Number.POSITIVE_INFINITY
          : visitedAtMs(
              overlayTeamThreadSnooze(
                threadOrId,
                notificationTeamState(environmentId, threadOrId.id),
                {
                  overlayVisit:
                    notificationTeamEnvironment(environmentId, threadOrId.id) === environmentId,
                },
              ),
            ),
      ...(options?.isQueuedMessage === true ? { isQueuedMessage: true } : {}),
    });
    badged.add(tag);
    setNotificationBadge(badged.size);
    if (macDesktop) {
      notification.addEventListener("close", () => forgetNotification(tag, notification));
    }
  };
  // Visits are only recorded while a window is focused, so a later visit means another client read it.
  // Team server environments track visits per member via `teamState.visitedByThreadId` (handled in
  // `unsubscribeTeam`), so ignore raw shell `lastVisitedAt` there to avoid shared colleague visits
  // on older servers closing a follower's notification.
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    if (readTeamEnvironmentStateFromRegistry(registry, environmentId)?.team != null) return;
    const tag = threadNotificationTag(environmentId, thread.id);
    const entry = pending.get(tag);
    if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) return;
    // Refocusing the already-open thread also marks it visited.
    if (macDesktop) {
      if (
        (document.hasFocus() && isOnScreen(environmentId, thread)) ||
        isThreadPopoutFocused(entry)
      )
        return;
    }
    entry.notification.close();
    forgetNotification(tag, entry.notification);
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<
    string,
    Array<{ readonly id: ToastId; readonly isQueuedMessage?: boolean }>
  >();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((entry) => entry.id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (
    shouldClose: (
      key: string,
      entry: { readonly id: ToastId; readonly isQueuedMessage?: boolean },
    ) => boolean,
  ) => {
    for (const [key, toastEntries] of openToasts) {
      const remaining: Array<{ readonly id: ToastId; readonly isQueuedMessage?: boolean }> = [];
      for (const toastEntry of toastEntries) {
        if (shouldClose(key, toastEntry)) {
          toastManager.close(toastEntry.id);
        } else {
          remaining.push(toastEntry);
        }
      }
      if (remaining.length === 0) openToasts.delete(key);
      else openToasts.set(key, remaining);
    }
  };
  const closeMatchingNotifications = (shouldClose: (key: string) => boolean) => {
    closeToasts(shouldClose);
    const count = badged.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  };
  const closeThreadNotifications = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    if (macDesktop) {
      const tag = threadNotificationTag(environmentId, threadId);
      const entry = pending.get(tag);
      if (entry && !badged.has(tag)) {
        entry.notification.close();
        forgetNotification(tag, entry.notification);
      }
    }
  };
  const closePanelThreadNotifications = () => {
    const { environmentId } = activeThread();
    const threadId = activePanelThreadId();
    if (environmentId === undefined || threadId === null) return;
    closeThreadNotifications(environmentId, threadId);
  };
  const closeOpenedThreadNotifications = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    closeThreadNotifications(environmentId, threadId);
    closePanelThreadNotifications();
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeMatchingNotifications(shouldClose);
  };
  const clearBadge = () => {
    badged.clear();
    setNotificationBadge(0);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    clearBadge();
  };
  // macOS can focus T3 before Notification Center finishes delivery. Withdrawing then
  // leaves an empty banner with no click target. Let the user open or dismiss it.
  const clearOnFocus = macDesktop ? clearBadge : clearPending;

  const playTeamAwareNotificationSound = (
    kind: ThreadNotificationKind,
    mode: ClientSettings["notificationMode"],
    teamId: TeamId | null,
    teamNotificationSounds: ClientSettings["teamNotificationSounds"],
  ) => {
    const teamSoundPreset =
      teamId === null
        ? null
        : resolveTeamNotificationSoundPreset({
            teamId,
            teamNotificationSounds,
          });
    if (!hasNotificationSound(mode) || teamSoundPreset === "off") return;
    const shouldPlay = () => {
      const latest = getClientSettings();
      if (!hasNotificationSound(latest.notificationMode)) return false;
      if (teamId === null) return true;
      return (
        resolveTeamNotificationSoundPreset({
          teamId,
          teamNotificationSounds: latest.teamNotificationSounds,
        }) !== "off"
      );
    };
    void (teamSoundPreset === null
      ? playNotificationSound(kind, shouldPlay)
      : playNotificationSound(kind, shouldPlay, teamSoundPreset));
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    m: MessageResolver,
  ) => {
    const { thread, status } = state;
    const watchedEntry = watched.get(environmentId);
    if (
      !inProjectScope(environmentId, thread) ||
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    ) {
      watchedEntry?.deferred.delete(thread.id);
      return;
    }
    const teamState = notificationTeamState(environmentId, thread.id);
    const now = Date.now();
    if (
      teamState?.attributionByThreadId.has(thread.id) &&
      (isTeamThreadSnoozedForNotification(teamState, thread.id, now) ||
        isSnoozedForNotification(
          overlayTeamThreadSnooze(thread, teamState, {
            overlayVisit: notificationTeamEnvironment(environmentId, thread.id) === environmentId,
          }),
          state.completedAt,
          now,
        ))
    )
      return;
    const decision = resolveTeamEnvironmentThreadNotificationDecision({
      teamState,
      threadId: thread.id,
      latestRunId: thread.latestRun?.runId ?? null,
      threadCreatedAt: thread.createdAt,
    });
    if (decision === "defer") {
      const reason: DeferredNotificationReason =
        teamState === null
          ? "team_loading"
          : !teamState.attributionByThreadId.has(thread.id)
            ? "thread_attribution"
            : "turn_attribution";
      watchedEntry?.deferred.set(thread.id, { state, kind, reason });
      return;
    }
    watchedEntry?.deferred.delete(thread.id);
    if (decision === "suppress") return;
    const notificationThreadTitle = formatTeamNotificationThreadTitle({
      title: thread.title,
      teamState,
      threadId: thread.id,
    });
    const resolveNotificationTeamId = (): TeamId | null => {
      if (teamState?.team != null) {
        return teamState.attributionByThreadId.get(thread.id)?.teamId ?? teamState.team.id;
      }
      const teamStates = new Map<EnvironmentId, TeamEnvironmentState>();
      for (const envId of registry.get(environmentSummaries.environmentIdsAtom)) {
        const envTeamState = readTeamEnvironmentStateFromRegistry(registry, envId);
        if (envTeamState?.team != null) teamStates.set(envId, envTeamState);
      }
      if (teamStates.size === 0) return null;
      const shellState = registry.get(environmentShell.stateValueAtom(environmentId));
      const projects =
        shellState !== null && Option.isSome(shellState.snapshot)
          ? (shellState.snapshot.value.projects ?? [])
          : [];
      const projectShell = projects.find((candidate) => candidate.id === state.raw.projectId);
      return resolveThreadTeamId({
        environmentId,
        threadId: thread.id,
        project: projectShell
          ? {
              id: projectShell.id,
              environmentId,
              repositoryIdentity: projectShell.repositoryIdentity,
            }
          : { id: state.raw.projectId, environmentId },
        teamStates,
      });
    };
    const settings = getClientSettings();
    const { notificationMode, inAppNotificationsEnabled, notificationsOnlyWhenNeeded } = settings;
    // Only when needed quiets sounds and system notifications for finished turns; toasts are their own setting.
    const mode =
      kind === "completion" &&
      !resolveThreadAlertKinds(notificationsOnlyWhenNeeded).notifyOnCompletion
        ? "off"
        : notificationMode;
    const teamId = resolveNotificationTeamId();
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    playTeamAwareNotificationSound(kind, mode, teamId, settings.teamNotificationSounds);
    const threadRef = { environmentId, threadId: thread.id };
    // A thread watched in its own focused window needs no toast or OS notification.
    if (isThreadPopoutFocused(threadRef)) return;
    const openThread = () =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: resolveThreadOpenRoute(threadRef, thread, false),
      });
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      // The main window has only a placeholder for a popped-out thread.
      (!isOnScreen(environmentId, thread) || isThreadPoppedOut(threadRef))
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: notificationThreadTitle,
        data: {
          ...teamNotificationSnoozeAction(
            registry,
            environmentId,
            thread.id,
            settings.timestampFormat,
            () => toastManager.close(toastId),
            thread,
          ),
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            openThread();
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), { id: toastId }]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const windows = isWindowsPlatform(navigator.platform);
    const tag = threadNotificationTag(environmentId, thread.id);
    try {
      const notification = new Notification(title, {
        body: notificationThreadTitle,
        // Closing the previous banner must not withdraw its replacement with the same native ID.
        tag: windows || macDesktop ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && windows,
      });
      trackNotification(environmentId, thread, notification);
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(tag, notification);
        if (revealThreadPopout(threadRef)) return;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openThread();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const presentQueuedMessage = (
    environmentId: EnvironmentId,
    teamId: TeamId,
    item: TeamQueuedMessageNotification,
    rawThreadTitle: string | null,
    thread: NotificationState["thread"] | undefined,
  ) => {
    if (
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: item.threadId }))
    ) {
      return;
    }
    const { title, body } = formatTeamQueuedMessageNotification({
      senderPseudo: item.senderPseudo,
      threadTitle: rawThreadTitle,
      messagePreview: item.messagePreview,
    });
    const settings = getClientSettings();
    const { notificationMode: mode, inAppNotificationsEnabled } = settings;
    const active = activeThread();
    playTeamAwareNotificationSound("input", mode, teamId, settings.teamNotificationSounds);
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      (active.environmentId !== environmentId || active.threadId !== item.threadId)
    ) {
      const toastKey = threadKey({ environmentId, threadId: item.threadId });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: "info",
        title,
        description: body,
        data: {
          ...teamNotificationSnoozeAction(
            registry,
            environmentId,
            item.threadId,
            settings.timestampFormat,
            () => toastManager.close(toastId),
            thread,
          ),
          hideCopyButton: true,
          leadingIcon: <ListPlusIcon aria-hidden className="size-4 text-info-foreground" />,
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: item.threadId },
            });
          },
        },
      });
      openToasts.set(toastKey, [
        ...(openToasts.get(toastKey) ?? []),
        { id: toastId, isQueuedMessage: true },
      ]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }
    try {
      const notification = new Notification(title, {
        body,
        tag: teamQueuedMessageNotificationTag(environmentId, item.threadId, item.queuedRunId),
        silent: true,
      });
      trackNotification(environmentId, item.threadId, notification, { isQueuedMessage: true });
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(notification.tag, notification);
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: item.threadId },
        });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      const sideChat = rawThread.lineage.sideChat === true;
      if (
        !sideChat &&
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      // A side chat first seen at rest has nothing to announce, so it is tracked from its next run.
      if (sideChat && prior === undefined && isAtRest(rawThread)) continue;
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // A side chat's requests notify through its parent.
      const needsAttention =
        status === "failed" ||
        status === "limited" ||
        (!sideChat &&
          (status === "input" ||
            status === "action" ||
            status === "request" ||
            status === "approval"));
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      closeVisitedPending(environmentId, thread);
    }
    entry.reconnecting = false;
    entry.previous = next;
    for (const threadId of entry.owningTeamByThread.keys()) {
      if (!next.has(threadId)) entry.owningTeamByThread.delete(threadId);
    }
    const now = Date.now();
    for (const [threadId, pendingDeferred] of entry.deferred) {
      const current = next.get(threadId);
      if (
        current === undefined ||
        current.thread.archivedAt !== null ||
        current.raw.latestRunStopRequested === true ||
        current.thread.latestRun?.runId !== pendingDeferred.state.thread.latestRun?.runId ||
        (pendingDeferred.kind === "input" &&
          current.attention !== pendingDeferred.state.attention) ||
        (pendingDeferred.kind === "completion" && !current.settled) ||
        notificationSnoozed(environmentId, current, now)
      ) {
        entry.deferred.delete(threadId);
      }
    }
    entry.gate.retain(new Set(next.keys()));
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet:
          state.raw.latestRunStopRequested === true ||
          state.raw.latestRunQuiet === true ||
          !inProjectScope(environmentId, state.thread),
        snoozed: notificationSnoozed(environmentId, state, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      owningTeamByThread: new Map(),
      deferred: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (!state) return;
        // Resolve Team visibility before another follow or attribution change can overtake this event.
        const teamState = notificationTeamState(environmentId, threadId);
        if (teamState === null || teamState.team !== null) {
          present(environmentId, state, kind, m);
          return;
        }
        void getMessages().then((m) => {
          if (watched.get(environmentId) !== entry) return;
          const current = entry.previous.get(threadId);
          if (current && visitedAtMs(current.thread) <= visitedAtMs(state.thread)) {
            present(environmentId, state, kind, m);
          }
        });
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        const nextThreads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (nextThreads !== null) {
          // Cursor and project events keep the thread snapshot. Requests and delegated
          // visibility are subscribed separately, so changes there still get observed.
          if (threads === nextThreads) return;
          threads = nextThreads;
          observeThreads(environmentId, entry, threads);
          return;
        }
        // Clear the comparison on disconnect so a reconnect observes even the same rows.
        threads = null;
        entry.reconnecting = true;
        entry.deferred.clear();
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    const MAX_SEEN_QUEUED_RUN_IDS = 1_000;
    const seenQueuedRunIds = new Set<string>();
    const rememberSeenQueuedRunId = (queuedRunId: string) => {
      seenQueuedRunIds.delete(queuedRunId);
      seenQueuedRunIds.add(queuedRunId);
      while (seenQueuedRunIds.size > MAX_SEEN_QUEUED_RUN_IDS) {
        const oldest = seenQueuedRunIds.values().next().value;
        if (oldest === undefined) break;
        seenQueuedRunIds.delete(oldest);
      }
    };
    const initialTeamState = readTeamEnvironmentStateFromRegistry(registry, environmentId);
    if (initialTeamState !== null) {
      for (const item of initialTeamState.queuedMessageNotifications) {
        rememberSeenQueuedRunId(item.queuedRunId);
      }
    }
    const unsubscribeTeam = registry.subscribe(teamEnvironment.state(environmentId), () => {
      const teamState = readTeamEnvironmentStateFromRegistry(registry, environmentId);
      if (teamState === null) return;
      if (
        teamState.team !== null &&
        teamState.currentMember !== null &&
        teamState.currentMember.status === "active"
      ) {
        const currentMemberId = teamState.currentMember.id;
        for (const item of teamState.queuedMessageNotifications) {
          if (seenQueuedRunIds.has(item.queuedRunId)) continue;
          rememberSeenQueuedRunId(item.queuedRunId);
          if (item.senderMemberId === currentMemberId) continue;
          if (
            !item.recipientMemberIds.includes(currentMemberId) ||
            isTeamSnoozeActive(teamState, item.threadId, Date.now())
          )
            continue;
          const thread = entry.previous.get(item.threadId)?.thread;
          const rawThreadTitle =
            thread?.title ??
            threads?.find((candidate) => candidate.id === item.threadId)?.title ??
            null;
          presentQueuedMessage(environmentId, teamState.team.id, item, rawThreadTitle, thread);
        }
      }
      const belongsToTeamUpdate = (displayEnv: EnvironmentId, threadId: ThreadId) =>
        notificationTeamEnvironment(displayEnv, threadId) === environmentId;
      const isRevokedTeamThread = (threadId: ThreadId) =>
        teamState.team !== null &&
        (teamState.currentMember === null ||
          teamState.currentMember.status !== "active" ||
          !teamState.attributionByThreadId.has(threadId));
      for (const [displayEnv, affected] of watched) {
        for (const [threadId, deferred] of affected.deferred) {
          if (!belongsToTeamUpdate(displayEnv, threadId)) continue;
          if (displayEnv !== environmentId && isRevokedTeamThread(threadId)) {
            affected.deferred.delete(threadId);
            continue;
          }
          const latestRunId = deferred.state.thread.latestRun?.runId ?? null;
          if (deferred.reason === "turn_attribution") {
            const matchedTurn =
              latestRunId !== null
                ? (teamState.turnAuthorByTurnId.get(latestRunId) ??
                  (teamState.latestTurnByThreadId.get(threadId)?.turnId === latestRunId
                    ? teamState.latestTurnByThreadId.get(threadId)
                    : undefined))
                : undefined;
            if (matchedTurn === undefined) {
              if (teamState.followedThreadIds.has(threadId)) {
                affected.deferred.delete(threadId);
              }
              continue;
            }
          }
          const decision = resolveTeamEnvironmentThreadNotificationDecision({
            teamState,
            threadId,
            latestRunId,
            threadCreatedAt: deferred.state.thread.createdAt,
          });
          if (decision === "allow") {
            affected.deferred.delete(threadId);
            const current = affected.previous.get(threadId);
            const now = Date.now();
            if (
              current !== undefined &&
              current.thread.archivedAt === null &&
              current.raw.latestRunStopRequested !== true &&
              current.raw.latestRunQuiet !== true &&
              (current.thread.latestRun?.runId ?? null) === latestRunId &&
              (deferred.kind === "input"
                ? current.attention === deferred.state.attention
                : current.settled) &&
              !notificationSnoozed(displayEnv, current, now)
            ) {
              present(displayEnv, current, deferred.kind, m);
            }
          } else if (decision === "suppress") {
            affected.deferred.delete(threadId);
          } else {
            deferred.reason = !teamState.attributionByThreadId.has(threadId)
              ? "thread_attribution"
              : "turn_attribution";
          }
        }
      }
      const isSilenced = (displayEnv: EnvironmentId, threadId: ThreadId) => {
        const previousState = watched.get(displayEnv)?.previous.get(threadId);
        return (
          (displayEnv !== environmentId && isRevokedTeamThread(threadId)) ||
          (previousState !== undefined &&
            notificationSnoozed(displayEnv, previousState, Date.now())) ||
          resolveTeamEnvironmentThreadNotificationDecision({
            teamState,
            threadId,
            latestRunId: previousState?.thread.latestRun?.runId ?? null,
            threadCreatedAt: previousState?.thread.createdAt ?? null,
          }) !== "allow"
        );
      };
      closeToasts((key, toastEntry) => {
        const parsed = parseThreadKey(key);
        if (!belongsToTeamUpdate(parsed.environmentId, parsed.threadId)) return false;
        return toastEntry.isQueuedMessage === true
          ? isRevokedTeamThread(parsed.threadId) ||
              isTeamSnoozeActive(teamState, parsed.threadId, Date.now())
          : isSilenced(parsed.environmentId, parsed.threadId);
      });
      const count = badged.size;
      for (const [tag, item] of pending) {
        if (!belongsToTeamUpdate(item.environmentId, item.threadId)) continue;
        const visitedAt =
          item.environmentId === environmentId
            ? teamState.visitedByThreadId.get(item.threadId)
            : undefined;
        const visitedOnTeam = visitedAt !== undefined && Date.parse(visitedAt) > item.visitedAtMs;
        const shouldCloseItem =
          item.isQueuedMessage === true
            ? isRevokedTeamThread(item.threadId) ||
              isTeamSnoozeActive(teamState, item.threadId, Date.now())
            : visitedOnTeam || isSilenced(item.environmentId, item.threadId);
        if (shouldCloseItem) {
          item.notification.close();
          pending.delete(tag);
          badged.delete(tag);
        }
      }
      if (count !== badged.size) setNotificationBadge(badged.size);
    });
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      unsubscribeTeam();
      entry.deferred.clear();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeMatchingNotifications((key) => !activeIds.has(parseThreadKey(key).environmentId));
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearOnFocus);
      window.addEventListener("focus", clearOnFocus);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearOnFocus);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots(
      {
        projects: registry.get(environmentProjects.projectsAtom),
        settings,
        groupScratchProjects: true,
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      mSource,
    );
    const scope = resolveSidebarProjectScope({
      groups,
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useUiStateStore.subscribe((state, previous) => {
    if (state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys) syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadNotifications);
  const unsubscribePanel = useRightPanelStore.subscribe((state, previous) => {
    if (state.byThreadKey === previous.byThreadKey) return;
    if (activePanelThreadId() !== activePanelThreadId(previous.byThreadKey)) {
      closePanelThreadNotifications();
    }
  });
  onSettings();

  return () => {
    unsubscribeSettings();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    unsubscribePanel();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
