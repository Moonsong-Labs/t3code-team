import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  threadIssueKeysEqual,
  type IssueDetail,
  type IssueRef,
} from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { endedNote } from "../../../sourceControl/mergedListPage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { githubAuthorModel, githubBody } from "../../../team/githubAttribution.ts";
import * as TeamMcpAccess from "../../../team/mcpAccess.ts";
import {
  IssueLinkFailedError,
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssuesToolkit,
  IssueTargetIncompleteError,
  type IssueTargetInput,
  IssueThreadNotFoundError,
  IssueThreadRequiredError,
  type ListThreadIssuesResult,
} from "./tools.ts";

const GITHUB_TRACKER = IssueTrackerKind.make("github");

/** A resolved reference, with the host the link stores and whether it may be written. */
interface ResolvedTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
  /** True when the caller addressed an explicit GitHub `owner/repo` directly. */
  readonly directRepository?: boolean;
  /** Present when resolving the URL already read the issue. */
  readonly issue?: IssueDetail;
}

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
function listThreadIssues(
  thread: Pick<OrchestrationV2ThreadShell, "issues">,
): ListThreadIssuesResult {
  return {
    issues: (thread.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  const resolveExplicitRepository = Effect.fn("IssuesToolkit.resolveExplicitRepository")(
    function* (input: {
      readonly repository: string;
      readonly host?: string | undefined;
      readonly projectId?: ProjectId | undefined;
      readonly operation: string;
    }) {
      yield* McpInvocationContext.requireMcpCapability("issues");
      const repository = IssueService.normalizeExplicitGitHubRepository(input.repository);
      if (repository === null) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Invalid repository "${input.repository}". Expected "owner/repo".`,
        });
      }
      const requestedHost =
        input.host === undefined ? undefined : IssueService.normalizeExplicitGitHubHost(input.host);
      if (input.host !== undefined && requestedHost === null) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Invalid GitHub host "${input.host}". Expected a bare hostname or hostname:port.`,
        });
      }
      const projectId = input.projectId ?? (yield* callerThread())?.projectId;
      if (projectId === undefined) return yield* new IssueProjectRequiredError();
      yield* TeamMcpAccess.assertCanAccessProject(projectId).pipe(
        Effect.tapError((cause) => Effect.logDebug("Team project access denied", { cause })),
        Effect.mapError(() => new IssueProjectNotFoundError({ projectId })),
      );
      const projectOpt = yield* projects
        .getShell(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(projectOpt)) {
        return yield* new IssueProjectNotFoundError({ projectId });
      }
      const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      if (
        requestedHost !== undefined &&
        requestedHost !== null &&
        pinned !== null &&
        !GitHubRequestPolicy.matchesPinnedGitHubHost(requestedHost, pinned)
      ) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Active GitHub credential is scoped to "${pinned.host}" and cannot target host "${requestedHost}".`,
        });
      }
      const host = requestedHost ?? pinned?.host ?? "github.com";
      return {
        projectId,
        projectTitle: projectOpt.value.title,
        tracker: GITHUB_TRACKER,
        host,
        scope: repository,
      };
    },
  );

  /** The caller's own thread, read when a tool defaults to it. */
  const callerThread = Effect.fn("IssuesToolkit.callerThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    return scope.thread === undefined
      ? undefined
      : yield* engine.getThreadShell(scope.thread.threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((shell) => shell ?? undefined),
        );
  });

  const issueBody = Effect.fn("IssuesToolkit.issueBody")(function* (tracker: string, body: string) {
    if (tracker !== GITHUB_TRACKER || !body.trim()) return body;
    const thread = yield* callerThread();
    return thread ? githubBody(body, yield* githubAuthorModel(engine, thread)) : body;
  });

  const requireThread = Effect.fn("IssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new IssueThreadRequiredError();
    yield* TeamMcpAccess.assertCanReadThread(threadId).pipe(
      Effect.tapError((cause) => Effect.logDebug("Team thread access denied", { cause })),
      Effect.mapError(() => new IssueThreadNotFoundError({ threadId })),
    );
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new IssueLinkFailedError({ cause })),
    );
    if (Option.isNone(thread) || thread.value.deletedAt !== null) {
      return yield* new IssueThreadNotFoundError({ threadId });
    }
    return thread.value;
  });

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const requireProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* (
    requested: ProjectId | undefined,
    select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
  ) {
    // A named project skips the caller's thread, so the capability is checked here too.
    yield* McpInvocationContext.requireMcpCapability("issues");
    const projectId = requested ?? (yield* callerThread())?.projectId;
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    yield* TeamMcpAccess.assertCanAccessProject(projectId).pipe(
      Effect.tapError((cause) => Effect.logDebug("Team project access denied", { cause })),
      Effect.mapError(() => new IssueProjectNotFoundError({ projectId })),
    );
    const project = yield* projects
      .getShell(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) {
      return yield* new IssueProjectNotFoundError({ projectId });
    }
    return yield* issues.projectScope(projectId, select).pipe(
      Effect.catchTags({
        IssueUnavailableError: () =>
          Effect.fail(
            new IssueOperationError({
              operation: "scope",
              detail: `Project ${projectId} has no configured issue tracker or git forge remote. Pass 'repository' ("owner/repo") to target a GitHub repository directly, or bind an issue tracker in project settings.`,
            }),
          ),
      }),
    );
  });

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * binding, or the caller's thread's project.
   */
  const resolveTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* (
    input: IssueTargetInput,
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    if (input.url !== undefined) {
      if (input.projectId !== undefined) {
        const requestedProjectId = input.projectId;
        yield* TeamMcpAccess.assertCanAccessProject(requestedProjectId).pipe(
          Effect.tapError((cause) => Effect.logDebug("Team project access denied", { cause })),
          Effect.mapError(() => new IssueProjectNotFoundError({ projectId: requestedProjectId })),
        );
      }
      const preferred = input.projectId ?? (yield* callerThread())?.projectId;
      const resolved = yield* issues.resolveUrl(input.url, preferred);
      yield* TeamMcpAccess.assertCanAccessProject(resolved.projectId).pipe(
        Effect.tapError((cause) => Effect.logDebug("Team project access denied", { cause })),
        Effect.mapError(() => new IssueProjectNotFoundError({ projectId: resolved.projectId })),
      );
      return { ...resolved, url: input.url } satisfies ResolvedTarget;
    }
    if (input.key === undefined) return yield* new IssueTargetIncompleteError();
    // Every tracker's keys are numbers, shown as #7, or case-insensitive like ENG-7; links store them
    // canonical.
    const key = input.key
      .trim()
      .replace(/^#(?=\d+$)/, "")
      .toUpperCase();
    if (input.repository !== undefined) {
      const explicit = yield* resolveExplicitRepository({
        repository: input.repository,
        host: input.host,
        projectId: input.projectId,
        operation: "resolveTarget",
      });
      return {
        projectId: explicit.projectId,
        tracker: explicit.tracker,
        host: explicit.host,
        scope: explicit.scope,
        key,
        url: null,
        writable: true,
        directRepository: true,
      } satisfies ResolvedTarget;
    }
    const scope = yield* requireProjectScope(input.projectId, { key });
    return {
      ...scope,
      key,
      url: null,
      writable: true,
    } satisfies ResolvedTarget;
  });

  /** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
  const identityOf = (target: ResolvedTarget) => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
    ...(target.url === null ? {} : { url: target.url }),
  });

  const refOf = (target: ResolvedTarget): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  const readIssue = (target: ResolvedTarget) =>
    target.issue !== undefined
      ? Effect.succeed(target.issue)
      : target.directRepository === true
        ? issues.detailRepository({
            host: target.host,
            repository: target.scope,
            key: target.key,
            projectId: target.projectId,
          })
        : issues.detail({ ...refOf(target), brief: true });

  /** A link needs the issue's URL, which a key-only reference does not carry; one read fills it. */
  const linkFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new IssueLinkFailedError({ cause }));

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) =>
    McpToolAccess.writesThreads(
      (params: P) => [params.threadId],
      (params) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const targetThreadId = params.threadId ?? scope.thread?.threadId;
          if (targetThreadId !== undefined) {
            yield* TeamMcpAccess.assertCanPostInThread(targetThreadId);
          }
          return yield* handle(params);
        }),
    );

  return {
    list_issues: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        let result: Effect.Success<ReturnType<typeof issues.list>>;
        if (input.repository !== undefined) {
          const explicit = yield* resolveExplicitRepository({
            repository: input.repository,
            host: input.host,
            projectId: input.projectId,
            operation: "list",
          });
          const cursorKey = `${explicit.host} ${explicit.scope.toLowerCase()}`;
          const cursor = input.cursors?.[cursorKey] ?? Object.values(input.cursors ?? {})[0];
          result = yield* issues.listRepository({
            host: explicit.host,
            repository: explicit.scope,
            state: input.state ?? "open",
            projectId: explicit.projectId,
            ...(explicit.projectTitle === undefined ? {} : { projectTitle: explicit.projectTitle }),
            ...(input.query === undefined ? {} : { query: input.query }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(cursor === undefined ? {} : { cursor }),
          });
        } else {
          const { projectId } = yield* requireProjectScope(input.projectId);
          result = yield* issues.list({
            cutToLimit: true,
            projectId,
            state: input.state ?? "open",
            ...(input.query === undefined ? {} : { query: input.query }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
          });
        }
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: [
            ...result.errors.map((error) => ({
              projectId: error.projectId,
              message: error.message,
            })),
            ...(result.ended ?? []).map(({ projectId, host, scope }) => ({
              projectId,
              message: endedNote({
                name: scope,
                rows: "issues",
                cursorField: Object.keys(result.nextCursors).length === 0 ? null : "nextCursors",
                searches:
                  result.trackers.find((tracker) => tracker.host === host)?.capabilities?.search ===
                  true,
                query: input.query,
                state: input.state,
                limit: input.limit,
              }),
            })),
          ],
        };
      }),
    ),
    read_issue: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const detail = yield* readIssue(target);
        return {
          ...identityOf(target),
          url: target.url ?? detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
          state: detail.state,
          writable: detail.writable,
          capabilities: detail.capabilities,
          states: detail.states,
          author: detail.author?.login ?? null,
          assignees: detail.assignees.map((actor) => actor.login),
          labels: detail.labels.map((label) => label.name),
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt,
          body: detail.body,
          comments: detail.comments.map((comment) => ({
            id: comment.id,
            author: comment.author?.login ?? null,
            body: comment.body,
            createdAt: comment.createdAt,
            ...(comment.internal === true ? { internal: true } : {}),
          })),
          commentsTruncated: detail.commentsCursor !== null || detail.commentsUnavailable === true,
          linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
            url: pullRequest.url,
            title: pullRequest.title,
            state: pullRequest.state,
            closesIssue: pullRequest.closesIssue,
          })),
        };
      }),
    ),
    create_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        if (input.repository !== undefined) {
          const explicit = yield* resolveExplicitRepository({
            repository: input.repository,
            host: input.host,
            projectId: input.projectId,
            operation: "create",
          });
          const created = yield* issues.createRepository({
            host: explicit.host,
            repository: explicit.scope,
            projectId: explicit.projectId,
            title: input.title,
            body: yield* issueBody(explicit.tracker, input.body ?? ""),
            labels: input.labels ?? [],
            assignees: input.assignees ?? [],
          });
          return {
            projectId: explicit.projectId,
            tracker: explicit.tracker,
            host: explicit.host,
            scope: explicit.scope,
            key: created.key,
            url: created.url,
            displayKey: created.displayKey,
          };
        }
        const scope = yield* requireProjectScope(input.projectId, { scope: input.scope });
        const created = yield* issues.create({
          ...scope,
          title: input.title,
          body: yield* issueBody(scope.tracker, input.body ?? ""),
          labels: input.labels ?? [],
          assignees: input.assignees ?? [],
        });
        return {
          ...scope,
          key: created.key,
          url: created.url,
          displayKey: created.displayKey,
        };
      }),
    ),
    comment_on_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        if (target.directRepository === true) {
          yield* issues.commentRepository({
            host: target.host,
            repository: target.scope,
            projectId: target.projectId,
            key: target.key,
            body: yield* issueBody(target.tracker, input.body),
            audience: input.audience,
          });
        } else {
          yield* issues.comment({
            ...refOf(target),
            body: yield* issueBody(target.tracker, input.body),
            audience: input.audience,
          });
        }
        return identityOf(target);
      }),
    ),
    set_issue_state: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        if (target.directRepository === true) {
          yield* issues.setStateRepository({
            host: target.host,
            repository: target.scope,
            projectId: target.projectId,
            key: target.key,
            state: input.state,
          });
        } else {
          yield* issues.setState({
            ...refOf(target),
            state: input.state,
          });
        }
        return identityOf(target);
      }),
    ),
    link_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const projectId = input.projectId ?? thread.projectId;
        const target: ResolvedTarget = yield* resolveTarget({ ...input, projectId });
        // A project that only lent its tracker to read the issue does not own the link: the
        // asked-for project's issues would never show it.
        if (!target.writable && target.projectId !== projectId) {
          return yield* new IssueOperationError({
            operation: "link",
            detail: `Project ${projectId} has no ${target.host} issue tracker for ${target.scope}.`,
          });
        }
        // The linked row already has its name, and linking again changes nothing.
        const linked = thread.issues?.find((link) => threadIssueKeysEqual(link, target));
        if (linked !== undefined) {
          return { ...identityOf(target), url: target.url ?? linked.url, alreadyLinked: true };
        }
        // Reading the issue proves it exists and names it for the thread's row.
        const issue =
          target.issue ??
          (target.directRepository === true
            ? yield* issues.linkMetadataRepository({
                host: target.host,
                repository: target.scope,
                key: target.key,
              })
            : yield* issues.linkMetadata(refOf(target)));
        const url = target.url ?? issue.url;
        const { alreadyLinked } = yield* threadIssues
          .link({
            threadId: thread.id,
            ref: refOf(target),
            url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "agent",
          })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url, alreadyLinked };
      }),
    ),
    unlink_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const target = yield* resolveTarget({
          ...input,
          projectId: input.projectId ?? thread.projectId,
        });
        const existing = (thread.issues ?? []).find((link) => threadIssueKeysEqual(link, target));
        if (existing === undefined) return { ...identityOf(target), wasLinked: false };
        const { wasLinked } = yield* threadIssues
          .unlink({ threadId: thread.id, key: target })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url: existing.url, wasLinked };
      }),
    ),
    list_thread_issues: McpToolAccess.reads((input) =>
      requireThread(input.threadId).pipe(Effect.map(listThreadIssues)),
    ),
  } satisfies McpToolAccess.Handlers<typeof IssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssuesToolkit, make);
