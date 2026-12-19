import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  sharedEvent,
  sharedMessage,
  sharedProjection,
  sharedShell,
  sharedTurnItem,
} from "./sharedText.ts";
import { threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import {
  adaptThreadProjectionForUpstreamCompat,
  adaptThreadStreamItemForUpstreamCompat,
} from "./upstreamMobileCompat.ts";

const encodeProjection = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
const decodeMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const now = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
const threadId = ThreadId.make("shared-thread");
const base = {
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};
const message = Schema.decodeUnknownSync(OrchestrationV2TurnItem)({
  ...base,
  id: "message-item",
  type: "user_message",
  messageId: "message",
  createdBy: "user",
  creationSource: "web",
  inputIntent: "turn_start",
  text: "SHARED_TEXT",
  attachments: [],
  context: { version: 1, records: ["PRIVATE_CONTEXT"] },
});
const tool = Schema.decodeSync(OrchestrationV2TurnItem)({
  ...base,
  id: "tool",
  type: "dynamic_tool",
  toolName: "Read",
  input: { apiKey: "PRIVATE_TOOL" },
  output: "PRIVATE_OUTPUT",
  status: "completed",
});
const projection = Schema.decodeUnknownSync(OrchestrationV2ThreadProjection)({
  thread: {
    id: threadId,
    projectId: "project",
    title: "Shared title",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: ProviderInstanceId.make("PRIVATE_PROVIDER"),
    modelSelection: { instanceId: "PRIVATE_PROVIDER", model: "PRIVATE_MODEL" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "PRIVATE_BRANCH",
    worktreePath: "/PRIVATE_WORKTREE",
    activeProviderThreadId: "PRIVATE_SESSION",
    lineage: {
      parentThreadId: "PRIVATE_PARENT",
      relationshipToParent: "fork",
      rootThreadId: "PRIVATE_PARENT",
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [message, tool],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [message, tool].map((item, position) => ({
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  })),
  updatedAt: now,
});

describe("Personal Team shared text", () => {
  it("keeps conversation text and valid wire payloads while removing execution state and unknown fields", () => {
    const safe = sharedProjection(projection);
    expect(JSON.stringify(safe)).toContain("SHARED_TEXT");
    expect(JSON.stringify(safe)).not.toContain("PRIVATE_");
    expect(sharedTurnItem(tool)).toBeNull();
    expect(encodeProjection(safe)).toBeDefined();
    expect(JSON.stringify(sharedShell(threadShellFromProjection(projection)))).not.toContain(
      "PRIVATE_",
    );
    const event = {
      id: EventId.make("event"),
      threadId,
      occurredAt: now,
      type: "turn-item.updated" as const,
      payload: tool,
    };
    expect(sharedEvent(event)).toBeNull();

    const conversationMessage = decodeMessage({
      id: MessageId.make("m-private"),
      threadId,
      role: "assistant",
      text: "SHARED_MESSAGE_TEXT",
      createdBy: "agent",
      creationSource: "web",
      runId: RunId.make("PRIVATE_RUN"),
      nodeId: NodeId.make("PRIVATE_NODE"),
      attachments: [
        {
          type: "image",
          id: "PRIVATE_ATTACHMENT_ID",
          name: "PRIVATE_ATTACHMENT.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    });
    const safeMessage = sharedMessage(conversationMessage);
    expect(safeMessage).not.toBeNull();
    expect(safeMessage?.runId).toBeNull();
    expect(safeMessage?.nodeId).toBeNull();
    expect(safeMessage?.attachments).toEqual([]);
    expect(JSON.stringify(safeMessage)).toContain("SHARED_MESSAGE_TEXT");
    expect(JSON.stringify(safeMessage)).not.toContain("PRIVATE_");
    expect(
      sharedMessage({
        ...conversationMessage,
        id: MessageId.make("m-workflow"),
        role: "user",
        workflowScript: true,
        text: "PRIVATE_WORKFLOW_SCRIPT",
      }),
    ).toBeNull();
  });

  it.effect(
    "applies the same policy to initial snapshots, replayed and live events while preserving creator access",
    () =>
      Effect.gen(function* () {
        const lookup = {
          isTeamConfigured: () => Effect.succeed(true),
          isThreadTextOnly: () => Effect.succeed(true),
          getThreadTitlePrefixContextMap: () => Effect.succeed(new Map()),
          filterVisibleShellThreadIds: () => Effect.succeed(new Set([threadId])),
          canShowThreadInShell: () => Effect.succeed(true),
        };
        const sessionId = AuthSessionId.make("reader");
        const safe = yield* adaptThreadProjectionForUpstreamCompat(
          lookup,
          projection,
          false,
          sessionId,
        );
        expect(JSON.stringify(safe)).not.toContain("PRIVATE_");
        const events = yield* Stream.make(
          { kind: "snapshot" as const, snapshotSequence: 1, projection },
          {
            kind: "event" as const,
            sequence: 2,
            event: {
              id: EventId.make("tool-event"),
              threadId,
              occurredAt: now,
              type: "turn-item.updated" as const,
              payload: tool,
            },
          },
          {
            kind: "event" as const,
            sequence: 3,
            event: {
              id: EventId.make("text-event"),
              threadId,
              occurredAt: now,
              type: "turn-item.updated" as const,
              payload: message,
            },
          },
        ).pipe(
          Stream.mapEffect((item) =>
            adaptThreadStreamItemForUpstreamCompat(lookup, item, false, sessionId),
          ),
          Stream.runCollect,
        );
        expect(events[1]).toBeNull();
        expect(JSON.stringify(events)).not.toContain("PRIVATE_");
        expect(JSON.stringify(events)).toContain("SHARED_TEXT");
        expect(
          yield* adaptThreadProjectionForUpstreamCompat(
            { ...lookup, isThreadTextOnly: () => Effect.succeed(false) },
            projection,
            false,
            sessionId,
          ),
        ).toMatchObject(projection);
      }),
  );
});
