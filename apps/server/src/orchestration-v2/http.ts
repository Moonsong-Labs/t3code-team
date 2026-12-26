import { sharedMessage, sharedProject, sharedTurnItem } from "../team/sharedText.ts";
import { upstreamProviderIds } from "../team/upstreamProviderIds.ts";
import { loadMemberSnoozeOverlay } from "../team/threadSnooze.ts";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { OrchestrationV2ThreadBoundedSnapshot } from "@t3tools/contracts/orchestrationV2";
import { dedupeHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as SqlClient from "effect/sql/SqlClient";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  failEnvironmentOperationForbidden,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as TeamService from "../team/TeamService.ts";
import {
  adaptThreadProjectionForUpstreamCompat,
  adaptThreadShellsForUpstreamCompat,
  isTeamAwareClientRequest,
} from "../team/upstreamMobileCompat.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { matchesIfNoneMatch } from "../httpConditional.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  OLDER_THREAD_USER_TURN_LIMIT,
  type DeferredWorkMode,
} from "./threadHistoryPaging.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  loadShellUnlessResumable,
  loadSubscriberShellSnapshot,
  projectIdentitiesDigest,
} from "./ShellStream.ts";
import { encodeThreadSnapshotBody } from "./threadSnapshotBody.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { compactHistoryPageForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const isInvalidThreadHistoryCursorError = Schema.is(InvalidThreadHistoryCursorError);

const isThreadTranscriptTooLargeError = Schema.is(
  ThreadManagementService.ThreadTranscriptTooLargeError,
);

const encodeBoundedThreadSnapshotJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);

function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    const digest = yield* Digest.Digest;
    const teamServiceOption = yield* Effect.serviceOption(TeamService.TeamService);

    const assertTeamThreadReadable = Effect.fn("http.orchestration.assertTeamThreadReadable")(
      function* (sessionId: AuthSessionId, threadId: ThreadId) {
        if (Option.isNone(teamServiceOption)) return;
        const readable = yield* teamServiceOption.value.canReadThread(sessionId, threadId);
        if (!readable) {
          return yield* failEnvironmentOperationForbidden("team_thread_access_denied");
        }
      },
    );

    const enrichProjectShells = Effect.fn("http.orchestration.enrichProjectShells")(
      (projects: ReadonlyArray<OrchestrationProjectShell>) =>
        Effect.forEach(
          projects,
          (project) =>
            // Use available enrichment only; git probes can take a minute and exceed shell-snapshot budgets.
            projectEnrichment.getAvailable(project.workspaceRoot).pipe(
              Effect.map((enrichment) => ({
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              })),
            ),
          { concurrency: 16 },
        ),
    );

    const loadShellSnapshot = Effect.fn("http.orchestration.loadShellSnapshot")(function* (
      sessionId: AuthSessionId,
      options: {
        readonly omitIdleSubagents: boolean;
        readonly omitOlderSettled: boolean;
        readonly upstreamCompat: boolean;
        readonly compactShell: boolean;
        readonly compactIds: boolean;
      },
    ) {
      const isTeam =
        Option.isSome(teamServiceOption) && (yield* teamServiceOption.value.isTeamConfigured());
      // Pre-filter the active shell index before computing olderSettled cutoff & counts so
      // colleagues' hidden/unfollowed threads never inflate counts or push visible threads past the cap.
      const listShellIndex = isTeam
        ? threadManagement.listActiveShellIndex().pipe(
            Effect.flatMap((rows) =>
              teamServiceOption.value
                .filterVisibleShellThreadIds(
                  sessionId,
                  rows.map((row) => row.id),
                  { upstreamCompat: options.upstreamCompat },
                )
                .pipe(Effect.map((visibleIds) => rows.filter((row) => visibleIds.has(row.id)))),
            ),
          )
        : threadManagement.listActiveShellIndex();
      const { snapshot } = yield* loadSubscriberShellSnapshot({
        ...(isTeam && options.omitOlderSettled
          ? { loadThreadOverlay: loadMemberSnoozeOverlay(teamServiceOption.value, sessionId) }
          : {}),
        sql,
        listShellIndex,
        readThreads: (threadIds) =>
          threadManagement.readShellSnapshot({
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: projectStore.listShells(),
        latestSequence: applicationEvents.latestApplicationSequence,
        options,
      });
      const filteredThreads = isTeam
        ? yield* teamServiceOption.value
            .filterVisibleShellThreadIds(
              sessionId,
              snapshot.threads.map((thread) => thread.id),
              { upstreamCompat: options.upstreamCompat },
            )
            .pipe(
              Effect.map((visibleIds) =>
                snapshot.threads.filter((thread) => visibleIds.has(thread.id)),
              ),
              Effect.flatMap((threads) =>
                adaptThreadShellsForUpstreamCompat(
                  teamServiceOption.value,
                  threads,
                  options.upstreamCompat,
                  sessionId,
                ),
              ),
            )
        : snapshot.threads;
      const personalColleague =
        Option.isSome(teamServiceOption) &&
        (yield* teamServiceOption.value.isPersonalTeamColleague(sessionId));
      const visibleProjectIds =
        personalColleague && Option.isSome(teamServiceOption)
          ? yield* teamServiceOption.value.filterReadableProjectIds(
              sessionId,
              snapshot.projects.map((project) => project.id),
            )
          : null;
      const enrichedProjects = yield* enrichProjectShells(
        visibleProjectIds === null
          ? snapshot.projects
          : snapshot.projects.filter((project) => visibleProjectIds.has(project.id)),
      );
      const projects = personalColleague ? enrichedProjects.map(sharedProject) : enrichedProjects;
      return {
        ...snapshot,
        threads: filteredThreads,
        eventLogId: applicationEvents.eventLogId,
        projects,
        projectIdentities: projectIdentitiesDigest(projects),
        ...(options.compactShell ? { compactShell: true as const } : {}),
        ...(options.compactIds ? { idTable: true as const } : {}),
      };
    });

    // A client that holds rows names their cursor; a small answer tells it to keep them.
    const answerShellSnapshot = Effect.fn("http.orchestration.answerShellSnapshot")(function* (
      sessionId: AuthSessionId,
      query: {
        readonly omitIdleSubagents?: string;
        readonly omitOlderSettled?: string;
        readonly resumeFrom?: string;
        readonly eventLogId?: string;
        readonly compactShell?: string;
        readonly compactIds?: string;
      },
      upstreamCompat: boolean,
    ) {
      const isTeam =
        Option.isSome(teamServiceOption) && (yield* teamServiceOption.value.isTeamConfigured());
      const resumeFrom = query.resumeFrom === undefined ? Number.NaN : Number(query.resumeFrom);
      const result = yield* loadShellUnlessResumable({
        events: applicationEvents,
        eventLogId: query.eventLogId,
        resumeFrom:
          !isTeam && Number.isSafeInteger(resumeFrom) && resumeFrom >= 0 ? resumeFrom : undefined,
        loadSnapshot: loadShellSnapshot(sessionId, {
          omitIdleSubagents: query.omitIdleSubagents === "1",
          omitOlderSettled: query.omitOlderSettled === "1",
          upstreamCompat,
          compactShell: query.compactShell === "1",
          compactIds: query.compactIds === "1",
        }),
      });
      return upstreamCompat ? upstreamProviderIds(result) : result;
    });

    const loadThreadSnapshot = Effect.fn("http.orchestration.loadThreadSnapshot")(function* (
      threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
      failureReason:
        | "orchestration_thread_snapshot_failed"
        | "orchestration_thread_bounded_snapshot_failed"
        | "orchestration_thread_history_failed",
    ) {
      return yield* threadManagement.getThreadSnapshot(threadId).pipe(
        Effect.map((snapshot) => ({
          ...snapshot,
          projection: projectThreadProjectionForWire(snapshot.projection),
        })),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (isThreadNotFound(error)) {
              return yield* failEnvironmentNotFound("thread_not_found");
            }
            return yield* failEnvironmentInternal(failureReason, error);
          }),
        ),
      );
    });

    const loadThreadSnapshotWindow = Effect.fn("http.orchestration.loadThreadSnapshotWindow")(
      function* (
        threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
        anchorItemId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorItemId"],
        anchorThreadId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorThreadId"],
        deferWork: boolean | DeferredWorkMode = false,
        pruneOffWindowMessages = false,
        detachPrompt = false,
      ) {
        return yield* threadManagement
          .getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            deferWork,
            pruneOffWindowMessages,
            detachPrompt,
            userTurnLimit:
              anchorItemId === undefined
                ? THREAD_HISTORY_PAGE_POLICY.maxUserTurns
                : OLDER_THREAD_USER_TURN_LIMIT,
            ...(anchorItemId === undefined ? {} : { anchorItemId }),
            ...(anchorThreadId === undefined ? {} : { anchorThreadId }),
          })
          .pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              projection: projectThreadProjectionForWire(snapshot.projection),
            })),
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal("orchestration_thread_history_failed", error);
              }),
            ),
          );
      },
    );

    return handlers
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const upstreamCompat = !isTeamAwareClientRequest(
            request,
            Option.getOrNull(requestUrl(request)),
          );
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* answerShellSnapshot(session.sessionId, args.query, upstreamCompat).pipe(
            traceLocalHandlerWork,
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const upstreamCompat = !isTeamAwareClientRequest(
            request,
            Option.getOrNull(requestUrl(request)),
          );
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* assertTeamThreadReadable(session.sessionId, args.params.threadId);
          const snapshot = yield* loadThreadSnapshot(
            args.params.threadId,
            "orchestration_thread_snapshot_failed",
          );
          const projection = Option.isSome(teamServiceOption)
            ? yield* adaptThreadProjectionForUpstreamCompat(
                teamServiceOption.value,
                snapshot.projection,
                upstreamCompat,
                session.sessionId,
              )
            : snapshot.projection;
          const body = yield* encodeThreadSnapshotBody({
            snapshotSequence: snapshot.snapshotSequence,
            projection: upstreamCompat ? upstreamProviderIds(projection) : projection,
          }).pipe(
            // The same defect, and the same empty 500, as a failed response encoding.
            Effect.catch((cause) =>
              Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
            ),
            traceLocalHandlerWork,
          );
          return HttpServerResponse.stream(body, { contentType: "application/json" });
        }),
      )
      .handle(
        "threadTranscript",
        Effect.fn("environment.orchestration.threadTranscript")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const upstreamCompat = !isTeamAwareClientRequest(
            request,
            Option.getOrNull(requestUrl(request)),
          );
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* assertTeamThreadReadable(session.sessionId, args.params.threadId);
          let transcript = yield* threadManagement.getThreadTranscript(args.params.threadId).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
            traceLocalHandlerWork,
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadTranscriptTooLargeError(error)) {
                  return yield* failEnvironmentInvalidRequest("thread_transcript_too_large");
                }
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal(
                  "orchestration_thread_snapshot_failed",
                  error,
                );
              }),
            ),
          );
          if (
            Option.isSome(teamServiceOption) &&
            (yield* teamServiceOption.value.isThreadTextOnly(
              session.sessionId,
              args.params.threadId,
            ))
          ) {
            transcript = {
              ...transcript,
              items: transcript.items.flatMap((row) => {
                const item = sharedTurnItem(row.item);
                return item
                  ? [
                      {
                        position: row.position,
                        sourceThreadId: args.params.threadId,
                        sourceItemId: item.id,
                        visibility: "local" as const,
                        item,
                      },
                    ]
                  : [];
              }),
            };
          }
          if (Option.isSome(teamServiceOption) && upstreamCompat) {
            const title = yield* teamServiceOption.value.formatUpstreamCompatThreadTitle(
              args.params.threadId,
              transcript.title,
            );
            transcript = { ...transcript, title };
          }
          return upstreamCompat ? upstreamProviderIds(transcript) : transcript;
        }),
      )
      .handle(
        "threadBoundedSnapshot",
        Effect.fn("environment.orchestration.threadBoundedSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const upstreamCompat = !isTeamAwareClientRequest(
            request,
            Option.getOrNull(requestUrl(request)),
          );
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* assertTeamThreadReadable(session.sessionId, args.params.threadId);
          const deferWork = args.query.deferWork === "1";
          const compactTurnItems = args.query.compactTurnItems === "1";
          const dedupeBodies = args.query.dedupeBodies === "1";
          const compactIds = args.query.compactIds === "1";
          const compactItemBodies = args.query.compactItemBodies === "1";
          const pruneOffWindowMessages = args.query.pruneOffWindowMessages === "1";
          const rawSnapshot = yield* loadThreadSnapshotWindow(
            args.params.threadId,
            undefined,
            undefined,
            deferWork ? (args.query.deferTurns === "1" ? "turn" : true) : false,
            pruneOffWindowMessages,
            args.query.historyGap === "1",
          ).pipe(traceLocalHandlerWork);
          const projection = Option.isSome(teamServiceOption)
            ? yield* adaptThreadProjectionForUpstreamCompat(
                teamServiceOption.value,
                rawSnapshot.projection,
                upstreamCompat,
                session.sessionId,
              )
            : rawSnapshot.projection;
          const bounded = buildBoundedThreadProjection({
            projection: upstreamCompat ? upstreamProviderIds(projection) : projection,
            snapshotSequence: rawSnapshot.snapshotSequence,
            pruneOffWindowMessages,
            detachedPrompt: rawSnapshot.detachedPrompt,
          });
          const payload = {
            snapshotSequence: rawSnapshot.snapshotSequence,
            ...boundedSnapshotResponseFields({
              bounded,
              compactTurnItems,
              dedupeBodies,
              compactIds,
              compactItemBodies,
            }),
          };
          const json = yield* encodeBoundedThreadSnapshotJson(payload).pipe(
            Effect.catch((cause) =>
              Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
            ),
          );
          const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(json));
          const etag = `W/"tbs-${hash.slice(0, 32)}"`;
          if (matchesIfNoneMatch(args.request.headers["if-none-match"], etag)) {
            return HttpServerResponse.empty({
              status: 304,
              headers: {
                etag,
                "cache-control": "private, no-cache",
                vary: "Accept-Encoding",
              },
            });
          }
          // Left out of the ETag, so a restarted server still answers 304 for an unchanged thread.
          const body = `{"eventLogId":"${applicationEvents.eventLogId}",${json.slice(1)}`;
          return HttpServerResponse.text(body, {
            contentType: "application/json",
            headers: {
              etag,
              "cache-control": "private, no-cache",
            },
          });
        }),
      )
      .handle(
        "threadHistoryPage",
        Effect.fn("environment.orchestration.threadHistoryPage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* assertTeamThreadReadable(session.sessionId, args.params.threadId);
          const decoded = Result.try(() => decodeThreadHistoryCursor(args.query.cursor));
          if (Result.isFailure(decoded)) {
            const cause = decoded.failure;
            if (isInvalidThreadHistoryCursorError(cause))
              return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
            return yield* failEnvironmentInternal("orchestration_thread_history_failed", cause);
          }
          const upstreamCompat = !isTeamAwareClientRequest(
            args.request,
            Option.getOrNull(requestUrl(args.request)),
          );
          const conversationOnly = args.query.view === "conversation";
          const deferTurns =
            !conversationOnly && args.query.deferWork === "1" && args.query.deferTurns === "1";
          return yield* threadManagement
            .getThreadHistoryPage(
              args.params.threadId,
              args.query.cursor,
              args.query.throughEntryId,
              conversationOnly,
              args.query.view === "work"
                ? "work"
                : args.query.detach === "1"
                  ? deferTurns
                    ? "detached-turns"
                    : "detached"
                  : deferTurns
                    ? "deferred-turns"
                    : args.query.deferWork === "1"
                      ? "deferred"
                      : undefined,
              args.query.throughStart === "1",
            )
            .pipe(
              Effect.flatMap((page) =>
                Effect.gen(function* () {
                  if (
                    Option.isSome(teamServiceOption) &&
                    (yield* teamServiceOption.value.isThreadTextOnly(
                      session.sessionId,
                      args.params.threadId,
                    ))
                  ) {
                    const sanitizedMessages =
                      page.messages === undefined
                        ? undefined
                        : page.messages.flatMap((message) => {
                            const safe = sharedMessage(message);
                            return safe ? [safe] : [];
                          });
                    page = {
                      ...page,
                      subagents: [],
                      items: page.items.flatMap((row) => {
                        const item = sharedTurnItem(row.item);
                        return item
                          ? [
                              {
                                position: row.position,
                                sourceThreadId: args.params.threadId,
                                sourceItemId: item.id,
                                visibility: "local" as const,
                                item,
                              },
                            ]
                          : [];
                      }),
                      ...(sanitizedMessages === undefined ? {} : { messages: sanitizedMessages }),
                    };
                  }
                  if (upstreamCompat) page = upstreamProviderIds(page);
                  const compacted =
                    args.query.compactItemBodies === "1" ? compactHistoryPageForWire(page) : page;
                  const deduped =
                    args.query.dedupeBodies === "1"
                      ? dedupeHistoryPageBodies(compacted)
                      : compacted;
                  return args.query.compactIds === "1"
                    ? { ...deduped, idTable: true as const }
                    : deduped;
                }),
              ),
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (cause) {
                  if (isThreadNotFound(cause))
                    return yield* failEnvironmentNotFound("thread_not_found");
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_history_failed",
                    cause,
                  );
                }),
              ),
            );
        }),
      );
  }),
);
