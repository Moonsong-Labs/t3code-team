import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const sharedProvider = ProviderInstanceId.make("shared-context");

// Build shared payloads from allowed fields so newly added runtime fields stay private.
function sharedThread(
  thread: OrchestrationV2AppThread | OrchestrationV2ThreadShell,
): OrchestrationV2AppThread {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    providerInstanceId: sharedProvider,
    modelSelection: { instanceId: sharedProvider, model: "shared-context" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread.id },
    forkedFrom: null,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt: thread.archivedAt,
    deletedAt: thread.deletedAt,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
}

export function sharedMessage(
  message: OrchestrationV2ConversationMessage,
): OrchestrationV2ConversationMessage | null {
  if ((message.role !== "user" && message.role !== "assistant") || message.workflowScript)
    return null;
  return {
    id: message.id,
    threadId: message.threadId,
    role: message.role,
    text: message.text,
    createdBy: message.createdBy,
    creationSource: message.creationSource,
    runId: null,
    nodeId: null,
    attachments: [],
    streaming: message.streaming,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
}

export function sharedTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem | null {
  if (item.type !== "user_message" && item.type !== "assistant_message") return null;
  if (item.type === "user_message" && item.workflowScript) return null;
  const base = {
    id: item.id,
    threadId: item.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: item.ordinal,
    status: item.status,
    title: null,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
    messageId: item.messageId,
    text: item.text,
    ...(item.textOmitted === undefined ? {} : { textOmitted: item.textOmitted }),
  };
  return item.type === "user_message"
    ? {
        ...base,
        type: "user_message",
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        inputIntent: "turn_start",
        attachments: [],
      }
    : { ...base, type: "assistant_message", streaming: item.streaming };
}

export function sharedProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    thread: sharedThread(projection.thread),
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    plans: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    messages: projection.messages.flatMap((message) => {
      const safe = sharedMessage(message);
      return safe ? [safe] : [];
    }),
    turnItems: projection.turnItems.flatMap((item) => {
      const safe = sharedTurnItem(item);
      return safe ? [safe] : [];
    }),
    visibleTurnItems: projection.visibleTurnItems.flatMap((row) => {
      const item = sharedTurnItem(row.item);
      return item
        ? [
            {
              position: row.position,
              visibility: "local" as const,
              sourceThreadId: projection.thread.id,
              sourceItemId: item.id,
              item,
            },
          ]
        : [];
    }),
    updatedAt: projection.updatedAt,
  };
}

export function sharedShell(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell {
  return {
    ...sharedThread(thread),
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
}

export function sharedEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent | null {
  const base = { id: event.id, threadId: event.threadId, occurredAt: event.occurredAt };
  if (event.type === "message.updated") {
    const payload = sharedMessage(event.payload);
    return payload ? { ...base, type: event.type, payload } : null;
  }
  if (event.type === "turn-item.updated") {
    const payload = sharedTurnItem(event.payload);
    return payload ? { ...base, type: event.type, payload } : null;
  }
  if ("title" in event.payload && "modelSelection" in event.payload && "lineage" in event.payload) {
    return {
      ...base,
      type: event.type,
      payload: sharedThread(event.payload),
    } as OrchestrationV2DomainEvent;
  }
  return null;
}

export function sharedProject(project: OrchestrationProjectShell): OrchestrationProjectShell {
  const identity = project.repositoryIdentity;
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: "/",
    defaultModelSelection: null,
    scripts: [],
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    ...(project.archivedAt === undefined ? {} : { archivedAt: project.archivedAt }),
    ...(project.pinnedAt === undefined ? {} : { pinnedAt: project.pinnedAt }),
    repositoryIdentity: identity
      ? {
          canonicalKey: identity.canonicalKey,
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: identity.canonicalKey },
          ...(identity.origin ? { origin: { canonicalKey: identity.origin.canonicalKey } } : {}),
        }
      : null,
  };
}
