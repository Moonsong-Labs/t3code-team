// A project bound to a standalone tracker (Linear) in settings lists it beside its git host's.
// References outside the project's own repositories (upstream and fork) may be read on the host,
// but every write must pass through requireWritable.
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  IssueUnavailableError,
  issueTrackerBindingScopes,
  type IssueTrackerAccountId,
  type IssueCandidates,
  type IssueCandidatesInput,
  type IssueCommentInput,
  type IssueCommentsPage,
  type IssueCommentsPageInput,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueDetail,
  type IssueDetailInput,
  type IssueError,
  type IssueListEntry,
  type IssueListInput,
  type IssueListProjectError,
  type IssueListResult,
  type IssueReactionInput,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type IssueSummariesInput,
  type IssueSummary,
  type IssueTemplateList,
  type IssueTrackerSummary,
  type IssueTrackerProjectBinding,
  type IssueUpdateInput,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  IssueTrackerError,
  isStandaloneIssueTracker,
  type IssueInvolvementFilter,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssueLink,
} from "@t3tools/source-control-core/server/IssueTracker";
import { asIssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import { parseUrl } from "@t3tools/shared/url";

import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import {
  type ListSlice,
  mergeListSlices,
  parseResumePoint,
} from "../sourceControl/mergedListPage.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB_TRACKER = IssueTrackerKind.make("github");
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const RFC_HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEFAULT_LIST_LIMIT = 50;

/** Strictly validates a bare `hostname` or `hostname:port` (no scheme, path, query, fragment, userinfo, or whitespace). */
export function normalizeExplicitGitHubHost(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    /[/?#@\\]/.test(trimmed) ||
    trimmed.includes("://")
  ) {
    return null;
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.hostname.length === 0 ||
      parsed.hostname.endsWith(".")
    ) {
      return null;
    }
    const labels = parsed.hostname.split(".");
    if (labels.some((label) => !RFC_HOSTNAME_LABEL.test(label))) {
      return null;
    }
    const canonicalHost = parsed.host.toLowerCase();
    const defaultPortStripped = trimmed.replace(/:443$/, "");
    return canonicalHost === trimmed || canonicalHost === defaultPortStripped
      ? canonicalHost
      : null;
  } catch {
    return null;
  }
}

export function normalizeExplicitGitHubRepository(rawRepository: string): string | null {
  const trimmed = rawRepository.trim();
  if (
    !GITHUB_REPOSITORY_PATTERN.test(trimmed) ||
    trimmed.endsWith("/.") ||
    trimmed.endsWith("/..")
  ) {
    return null;
  }
  return trimmed;
}
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;

/** Equal by `key` alone, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly key: string;
  readonly lookup: Effect.Effect<TrackerIssueDetail, IssueError>;
  constructor(key: string, lookup: Effect.Effect<TrackerIssueDetail, IssueError>) {
    this.key = key;
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof DetailRead && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

function detailCacheKey(
  project: ProjectTrackerBinding,
  key: string,
  credentialScope = "",
  brief = false,
): string {
  const base = [project.tracker, project.host, project.accountId ?? "", project.scope, key]
    .map((part) => part.toLowerCase())
    .concat(brief ? "brief" : [])
    .join(" ");
  return credentialScope === "" ? base : `${base}\0${credentialScope}`;
}

const interactive =
  <I, A>(call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const traced =
  <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.withSpan(`IssueService.${operation}`));

/** A tracker may fail with no detail; the wire errors carry a non-empty one. */
export function trackerDetail(error: IssueTrackerError): string {
  return error.detail.trim() || "The issue tracker request failed.";
}

/** One project's resolved tracker: which driver, where it is served from, and its container. */
interface ProjectTrackerBinding {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  readonly scope: string;
  /** The standalone tracker account the scope is read with; null for git hosts and first accounts. */
  readonly accountId: IssueTrackerAccountId | null;
}

/** A project the registry has a tracker for, ready to serve reads and writes. */
interface SupportedProject extends ProjectTrackerBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: IssueTrackerApi;
}

/**
 * The git-host path of resolution: the tracker is the host's own, named like the remote's
 * provider kind. A fork reads its upstream and its own repository.
 */
function resolveGitHostBindings(
  project: OrchestrationProjectShell,
): ReadonlyArray<ProjectTrackerBinding> {
  return sourceControlDefinitions.issueBindings(project.repositoryIdentity).map((binding) => ({
    ...binding,
    tracker: IssueTrackerKind.make(binding.tracker),
    accountId: null,
  }));
}

function findStandaloneIssueUrl(trackers: ReadonlyArray<StandaloneIssueTrackerApi>, value: string) {
  const url = parseUrl(value);
  if (url === null) return null;
  for (const api of trackers) {
    const link = api.parseIssueUrl(url);
    if (link !== null) return { api, tracker: api.kind, link };
  }
  return null;
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. Clients group by the leading host. */
function listCursorKey(project: ProjectTrackerBinding): string {
  const scope = project.scope.toLowerCase();
  return project.accountId === null
    ? `${project.host} ${scope}`
    : `${project.host} ${project.accountId}/${scope}`;
}

function viewerKey(project: ProjectTrackerBinding): string {
  return project.accountId === null ? project.host : `${project.host} ${project.accountId}`;
}

function isTrackerUnusable(error: IssueTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

function toIssueError(operation: string): (error: IssueTrackerError) => IssueError {
  return (error) =>
    isTrackerUnusable(error)
      ? new IssueUnavailableError({
          reason: error.reason === "missing-tool" ? "tool-missing" : "unauthenticated",
          tracker: error.tracker,
          cause: error,
        })
      : new IssueOperationError({
          operation,
          detail: trackerDetail(error),
          ...(error.reason === "not-found" || error.reason === "rate-limited"
            ? { reason: error.reason }
            : {}),
          ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          cause: error,
        });
}

/** A key naming its team or project, like ENG-7; git hosts number their issues. */
const PREFIXED_KEY = /^[a-z][a-z0-9_]*-\d+$/i;

const isNotFound = (error: IssueError) =>
  error._tag === "IssueOperationError" && error.reason === "not-found";

const readOnly = (operation: string) =>
  new IssueOperationError({
    operation,
    reason: "read-only",
    detail:
      "This issue belongs to a repository outside the selected project and cannot be changed from here.",
  });

const unsupported = (operation: string, what: string) =>
  new IssueOperationError({ operation, detail: `This tracker does not support ${what}.` });

export class IssueService extends Context.Service<
  IssueService,
  {
    readonly list: (
      input: IssueListInput & {
        /** Holds the merged list to `limit`, which otherwise bounds each scope. */
        readonly cutToLimit?: boolean;
      },
    ) => Effect.Effect<
      IssueListResult & {
        /** Scopes with more rows that `nextCursors` cannot reach. */
        readonly ended?: ReadonlyArray<{
          readonly projectId: ProjectId;
          readonly host: string;
          readonly scope: string;
        }>;
      },
      IssueError
    >;
    readonly summaries: (
      input: IssueSummariesInput,
    ) => Effect.Effect<ReadonlyArray<IssueSummary>, IssueError>;
    /** A `brief` detail may lack reactions, events and permissions, for a faster answer. */
    readonly detail: (
      input: IssueDetailInput & { readonly brief?: boolean },
    ) => Effect.Effect<IssueDetail, IssueError>;
    readonly listRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly state: IssueListInput["state"];
      readonly projectId: ProjectId;
      readonly projectTitle?: string;
      readonly query?: string;
      readonly limit?: number;
      readonly cursor?: string;
    }) => Effect.Effect<IssueListResult, IssueError>;
    readonly detailRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly key: string;
      readonly projectId: ProjectId;
      readonly projectTitle?: string;
      readonly refresh?: boolean;
    }) => Effect.Effect<IssueDetail, IssueError>;
    readonly linkMetadata: (input: IssueRef) => Effect.Effect<TrackerIssueLink, IssueError>;
    readonly linkMetadataRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly key: string;
    }) => Effect.Effect<TrackerIssueLink, IssueError>;
    readonly comments: (
      input: IssueCommentsPageInput,
    ) => Effect.Effect<IssueCommentsPage, IssueError>;
    readonly templates: (input: IssueScopeRef) => Effect.Effect<IssueTemplateList, IssueError>;
    readonly candidates: (
      input: IssueCandidatesInput,
    ) => Effect.Effect<IssueCandidates, IssueError>;
    readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueError>;
    readonly createRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly body: string;
      readonly labels: ReadonlyArray<string>;
      readonly assignees: ReadonlyArray<string>;
    }) => Effect.Effect<IssueCreateResult, IssueError>;
    readonly comment: (input: IssueCommentInput) => Effect.Effect<void, IssueError>;
    readonly commentRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly projectId: ProjectId;
      readonly key: string;
      readonly body: string;
      readonly audience?: IssueCommentInput["audience"];
    }) => Effect.Effect<void, IssueError>;
    readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueError>;
    readonly setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>;
    readonly setStateRepository: (input: {
      readonly host: string;
      readonly repository: string;
      readonly projectId: ProjectId;
      readonly key: string;
      readonly state: string;
    }) => Effect.Effect<void, IssueError>;
    readonly react: (input: IssueReactionInput) => Effect.Effect<void, IssueError>;
    /**
     * The tracker and container a project's own issues live in: the bound `scope` when named, else
     * the one `key`'s prefix names, else the project's default.
     */
    readonly projectScope: (
      projectId: ProjectId,
      select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
    ) => Effect.Effect<IssueScopeRef & { readonly host: string }, IssueError>;
    /**
     * Resolve through a matching project, preferring `preferredProjectId`; other scopes are read-only.
     * A standalone link with no project bound to its tracker resolves through `preferredProjectId`,
     * and must match the workspace in the issue's canonical URL from the connected tracker; that
     * read comes back as `issue`, so callers need not read it again.
     */
    readonly resolveUrl: (
      url: string,
      preferredProjectId?: ProjectId,
    ) => Effect.Effect<
      IssueRef & {
        readonly host: string;
        readonly writable: boolean;
        readonly issue?: IssueDetail;
      },
      IssueError
    >;
  }
>()("t3/issue/IssueService") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
  });
  /** After a write, the next read must see it. */
  const invalidateDetail = (project: ProjectTrackerBinding, key: string) =>
    SourceControlRateLimit.CredentialScope.pipe(
      Effect.flatMap((scope) =>
        Effect.forEach(
          [false, true],
          (brief) =>
            Cache.invalidate(
              details,
              new DetailRead(detailCacheKey(project, key, scope, brief), Effect.never),
            ),
          { discard: true },
        ),
      ),
    );

  const resolveStandaloneBindings = Effect.fn("IssueService.resolveStandaloneBindings")(function* (
    binding: IssueTrackerProjectBinding | undefined,
  ) {
    if (binding === undefined) return [];
    const api = yield* registry.get(binding.tracker);
    if (api === null || !isStandaloneIssueTracker(api)) return [];
    const host = api.standalone.host;
    const accountId = binding.accountId ?? null;
    return issueTrackerBindingScopes(binding).map((scope) => ({
      tracker: binding.tracker,
      host,
      scope,
      accountId,
    }));
  });

  /**
   * Where a project's issues live: its bound standalone tracker, its git host's, or both. The
   * tracker bound in Settings leads, as the one the user chose for the project.
   */
  const resolveProjectTracker = (
    project: OrchestrationProjectShell,
    binding: IssueTrackerProjectBinding | undefined,
  ) =>
    (project.repositoryIdentity != null
      ? Effect.succeed(project.repositoryIdentity)
      : repositoryIdentities.resolve(project.workspaceRoot).pipe(Effect.orElseSucceed(() => null))
    ).pipe(
      Effect.zipWith(resolveStandaloneBindings(binding), (repositoryIdentity, standalone) => [
        ...standalone,
        ...resolveGitHostBindings({ ...project, repositoryIdentity }),
      ]),
    );

  const listProjects = (filter: {
    readonly projectId?: IssueListInput["projectId"];
    readonly excludeProjectIds?: IssueListInput["excludeProjectIds"];
    readonly host?: string | undefined;
    /** The link's `host:port`, for a host whose binding keeps its port. */
    readonly authority?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (allShells) {
          const shells = allShells.filter(
            (project) => !filter.excludeProjectIds?.includes(project.id),
          );
          if (shells.length === 0) return [];
          // One read per listing, not per project, and never cached so Settings changes apply.
          const bound = yield* bindings.list(filter.projectId).pipe(
            // A failed read is not an unbound project: that would list the git host's issues alone.
            Effect.mapError(
              (cause) =>
                new IssueOperationError({
                  operation: "listProjects",
                  detail: "The project's issue tracker binding could not be read.",
                  cause,
                }),
            ),
          );
          return yield* Effect.forEach(
            shells,
            (project) =>
              resolveProjectTracker(project, bound.get(project.id)).pipe(
                Effect.map((candidates) =>
                  candidates.map((candidate) => ({ project, ...candidate })),
                ),
              ),
            { concurrency: SCOPE_CONCURRENCY },
          );
        }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (bound) {
          const host = filter.host?.trim().toLowerCase();
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          for (const candidate of bound.flat()) {
            if (
              host !== undefined &&
              candidate.host !== host &&
              candidate.host !== filter.authority
            )
              continue;
            const api = yield* registry.get(candidate.tracker);
            if (api === null) {
              const counted = unimplemented.get(candidate.host);
              if (counted === undefined)
                unimplemented.set(candidate.host, {
                  tracker: candidate.tracker,
                  projectIds: new Set([candidate.project.id]),
                });
              else counted.projectIds.add(candidate.project.id);
              continue;
            }
            supported.push({ ...candidate, api: asIssueTrackerAccount(api, candidate.accountId) });
          }
          return { supported, unimplemented };
        }),
      ),
    );

  /**
   * A project with no binding for a standalone tracker, the No project included, serves its
   * references with the environment's credential. The tracker decides what the account may change.
   */
  const requireStandaloneProject = (
    ref: IssueScopeRef,
    api: StandaloneIssueTrackerApi,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> => {
    const host = ref.host?.trim().toLowerCase();
    if (host !== undefined && host !== api.standalone.host) {
      return Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }));
    }
    return projects.getShell(ref.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" })),
          onSome: (project) =>
            Effect.succeed({
              project,
              api,
              // No binding names an account, so the tracker's first one serves.
              accountId: null,
              tracker: ref.tracker,
              host: api.standalone.host,
              scope: ref.scope.trim(),
              writable: true,
            }),
        }),
      ),
    );
  };

  const requireDirectGitHubApi = () =>
    registry.get(GITHUB_TRACKER).pipe(
      Effect.filterOrFail(
        (api): api is IssueTrackerApi => api !== null,
        () =>
          new IssueUnavailableError({
            reason: "tracker-unsupported",
            tracker: GITHUB_TRACKER,
          }),
      ),
    );

  const requirePinnedGitHubProject = Effect.fn("IssueService.requirePinnedGitHubProject")(
    function* (ref: IssueScopeRef, api: IssueTrackerApi) {
      const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      const requestedHost =
        ref.host === undefined ? undefined : normalizeExplicitGitHubHost(ref.host);
      if (ref.host !== undefined && requestedHost === null) {
        return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
      }
      const projectOpt = yield* projects.getShell(ref.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new IssueOperationError({
              operation: "listProjects",
              detail: "The project list could not be read.",
              cause,
            }),
        ),
      );
      if (Option.isNone(projectOpt)) {
        return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
      }
      if (pinned !== null) {
        if (
          requestedHost !== undefined &&
          requestedHost !== null &&
          !GitHubRequestPolicy.matchesPinnedGitHubHost(requestedHost, pinned)
        ) {
          return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
        }
        return {
          project: projectOpt.value,
          api,
          accountId: null,
          tracker: GITHUB_TRACKER,
          host: pinned.host,
          scope: ref.scope.trim(),
          writable: true,
        } satisfies SupportedProject & { readonly writable: boolean };
      }
      // Personal/client read fallback for a project with no git remote: allow read-only github.com reads.
      if (requestedHost === undefined || requestedHost === "github.com") {
        return {
          project: projectOpt.value,
          api,
          accountId: null,
          tracker: GITHUB_TRACKER,
          host: "github.com",
          scope: ref.scope.trim(),
          writable: false,
        } satisfies SupportedProject & { readonly writable: boolean };
      }
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    },
  );

  /**
   * The project whose checkout and credentials serve a reference, and whether the reference is
   * one of the project's own scopes. A reference naming another scope on the same tracker and
   * host is served by the project but marked read-only. A project with two trackers serves the
   * one the reference names, and one with no binding for a standalone tracker still serves it.
   */
  const requireProject = (
    ref: IssueScopeRef,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> =>
    listProjects({ projectId: ref.projectId }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* ({ supported }) {
          const host = ref.host?.trim().toLowerCase();
          const onTracker = supported.filter((candidate) => candidate.tracker === ref.tracker);
          const api = yield* registry.get(ref.tracker);
          if (onTracker.length === 0 && api !== null && isStandaloneIssueTracker(api)) {
            return yield* requireStandaloneProject(ref, api);
          }
          if (onTracker.length === 0 && api !== null && ref.tracker === GITHUB_TRACKER) {
            return yield* requirePinnedGitHubProject(ref, api);
          }
          const onHost = onTracker.filter(
            (candidate) => host === undefined || candidate.host === host,
          );
          const scope = ref.scope.trim();
          const own = onHost.find(
            (candidate) => candidate.scope.toLowerCase() === scope.toLowerCase(),
          );
          if (own !== undefined) {
            return { ...own, scope, writable: true };
          }
          if (api !== null && ref.tracker === GITHUB_TRACKER) {
            const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
            if (pinned !== null) {
              return yield* requirePinnedGitHubProject(ref, api);
            }
          }
          const served = onHost[0];
          if (served === undefined) {
            return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
          }
          return { ...served, scope, writable: false };
        }),
      ),
    );

  const requireWritable = (ref: IssueScopeRef, operation: string) =>
    requireProject(ref).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    if (Object.values(input.cursors ?? {}).some((cursor) => parseResumePoint(cursor) === null)) {
      return yield* new IssueOperationError({
        operation: "list",
        detail: "The list could not be carried on from where it left off.",
      });
    }
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const { supported, unimplemented } = yield* listProjects({
      projectId: input.projectId,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    // Worktrees of one repository are separate projects, and every repository of an Azure
    // DevOps project shares its work items; read each scope once.
    const scopes = new Map<string, SupportedProject>();
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = listCursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const continuing = input.cursors;
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const slices: ListSlice<IssueListEntry>[] = [];
    const errors: IssueListProjectError[] = [];
    const nextCursors: Record<string, string> = {};

    const involvement = input.involvement ?? "all";
    const sort = input.sort ?? "updated";
    // Only a narrowed listing compares against the signed-in account; `all` never reads it.
    const viewerRequests = new Map<string, Effect.Effect<string, IssueTrackerError>>();
    for (const project of involvement === "all" ? [] : scopes.values()) {
      const key = viewerKey(project);
      if (viewerRequests.has(key)) continue;
      const request = yield* Effect.cached(
        project.api
          .getViewer({ cwd: project.project.workspaceRoot, host: project.host })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      );
      viewerRequests.set(key, request);
    }

    // Every project counts once, including worktrees of a scope read once below and forks.
    const counted = new Set<string>();
    for (const project of supported) {
      const countKey = `${project.host} ${project.project.id}`;
      if (counted.has(countKey)) continue;
      counted.add(countKey);
      const existing = trackers.get(project.host);
      trackers.set(
        project.host,
        existing === undefined
          ? {
              tracker: project.tracker,
              host: project.host,
              projectCount: 1,
              capabilities: project.api.capabilities,
              configured: true,
              detail: null,
            }
          : { ...existing, projectCount: existing.projectCount + 1 },
      );
    }
    // Accounts of one tracker share its host: the host is unusable only when every account read
    // failed for want of a tool or credential. Otherwise a failure stays its projects' error.
    const hostAccounts = new Map<string, Set<string>>();
    for (const project of scopes.values()) {
      const accounts = hostAccounts.get(project.host) ?? new Set();
      hostAccounts.set(project.host, accounts.add(viewerKey(project)));
    }
    const unusable = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (project: SupportedProject, failure: IssueTrackerError) => {
      if (isTrackerUnusable(failure)) unusable.set(viewerKey(project), trackerDetail(failure));
      else usable.add(project.host);
    };

    yield* Effect.forEach(
      scopes.values(),
      (project) =>
        Effect.gen(function* () {
          const key = listCursorKey(project);
          // A continuation names the scopes it wants; one not named has nothing to add.
          if (continuing !== undefined && continuing[key] === undefined) return;
          const from = parseResumePoint(continuing?.[key])!;
          const filter: Effect.Effect<IssueInvolvementFilter, IssueTrackerError> =
            involvement === "all"
              ? Effect.succeed({ involvement })
              : viewerRequests
                  .get(viewerKey(project))!
                  .pipe(Effect.map((viewer) => ({ involvement, viewer })));
          const page = yield* filter.pipe(
            Effect.flatMap((filter) =>
              project.api.listIssues({
                ...filter,
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor: from.cursor,
                refresh: input.refresh,
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (continuing?.[key] !== undefined) nextCursors[key] = continuing[key];
            recordFailure(project, page.failure);
            // A fork or a multi-team binding reads several scopes; the failure names its own.
            const forked = supported.some(
              (other) => other.project.id === project.project.id && other.scope !== project.scope,
            );
            errors.push({
              projectId: project.project.id,
              projectTitle: forked
                ? `${project.project.title} (${project.scope})`
                : project.project.title,
              message: trackerDetail(page.failure),
            });
            return;
          }
          usable.add(project.host);
          slices.push({
            key,
            from,
            rows: page.success.items.map((item) => ({
              ...item,
              tracker: project.tracker,
              host: project.host,
              scope: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            })),
            nextCursor: page.success.nextCursor,
          });
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    for (const [host, accounts] of hostAccounts) {
      const details = [...accounts].map((account) => unusable.get(account));
      const existing = trackers.get(host);
      if (existing === undefined || usable.has(host) || details.includes(undefined)) continue;
      trackers.set(host, { ...existing, configured: false, detail: details[0] ?? null });
    }
    for (const [host, { tracker, projectIds }] of unimplemented) {
      trackers.set(host, {
        tracker,
        host,
        projectCount: projectIds.size,
        capabilities: null,
        configured: false,
        detail: "Issues cannot be browsed for this host yet.",
      });
    }
    const sortField = sort === "created" ? "createdAt" : "updatedAt";
    const parseSortTime = (iso: string) => {
      const time = Date.parse(iso);
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    const merged = mergeListSlices(slices, {
      limit: input.cutToLimit === true ? limit : undefined,
      idOf: (entry) => entry.key,
      compare: (a, b) => {
        const aTime = parseSortTime(a[sortField]);
        const bTime = parseSortTime(b[sortField]);
        if (aTime !== bTime) return bTime > aTime ? 1 : -1;
        return b[sortField].localeCompare(a[sortField]);
      },
    });
    Object.assign(nextCursors, merged.nextCursors);
    return {
      viewers: Object.fromEntries(viewers),
      trackers: [...trackers.values()],
      entries: merged.rows,
      errors,
      nextCursors,
      scopes: [...scopes.values()].map((project) => ({
        projectId: project.project.id,
        tracker: project.tracker,
        host: project.host,
        scope: project.scope,
      })),
      ...(merged.ended.length === 0
        ? {}
        : {
            ended: merged.ended.map((key) => {
              const { project, host, scope } = scopes.get(key)!;
              return { projectId: project.id, host, scope };
            }),
          }),
    };
  });

  const toDetail = (
    project: SupportedProject & { readonly writable: boolean },
    issue: TrackerIssueDetail,
  ): IssueDetail => ({
    ...issue,
    tracker: project.tracker,
    host: project.host,
    scope: project.scope,
    projectId: project.project.id,
    projectTitle: project.project.title,
    writable: project.writable,
    capabilities: project.api.capabilities,
  });

  const summaries = Effect.fn("IssueService.summaries")(function* (input: IssueSummariesInput) {
    const project = yield* requireProject(input);
    const read = project.api.getIssueSummaries;
    if (!read) return yield* unsupported("summaries", "reading linked issues together");
    const { tracker, host, scope } = project;
    const items = yield* read({
      cwd: project.project.workspaceRoot,
      host,
      scope,
      keys: input.keys,
    }).pipe(Effect.mapError(toIssueError("summaries")));
    return items.map((item) => ({ ...item, tracker, host, scope }));
  });

  const detail = Effect.fn("IssueService.detail")(function* (
    input: IssueDetailInput & { readonly brief?: boolean },
  ) {
    const scope = yield* SourceControlRateLimit.CredentialScope;
    return yield* requireProject(input).pipe(
      Effect.tap((project) =>
        input.refresh === true ? invalidateDetail(project, input.key) : Effect.void,
      ),
      Effect.flatMap((project) => {
        const read = (brief: boolean) =>
          new DetailRead(
            detailCacheKey(project, input.key, scope, brief),
            project.api
              .getIssue({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                brief,
              })
              .pipe(Effect.mapError(toIssueError("detail"))),
          );
        const whole = read(false);
        // A whole detail already here serves a brief one too.
        return (input.brief === true ? Cache.has(details, whole) : Effect.succeed(true)).pipe(
          Effect.flatMap((useWhole) => Cache.get(details, useWhole ? whole : read(true))),
          Effect.map((issue) => toDetail(project, issue)),
        );
      }),
    );
  });

  const linkMetadata: IssueService["Service"]["linkMetadata"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getIssueLink ?? project.api.getIssue;
        return read({
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
        }).pipe(
          Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
          Effect.mapError(toIssueError("detail")),
        );
      }),
    );

  const comments: IssueService["Service"]["comments"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api
          .getComments({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            cursor: input.cursor,
          })
          .pipe(Effect.mapError(toIssueError("comments"))),
      ),
    );

  const templates: IssueService["Service"]["templates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listTemplates === undefined || !project.api.capabilities.templates
          ? Effect.fail(unsupported("templates", "issue templates"))
          : project.api
              .listTemplates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
              })
              .pipe(Effect.mapError(toIssueError("templates"))),
      ),
    );

  const candidates: IssueService["Service"]["candidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listCandidates === undefined ||
        !(project.api.capabilities.labels || project.api.capabilities.assignees)
          ? Effect.fail(unsupported("candidates", "labels or assignees"))
          : project.api
              .listCandidates({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                ...(input.query?.trim() ? { query: input.query.trim() } : {}),
              })
              .pipe(Effect.mapError(toIssueError("candidates"))),
      ),
    );

  const create: IssueService["Service"]["create"] = (input) =>
    requireWritable(input, "create").pipe(
      Effect.flatMap((project) =>
        project.api.create === undefined || !project.api.capabilities.create
          ? Effect.fail(unsupported("create", "filing issues"))
          : project.api
              .create({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                title: input.title,
                body: input.body,
                labels: input.labels,
                assignees: input.assignees,
              })
              .pipe(Effect.mapError(toIssueError("create"))),
      ),
    );

  const comment: IssueService["Service"]["comment"] = (input) =>
    requireWritable(input, "comment").pipe(
      Effect.flatMap((project) => {
        if (input.body.trim().length === 0) {
          return Effect.fail(
            new IssueOperationError({ operation: "comment", detail: "A comment needs some text." }),
          );
        }
        if (input.audience === "internal" && project.api.capabilities.internalComments !== true) {
          return Effect.fail(unsupported("comment", "internal notes"));
        }
        return project.api.comment === undefined || !project.api.capabilities.comment
          ? Effect.fail(unsupported("comment", "comments"))
          : project.api
              .comment({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                body: input.body,
                audience: input.audience,
              })
              .pipe(
                Effect.mapError(toIssueError("comment")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              );
      }),
    );

  const update: IssueService["Service"]["update"] = (input) =>
    requireWritable(input, "update").pipe(
      Effect.flatMap((project) => {
        const { capabilities } = project.api;
        const wantsWords = input.title !== undefined || input.body !== undefined;
        if (!wantsWords && input.labels === undefined && input.assignees === undefined) {
          return Effect.fail(
            new IssueOperationError({ operation: "update", detail: "Nothing to change." }),
          );
        }
        if (project.api.update === undefined) return Effect.fail(unsupported("update", "edits"));
        if (wantsWords && !capabilities.edit)
          return Effect.fail(unsupported("update", "editing the title or body"));
        if (input.labels !== undefined && !capabilities.labels)
          return Effect.fail(unsupported("update", "labels"));
        if (input.assignees !== undefined && !capabilities.assignees)
          return Effect.fail(unsupported("update", "assignees"));
        return project.api
          .update({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  const setState: IssueService["Service"]["setState"] = (input) =>
    requireWritable(input, "setState").pipe(
      Effect.flatMap((project) => {
        if (project.api.setState === undefined)
          return Effect.fail(unsupported("setState", "changing an issue's state"));
        return project.api
          .setState({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  const react: IssueService["Service"]["react"] = (input) =>
    requireWritable(input, "react").pipe(
      Effect.flatMap((project) =>
        project.api.setReaction === undefined || !project.api.capabilities.reactions
          ? Effect.fail(unsupported("react", "reactions"))
          : project.api
              .setReaction({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              })
              .pipe(
                Effect.mapError(toIssueError("react")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              ),
      ),
    );

  const projectScope: IssueService["Service"]["projectScope"] = Effect.fn(
    "IssueService.projectScope",
  )(function* (projectId, select) {
    const { supported } = yield* listProjects({ projectId });
    if (supported.length === 0) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    const named = select?.scope?.trim().toLowerCase();
    const key = select?.key?.trim();
    const prefix = key?.toLowerCase();
    const prefixed = key !== undefined && PREFIXED_KEY.test(key);
    const own =
      named === undefined
        ? (supported.find((candidate) => prefix?.startsWith(`${candidate.scope.toLowerCase()}-`)) ??
          (prefixed
            ? supported.find((candidate) => registry.standaloneKinds.includes(candidate.tracker))
            : supported[0]))
        : supported.find((candidate) => candidate.scope.toLowerCase() === named);
    if (own === undefined && named === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${key}. Name the project bound to its team, or pass the issue's URL.`,
      });
    }
    if (own === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${select?.scope?.trim()}. Use one of: ${[...new Set(supported.map((candidate) => candidate.scope))].join(", ")}.`,
      });
    }
    return { projectId, tracker: own.tracker, host: own.host, scope: own.scope };
  });

  /** A host whose hostname does not name it, such as GitHub Enterprise Server, is vouched for by a project on it or the active pinned GitHub credential. */
  const parseOnProjectHost = Effect.fn("IssueService.parseOnProjectHost")(function* (
    value: string,
  ) {
    const url = parseUrl(value);
    if (url === null) return null;
    const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
    if (GitHubRequestPolicy.matchesPinnedGitHubHost(url.host, pinned)) {
      const parsed = sourceControlDefinitions.parseIssueUrl(
        value,
        SourceControlProviderKind.make("github"),
      );
      if (parsed !== null) return parsed;
    }
    const { supported } = yield* listProjects({
      host: url.hostname,
      authority: url.host.toLowerCase(),
    });
    for (const project of supported) {
      const parsed = sourceControlDefinitions.parseIssueUrl(
        value,
        SourceControlProviderKind.make(project.tracker),
      );
      if (parsed !== null) return parsed;
    }
    return null;
  });

  const resolveUrl: IssueService["Service"]["resolveUrl"] = Effect.fn("IssueService.resolveUrl")(
    function* (url, preferredProjectId) {
      const recognized = sourceControlDefinitions.parseIssueUrl(url);
      const standalone =
        recognized === null ? findStandaloneIssueUrl(yield* registry.standalone, url) : null;
      const gitHost = recognized ?? (standalone === null ? yield* parseOnProjectHost(url) : null);
      const parsed =
        gitHost === null
          ? standalone
          : { tracker: IssueTrackerKind.make(gitHost.definition.kind), link: gitHost.link };
      if (parsed === null) {
        return yield* new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This is not a recognised issue URL.",
        });
      }
      const { tracker, link } = parsed;
      // A link names its server's port; a binding does only when its remote or web URL did.
      const authority = new URL(url).host.toLowerCase();
      const { supported } = yield* listProjects({ host: link.host, authority });
      const onHost = supported.filter((project) => project.tracker === tracker);
      const onAuthority = onHost.filter((project) => project.host === authority);
      const onTracker = onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === preferredProjectId) ?? projects[0];
      const scope = link.scope.toLowerCase();
      const serve = (candidates: ReadonlyArray<SupportedProject>) => {
        const own =
          preferFirst(candidates.filter((project) => project.scope.toLowerCase() === scope)) ??
          preferFirst(
            candidates.filter(
              (project) => project.scope.toLowerCase() === gitHost?.link.scopeAlias,
            ),
          );
        const lender = own ?? preferFirst(candidates);
        if (lender === undefined) return null;
        const served = {
          ...lender,
          scope: own === undefined ? link.scope : lender.scope,
          writable: own !== undefined,
        };
        const resolved = {
          projectId: lender.project.id,
          tracker: lender.tracker,
          host: lender.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
        };
        return { lender, served, resolved };
      };
      if (standalone === null) {
        if (tracker === GITHUB_TRACKER && preferredProjectId !== undefined) {
          const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
          if (GitHubRequestPolicy.matchesPinnedGitHubHost(authority, pinned)) {
            const preferredOwn = serve(
              onTracker.filter(
                (project) =>
                  project.project.id === preferredProjectId &&
                  (project.scope.toLowerCase() === scope ||
                    project.scope.toLowerCase() === gitHost?.link.scopeAlias),
              ),
            );
            if (preferredOwn !== null) return preferredOwn.resolved;
            const preferredExists = Option.isSome(
              yield* projects
                .getShell(preferredProjectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
            const api = yield* registry.get(GITHUB_TRACKER);
            if (preferredExists && api !== null) {
              return {
                projectId: preferredProjectId,
                tracker: GITHUB_TRACKER,
                host: pinned!.host,
                scope: link.scope,
                key: link.key,
                writable: true,
              };
            }
          }
        }
        const found = serve(onTracker);
        if (found === null) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            detail: `No project in T3 Code is on ${link.host}. Add a ${link.host} project or pass 'repository' ("owner/repo") directly.`,
          });
        }
        return found.resolved;
      }
      // Team keys repeat across workspaces, and each account reaches one: try the accounts in
      // preference order, and keep the one whose canonical issue URL names the link's workspace.
      // The exact team before a fallback, as `serve` and the client resolver pick it.
      const exact = onTracker.filter((project) => project.scope.toLowerCase() === scope);
      const preferred = (projects: ReadonlyArray<SupportedProject>) => [
        ...projects.filter((project) => project.project.id === preferredProjectId),
        ...projects,
      ];
      const ordered = [...preferred(exact), ...preferred(onTracker)];
      const accounts = [...new Set(ordered.map((project) => project.accountId))];
      if (accounts.length === 0) {
        // No project is bound to the tracker: the caller's project, the No project included,
        // reads the link with the environment's credential.
        if (preferredProjectId === undefined) {
          return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
        }
        const served = yield* requireStandaloneProject(
          { projectId: preferredProjectId, tracker, scope: link.scope },
          standalone.api,
        );
        const issue = yield* served.api
          .getIssue({
            cwd: served.project.workspaceRoot,
            host: served.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")));
        const canonicalUrl = parseUrl(issue.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical === null || canonical.workspace !== standalone.link.workspace) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            reason: "not-found",
            detail: "This issue URL does not belong to the connected workspace.",
          });
        }
        return {
          projectId: served.project.id,
          tracker: served.tracker,
          host: served.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
          issue: toDetail(served, issue),
        };
      }
      let failure: IssueError | null = null;
      for (const accountId of accounts) {
        const found = serve(onTracker.filter((project) => project.accountId === accountId));
        if (found === null) continue;
        const read = yield* found.lender.api
          .getIssue({
            cwd: found.lender.project.workspaceRoot,
            host: found.lender.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")), Effect.result);
        if (read._tag === "Failure") {
          // Another workspace's account not having the key is a miss, not why the link failed.
          if (failure === null || isNotFound(failure)) failure = read.failure;
          continue;
        }
        const canonicalUrl = parseUrl(read.success.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical !== null && canonical.workspace === standalone.link.workspace) {
          return { ...found.resolved, issue: toDetail(found.served, read.success) };
        }
      }
      return yield* (
        failure ??
        new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        })
      );
    },
  );

  const resolveDirectGitHubTarget = Effect.fn("IssueService.resolveDirectGitHubTarget")(
    function* (input: {
      readonly host: string;
      readonly repository: string;
      readonly projectId?: ProjectId | undefined;
      readonly operation: string;
      readonly requireWrite?: boolean;
    }) {
      const normalizedHost = normalizeExplicitGitHubHost(input.host);
      if (normalizedHost === null) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Invalid GitHub host "${input.host}". Expected a bare hostname or hostname:port.`,
        });
      }
      const normalizedRepo = normalizeExplicitGitHubRepository(input.repository);
      if (normalizedRepo === null) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Invalid repository "${input.repository}". Expected "owner/repo".`,
        });
      }
      const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      if (pinned !== null && !GitHubRequestPolicy.matchesPinnedGitHubHost(normalizedHost, pinned)) {
        return yield* new IssueOperationError({
          operation: input.operation,
          detail: `Active GitHub credential is scoped to "${pinned.host}" and cannot target host "${normalizedHost}".`,
        });
      }
      const effectiveHost = pinned?.host ?? normalizedHost;
      const api = yield* requireDirectGitHubApi();
      // Preserve requireWritable in non-team mode when the project already owns a different git-forge repo
      // (including forges without an issue-tracker driver, such as Bitbucket).
      let writable = pinned !== null;
      if (!writable && input.projectId !== undefined) {
        const [{ supported, unimplemented }, projectOpt] = yield* Effect.all([
          listProjects({ projectId: input.projectId }),
          projects.getShell(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
        ]);
        const gitHostTrackers = supported.filter(
          (candidate) => !isStandaloneIssueTracker(candidate.api),
        );
        const resolvedIdentity = Option.isSome(projectOpt)
          ? (projectOpt.value.repositoryIdentity ??
            (yield* repositoryIdentities
              .resolve(projectOpt.value.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null))))
          : null;
        const hasAnyGitForgeRemote =
          unimplemented.size > 0 || gitHostTrackers.length > 0 || resolvedIdentity !== null;
        writable =
          !hasAnyGitForgeRemote ||
          gitHostTrackers.some(
            (candidate) =>
              candidate.tracker === GITHUB_TRACKER &&
              candidate.host === effectiveHost &&
              candidate.scope.toLowerCase() === normalizedRepo.toLowerCase(),
          );
      }
      if (input.requireWrite === true && !writable) {
        return yield* readOnly(input.operation);
      }
      return {
        api,
        writable,
        binding: {
          tracker: GITHUB_TRACKER,
          host: effectiveHost,
          scope: normalizedRepo,
          accountId: null,
        } satisfies ProjectTrackerBinding,
      };
    },
  );

  const listRepository: IssueService["Service"]["listRepository"] = Effect.fn(
    "IssueService.listRepository",
  )(function* (input) {
    const { api, binding } = yield* resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      projectId: input.projectId,
      operation: "list",
    });
    const page = yield* api
      .listIssues({
        cwd: "",
        host: binding.host,
        scope: binding.scope,
        state: input.state,
        limit: input.limit ?? DEFAULT_LIST_LIMIT,
        query: input.query,
        sort: "updated",
        involvement: "all",
        cursor: input.cursor,
      })
      .pipe(Effect.mapError(toIssueError("list")));
    const projectTitle = input.projectTitle ?? binding.scope;
    const cursorKey = listCursorKey(binding);
    return {
      viewers: {},
      trackers: [
        {
          tracker: GITHUB_TRACKER,
          host: binding.host,
          projectCount: 1,
          capabilities: api.capabilities,
          configured: true,
          detail: null,
        },
      ],
      entries: page.items.map((item) => ({
        ...item,
        tracker: GITHUB_TRACKER,
        host: binding.host,
        scope: binding.scope,
        projectId: input.projectId,
        projectTitle,
      })),
      errors: [],
      nextCursors: page.nextCursor === null ? {} : { [cursorKey]: page.nextCursor },
      scopes: [
        {
          projectId: input.projectId,
          tracker: GITHUB_TRACKER,
          host: binding.host,
          scope: binding.scope,
        },
      ],
    };
  });

  const detailRepository: IssueService["Service"]["detailRepository"] = Effect.fn(
    "IssueService.detailRepository",
  )(function* (input) {
    const { api, binding, writable } = yield* resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      projectId: input.projectId,
      operation: "detail",
    });
    const credentialScope = yield* SourceControlRateLimit.CredentialScope;
    if (input.refresh === true) {
      yield* invalidateDetail(binding, input.key);
    }
    const issue = yield* Cache.get(
      details,
      new DetailRead(
        detailCacheKey(binding, input.key, credentialScope),
        api
          .getIssue({
            cwd: "",
            host: binding.host,
            scope: binding.scope,
            key: input.key,
          })
          .pipe(Effect.mapError(toIssueError("detail"))),
      ),
    );
    return {
      ...issue,
      tracker: GITHUB_TRACKER,
      host: binding.host,
      scope: binding.scope,
      projectId: input.projectId,
      projectTitle: input.projectTitle ?? binding.scope,
      writable,
      capabilities: api.capabilities,
    };
  });

  const linkMetadataRepository: IssueService["Service"]["linkMetadataRepository"] = Effect.fn(
    "IssueService.linkMetadataRepository",
  )(function* (input) {
    const { api, binding } = yield* resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      operation: "detail",
    });
    const read = api.getIssueLink ?? api.getIssue;
    return yield* read({
      cwd: "",
      host: binding.host,
      scope: binding.scope,
      key: input.key,
    }).pipe(
      Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
      Effect.mapError(toIssueError("detail")),
    );
  });

  const createRepository: IssueService["Service"]["createRepository"] = (input) =>
    resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      projectId: input.projectId,
      operation: "create",
      requireWrite: true,
    }).pipe(
      Effect.flatMap(({ api, binding }) => {
        if (api.create === undefined || !api.capabilities.create) {
          return Effect.fail(unsupported("create", "filing issues"));
        }
        return api
          .create({
            cwd: "",
            host: binding.host,
            scope: binding.scope,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(Effect.mapError(toIssueError("create")));
      }),
    );

  const commentRepository: IssueService["Service"]["commentRepository"] = (input) =>
    resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      projectId: input.projectId,
      operation: "comment",
      requireWrite: true,
    }).pipe(
      Effect.flatMap(({ api, binding }) => {
        if (input.body.trim().length === 0) {
          return Effect.fail(
            new IssueOperationError({ operation: "comment", detail: "A comment needs some text." }),
          );
        }
        if (input.audience === "internal" && api.capabilities.internalComments !== true) {
          return Effect.fail(unsupported("comment", "internal notes"));
        }
        if (api.comment === undefined || !api.capabilities.comment) {
          return Effect.fail(unsupported("comment", "comments"));
        }
        return api
          .comment({
            cwd: "",
            host: binding.host,
            scope: binding.scope,
            key: input.key,
            body: input.body,
            audience: input.audience,
          })
          .pipe(
            Effect.mapError(toIssueError("comment")),
            Effect.ensuring(invalidateDetail(binding, input.key)),
          );
      }),
    );

  const setStateRepository: IssueService["Service"]["setStateRepository"] = (input) =>
    resolveDirectGitHubTarget({
      host: input.host,
      repository: input.repository,
      projectId: input.projectId,
      operation: "setState",
      requireWrite: true,
    }).pipe(
      Effect.flatMap(({ api, binding }) => {
        if (api.setState === undefined) {
          return Effect.fail(unsupported("setState", "changing an issue's state"));
        }
        return api
          .setState({
            cwd: "",
            host: binding.host,
            scope: binding.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(invalidateDetail(binding, input.key)),
          );
      }),
    );

  return IssueService.of({
    list,
    listRepository,
    summaries,
    detail: traced("detail", detail),
    detailRepository: traced("detailRepository", detailRepository),
    linkMetadata: traced("linkMetadata", linkMetadata),
    linkMetadataRepository: traced("linkMetadataRepository", linkMetadataRepository),
    comments: traced("comments", comments),
    templates: traced("templates", templates),
    candidates: interactive(traced("candidates", candidates)),
    create: interactive(traced("create", create)),
    createRepository: interactive(traced("createRepository", createRepository)),
    comment: interactive(traced("comment", comment)),
    commentRepository: interactive(traced("commentRepository", commentRepository)),
    update: interactive(traced("update", update)),
    setState: interactive(traced("setState", setState)),
    setStateRepository: interactive(traced("setStateRepository", setStateRepository)),
    react: interactive(traced("react", react)),
    projectScope,
    resolveUrl,
  });
});

export const layer = Layer.effect(IssueService, make);
