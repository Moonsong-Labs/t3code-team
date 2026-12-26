import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import { normalizeExplicitGitHubRepository } from "../issue/IssueService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { isGhCliInstalled } from "./ghCliAvailability.ts";
import {
  safeGitHubHost,
  resolveTeamTurnGitHubCredential,
  withTeamTurnGitHubCredential,
} from "./mcpGitHubAccess.ts";
import { TeamGitHubToolkit } from "./mcpGitHubTools.ts";
const Viewer = Schema.fromJsonString(
  Schema.Struct({
    login: Schema.String,
    name: Schema.NullOr(Schema.String),
    email: Schema.NullOr(Schema.String),
  }),
);
const SearchResponse = Schema.fromJsonString(
  Schema.Struct({
    total_count: Schema.Number,
    items: Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        state: Schema.String,
        html_url: Schema.String,
        updated_at: Schema.String,
        repository_url: Schema.String,
        user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
        labels: Schema.Array(Schema.Struct({ name: Schema.String })),
        pull_request: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
);
const decodeViewer = Schema.decodeEffect(Viewer);
const decodeSearch = Schema.decodeEffect(SearchResponse);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isCapabilityFailure = Schema.is(McpCapabilityUnavailableError);
const isAuthFailure = Schema.is(GitHubRequestPolicy.GitHubApiAuthenticationError);
const isRateLimitFailure = Schema.is(GitHubRequestPolicy.GitHubApiRateLimitError);
const isNotFoundFailure = Schema.is(GitHubRequestPolicy.GitHubApiNotFoundError);
const isResponseFailure = Schema.is(GitHubRequestPolicy.GitHubApiResponseError);
const isRequestFailure = Schema.is(GitHubRequestPolicy.GitHubApiRequestError);

const failed = (cause?: unknown) => {
  if (isAuthFailure(cause)) {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        "GitHub rejected the active credential. Check github_status and reconnect if needed.",
    });
  }
  if (isRateLimitFailure(cause)) {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "GitHub API rate limit exceeded. Wait before retrying.",
    });
  }
  if (isNotFoundFailure(cause)) {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: cause.message,
    });
  }
  if (isResponseFailure(cause)) {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `GitHub search request failed: ${cause.message}`,
    });
  }
  if (isRequestFailure(cause)) {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: cause.message,
    });
  }
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "GitHub request failed. Check github_status and your GitHub access.",
  });
};
const make = Effect.gen(function* () {
  const services = yield* Effect.all({
    http: Effect.serviceOption(HttpClient.HttpClient),
    flags: Effect.serviceOption(FeatureFlags.FeatureFlags),
    host: Effect.serviceOption(SourceControlHost.SourceControlHost),
    limits: Effect.serviceOption(SourceControlRateLimit.SourceControlRateLimit),
  });
  const existing = yield* Effect.serviceOption(GitHubRest.GitHubRest);
  const api = Option.isSome(existing)
    ? existing
    : Option.isSome(services.http) &&
        Option.isSome(services.flags) &&
        Option.isSome(services.host) &&
        Option.isSome(services.limits)
      ? Option.some(
          Context.get(
            yield* Layer.build(GitHubRest.layerWithDependencies).pipe(
              Effect.provideService(HttpClient.HttpClient, services.http.value),
              Effect.provideService(FeatureFlags.FeatureFlags, services.flags.value),
              Effect.provideService(SourceControlHost.SourceControlHost, services.host.value),
              Effect.provideService(
                SourceControlRateLimit.SourceControlRateLimit,
                services.limits.value,
              ),
            ),
            GitHubRest.GitHubRest,
          ),
        )
      : Option.none();
  const rest = Effect.fn("TeamGitHubMcp.rest")(function* (input: GitHubRest.GitHubRestInput) {
    if (Option.isNone(api)) return yield* failed();
    return yield* api.value.rest(input);
  });
  const threadProjectContext = Effect.fn("TeamGitHubMcp.threadProjectContext")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return { projectId: null, repo: null };
    const engine = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
    const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
    if (Option.isNone(engine) || Option.isNone(projects)) return { projectId: null, repo: null };
    const thread = yield* engine.value
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null) return { projectId: null, repo: null };
    const project = (yield* projects.value.listShells().pipe(Effect.orElseSucceed(() => []))).find(
      (p) => p.id === thread.projectId,
    );
    const identity = project?.repositoryIdentity;
    if (
      identity?.provider !== "github" ||
      identity.owner === undefined ||
      identity.name === undefined
    ) {
      return { projectId: thread.projectId, repo: null };
    }
    const host = builtInSourceControlDefinitions.changeRequestHost(identity, identity.provider);
    return {
      projectId: thread.projectId,
      repo: host === null ? null : { host, repository: `${identity.owner}/${identity.name}` },
    };
  });
  const pullRequestToolsAvailable = Effect.fn("TeamGitHubMcp.pullRequestToolsAvailable")(function* (
    projectId: ProjectService.ProjectService["Service"] extends never
      ? never
      : Parameters<PullRequestService.PullRequestService["Service"]["servesProject"]>[0] | null,
    fallback: boolean,
  ) {
    if (projectId === null) return fallback;
    const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
    if (Option.isNone(pullRequests)) return fallback;
    return yield* pullRequests.value
      .servesProject(projectId)
      .pipe(Effect.orElseSucceed(() => fallback));
  });
  return {
    github_status: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        yield* McpInvocationContext.requireMcpCapability("pull-requests");
        const [team, projectCtx, ghCliInstalled] = yield* Effect.all([
          resolveTeamTurnGitHubCredential(),
          threadProjectContext(),
          isGhCliInstalled(),
        ]);
        const repo = projectCtx.repo;
        const pullRequestTools = yield* pullRequestToolsAvailable(
          projectCtx.projectId,
          repo !== null,
        );
        if (team !== null) {
          const cred = team.credential;
          const resolvedHost = cred === null ? null : safeGitHubHost(cred.apiBaseUrl);
          const connected = cred !== null && resolvedHost !== null;
          const shellAccess = connected && team.authorKind === "member";
          return {
            connected,
            authMethod: connected ? cred.authMethod : null,
            authorKind: team.authorKind,
            login: connected ? cred.githubLogin : null,
            name: connected ? cred.githubName : null,
            email: connected ? cred.githubEmail : null,
            host: resolvedHost,
            defaultRepository: repo?.repository ?? null,
            ghCliInstalled,
            capabilities: {
              git: shellAccess,
              ghCli: shellAccess && ghCliInstalled,
              ghApi: shellAccess,
              issueTracker: connected,
              pullRequestTools,
            },
            needsReconnect: team.needsReconnect,
            hint: connected
              ? null
              : cred === null
                ? team.hint
                : "The configured team GitHub server URL is invalid.",
          };
        }
        const host = input.host ?? repo?.host ?? "github.com";
        const viewer = yield* rest({ host, operation: "github_status", path: "user" }).pipe(
          Effect.flatMap((r) => decodeViewer(r.body)),
          Effect.option,
        );
        const connected = Option.isSome(viewer);
        return {
          connected,
          authMethod: connected ? "personal" : null,
          authorKind: "personal",
          login: Option.getOrUndefined(viewer)?.login ?? null,
          name: Option.getOrUndefined(viewer)?.name ?? null,
          email: Option.getOrUndefined(viewer)?.email ?? null,
          host,
          defaultRepository: repo?.repository ?? null,
          ghCliInstalled,
          capabilities: {
            git: connected,
            ghCli: connected && ghCliInstalled,
            ghApi: connected && ghCliInstalled,
            issueTracker: connected,
            pullRequestTools,
          },
          needsReconnect: false,
          hint: connected ? null : "Connect GitHub in Settings → Providers & GitHub.",
        };
      }),
    ),
    github_search: McpToolAccess.reads((input) =>
      withTeamTurnGitHubCredential(
        Effect.gen(function* () {
          yield* McpInvocationContext.requireMcpCapability("pull-requests");
          const team = yield* resolveTeamTurnGitHubCredential();
          const { repo } = yield* threadProjectContext();
          const host =
            team?.credential == null
              ? (repo?.host ?? "github.com")
              : (safeGitHubHost(team.credential.apiBaseUrl) ?? "github.com");
          let explicitRepository: string | undefined;
          if (input.repository !== undefined) {
            const normalized = normalizeExplicitGitHubRepository(input.repository);
            if (normalized === null) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Invalid repository "${input.repository}". Expected "owner/repo".`,
              });
            }
            explicitRepository = normalized;
          }
          const hasQueryScopeQualifier = /\b(?:repo|org|user):/.test(input.query);
          const repository =
            explicitRepository ?? (hasQueryScopeQualifier ? undefined : repo?.repository);
          if (repository === undefined && !hasQueryScopeQualifier) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "No GitHub repository is associated with this project. Pass 'repository' (\"owner/repo\") or include 'repo:owner/repo' (or 'org:' / 'user:') in the query.",
            });
          }
          const query = [input.query];
          if (input.kind !== undefined && input.kind !== "all") query.push(`is:${input.kind}`);
          if (input.state !== undefined && input.state !== "all") query.push(`is:${input.state}`);
          if (repository !== undefined) query.push(`repo:${repository}`);
          const params = new URLSearchParams({
            q: query.join(" "),
            per_page: String(input.limit ?? 20),
            page: String(input.page ?? 1),
          });
          const answer = yield* rest({
            host,
            operation: "github_search",
            path: `search/issues?${params}`,
          });
          const decoded = yield* decodeSearch(answer.body);
          return {
            totalCount: decoded.total_count,
            results: decoded.items.map((item) => ({
              kind: item.pull_request === undefined ? ("issue" as const) : ("pr" as const),
              number: item.number,
              repository: item.repository_url.split("/repos/").at(-1) ?? "",
              title: item.title,
              state: item.state,
              author: item.user?.login ?? null,
              labels: item.labels.map((l) => l.name),
              url: item.html_url,
              updatedAt: item.updated_at,
            })),
          };
        }),
      ).pipe(
        Effect.mapError((cause) =>
          isMcpFailure(cause) || isCapabilityFailure(cause) ? cause : failed(cause),
        ),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof TeamGitHubToolkit.tools>;
});
export const layer = McpToolAccess.toLayer(TeamGitHubToolkit, make);
