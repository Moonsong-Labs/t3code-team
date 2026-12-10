import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type IssueDetail,
  type OrchestrationProjectShell,
  type ThreadIssueLink,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { TeamGitHubToolkit } from "../../../team/mcpGitHubTools.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function makeThread(issues: ReadonlyArray<ThreadIssueLink>) {
  return {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    }),
    issues,
  };
}

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const projectLayer = Layer.mock(ProjectService.ProjectService)({
  getShell: (id) => Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
  listShells: () => Effect.succeed([project]),
});

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
  issueLayer?: Layer.Layer<IssueService.IssueService>,
) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerDependencies = Layer.mergeAll(
    projectLayer,
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? makeThread(issues) : null),
    }),
    issueLayer ??
      Layer.mock(IssueService.IssueService)({
        detail: () => Effect.succeed(detail),
        linkMetadata: () => Effect.succeed(detail),
        projectScope: (projectId) =>
          Effect.succeed({
            projectId,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
      }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        Ref.update(links, (recorded) => [...recorded, input]).pipe(
          Effect.as({ alreadyLinked: false }),
        ),
      unlink: () => Effect.succeed({ wasLinked: true }),
    }),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* IssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { links, call };
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const url = "https://linear.app/acme/issue/ENG-7/seven";
      const readsLeft = yield* Ref.make(1);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: (link) =>
          link.href === url ? { host, workspace: "acme", scope: "ENG", key: "ENG-7" } : null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: ({ key }) =>
          Ref.getAndUpdate(readsLeft, (left) => left - 1).pipe(
            Effect.flatMap((left) =>
              left > 0
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key,
                    url,
                    displayKey: key,
                    body: "Repro steps",
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker,
                      operation: "getIssue",
                      reason: "rate-limited",
                      detail: "Linear's rate limit was reached.",
                    }),
                  ),
            ),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map([[PROJECT_ID, { tracker, scope: "ENG" }]])),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Success",
        success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
      });
    }),
  );

  it.effect("files an issue in the bound Linear team an agent names", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: () => null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: () => Effect.die("unused"),
        create: ({ scope }) =>
          Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
            Effect.as({
              key: `${scope}-1`,
              url: `https://linear.app/acme/issue/${scope}-1`,
              displayKey: `${scope}-1`,
            }),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () =>
                Effect.succeed(
                  new Map([[PROJECT_ID, { tracker, scope: "ENG", additionalScopes: ["OPS"] }]]),
                ),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);

      expect(
        yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
      ).toMatchObject({ tracker, scope: "OPS", key: "OPS-1" });
      expect(yield* harness.call("create_issue", { title: "Label typo" })).toMatchObject({
        scope: "ENG",
        key: "ENG-1",
      });
      const unbound = yield* harness
        .call("create_issue", { title: "Flaky test", scope: "QA" })
        .pipe(Effect.flip);
      expect(unbound).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(unbound.message).toContain("Use one of: ENG, OPS.");
      expect(yield* Ref.get(filedIn)).toEqual(["OPS", "ENG"]);
    }),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_issues", {}, ["pull-requests"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "McpCapabilityUnavailableError", capability: "issues" });
      // Naming the project or the issue outright must not skip the check.
      const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
      expect(
        yield* harness
          .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", {
        url: "https://github.com/T3Tools/T3Code/issues/7",
      });
      expect(result).toEqual({
        projectId: PROJECT_ID,
        tracker: "github",
        host: "github.com",
        scope: "t3tools/t3code",
        key: "7",
        url: "https://github.com/T3Tools/T3Code/issues/7",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.links)).toEqual([
        {
          threadId: THREAD_ID,
          ref: {
            projectId: PROJECT_ID,
            tracker: "github",
            host: "github.com",
            scope: "t3tools/t3code",
            key: "7",
          },
          url: "https://github.com/T3Tools/T3Code/issues/7",
          displayKey: detail.displayKey,
          title: detail.title,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("reads but refuses to link an issue another project only lends its tracker for", () =>
    Effect.gen(function* () {
      const lent = { ...detail, projectId: ProjectId.make("other"), writable: false };
      const harness = yield* makeHarness(
        [],
        Layer.mock(IssueService.IssueService)({
          detail: () => Effect.succeed(lent),
          linkMetadata: () => Effect.succeed(lent),
          resolveUrl: (url) =>
            Effect.succeed({
              projectId: ProjectId.make("other"),
              tracker: GITHUB,
              host: "github.com",
              scope: "acme/api",
              key: url.split("/").at(-1)!,
              writable: false,
            }),
        }),
      );
      const url = "https://github.com/acme/api/issues/5";
      expect(yield* harness.call("read_issue", { url })).toMatchObject({ key: "5" });
      for (const params of [{ url }, { url, projectId: PROJECT_ID }]) {
        expect(yield* harness.call("link_issue", params).pipe(Effect.flip)).toMatchObject({
          _tag: "IssueOperationError",
          operation: "link",
        });
      }
      expect(yield* Ref.get(harness.links)).toEqual([]);
    }),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([
        {
          tracker: GITHUB,
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          projectId: PROJECT_ID,
          url: detail.url,
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "#7",
          title: "Seven",
        },
      ]);
      const result = yield* harness.call("list_thread_issues", {});
      expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
      const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
      expect(unlinked.wasLinked).toBe(true);
    }),
  );

  it.effect(
    "supports explicit repository across issue tools and explains missing project tracker",
    () =>
      Effect.gen(function* () {
        const noRemoteProject: OrchestrationProjectShell = {
          ...project,
          repositoryIdentity: null,
        };
        const noRemoteProjectLayer = Layer.mock(ProjectService.ProjectService)({
          getShell: (id) =>
            Effect.succeed(id === PROJECT_ID ? Option.some(noRemoteProject) : Option.none()),
          listShells: () => Effect.succeed([noRemoteProject]),
        });
        const calls: Array<string> = [];
        const githubTracker = {
          kind: GITHUB,
          capabilities: detail.capabilities,
          getViewer: () => Effect.succeed("librelois"),
          listIssues: ({ scope }: { readonly scope: string }) => {
            calls.push(`list:${scope}`);
            return Effect.succeed({
              items: [
                {
                  key: "12",
                  displayKey: "#12",
                  title: "Track cross-repo work",
                  url: `https://github.com/${scope}/issues/12`,
                  author: null,
                  state: { category: "open" as const, name: "open" },
                  createdAt: "2026-08-01T00:00:00.000Z",
                  updatedAt: "2026-08-02T00:00:00.000Z",
                  closedAt: null,
                  assignees: [],
                  labels: [],
                  commentCount: 0,
                },
              ],
              nextCursor: null,
            });
          },
          getIssue: ({ scope, key }: { readonly scope: string; readonly key: string }) => {
            calls.push(`get:${scope}#${key}`);
            return Effect.succeed({
              ...detail,
              reactions: [],
              key,
              displayKey: `#${key}`,
              url: `https://github.com/${scope}/issues/${key}`,
              body: "Cross-repo body",
            });
          },
          getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
          create: ({ scope, title }: { readonly scope: string; readonly title: string }) => {
            calls.push(`create:${scope}:${title}`);
            return Effect.succeed({
              key: "13",
              displayKey: "#13",
              url: `https://github.com/${scope}/issues/13`,
            });
          },
          comment: ({ scope, key }: { readonly scope: string; readonly key: string }) => {
            calls.push(`comment:${scope}#${key}`);
            return Effect.void;
          },
          setState: ({
            scope,
            key,
            state,
          }: {
            readonly scope: string;
            readonly key: string;
            readonly state: string;
          }) => {
            calls.push(`state:${scope}#${key}:${state}`);
            return Effect.void;
          },
        };
        const issueLayer = IssueService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              noRemoteProjectLayer,
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(null),
              }),
              Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
                list: () => Effect.succeed(new Map()),
              }),
              Layer.succeed(
                IssueTrackerRegistry.IssueTrackerRegistry,
                IssueTrackerRegistry.fromTrackers([githubTracker]),
              ),
            ),
          ),
        );
        const harness = yield* makeHarness([], issueLayer);

        const noTracker = yield* harness
          .call("create_issue", { title: "Missing remote" })
          .pipe(Effect.flip);
        expect(noTracker).toMatchObject({ _tag: "IssueOperationError" });
        expect(noTracker.message).toContain("has no configured issue tracker or git forge remote");
        expect(noTracker.message).toContain("repository");

        const created = yield* harness.call("create_issue", {
          repository: "Moonsong-Labs/solana-tsv",
          title: "File cross-repo issue",
          body: "Details",
        });
        expect(created).toMatchObject({
          tracker: "github",
          host: "github.com",
          scope: "Moonsong-Labs/solana-tsv",
          key: "13",
          url: "https://github.com/Moonsong-Labs/solana-tsv/issues/13",
        });

        const listed = yield* harness.call("list_issues", {
          repository: "Moonsong-Labs/solana-tsv",
        });
        expect(listed.issues).toMatchObject([
          { scope: "Moonsong-Labs/solana-tsv", key: "12", title: "Track cross-repo work" },
        ]);

        const read = yield* harness.call("read_issue", {
          repository: "Moonsong-Labs/solana-tsv",
          key: "12",
        });
        expect(read).toMatchObject({
          scope: "Moonsong-Labs/solana-tsv",
          key: "12",
          writable: true,
          body: "Cross-repo body",
        });

        yield* harness.call("comment_on_issue", {
          repository: "Moonsong-Labs/solana-tsv",
          key: "12",
          body: "Looks good",
        });
        yield* harness.call("set_issue_state", {
          repository: "Moonsong-Labs/solana-tsv",
          key: "12",
          state: "closed",
        });

        expect(calls).toEqual([
          "create:Moonsong-Labs/solana-tsv:File cross-repo issue",
          "list:Moonsong-Labs/solana-tsv",
          "get:Moonsong-Labs/solana-tsv#12",
          "comment:Moonsong-Labs/solana-tsv#12",
          "state:Moonsong-Labs/solana-tsv#12:closed",
        ]);

        const badHost = yield* harness
          .call("create_issue", {
            repository: "Moonsong-Labs/solana-tsv",
            host: "evil.example/x#",
            title: "Bad host",
          })
          .pipe(Effect.flip);
        expect(badHost).toMatchObject({ _tag: "IssueOperationError" });
        expect(badHost.message).toContain("Invalid GitHub host");
      }),
  );

  it.effect(
    "enforces requireWritable for unrelated explicit repos in non-team mode and resolves URLs on no-remote team projects even when another project has a GitHub remote",
    () =>
      Effect.gen(function* () {
        const noRemoteId = ProjectId.make("project-no-remote");
        const noRemoteProject: OrchestrationProjectShell = {
          ...project,
          id: noRemoteId,
          title: "Stub",
          repositoryIdentity: null,
        };
        const twoProjectsLayer = Layer.mock(ProjectService.ProjectService)({
          getShell: (id) =>
            Effect.succeed(
              id === PROJECT_ID
                ? Option.some(project)
                : id === noRemoteId
                  ? Option.some(noRemoteProject)
                  : Option.none(),
            ),
          listShells: () => Effect.succeed([project, noRemoteProject]),
        });
        const githubTracker = {
          kind: GITHUB,
          capabilities: detail.capabilities,
          getViewer: () => Effect.succeed("librelois"),
          listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
          getIssue: ({ scope, key }: { readonly scope: string; readonly key: string }) =>
            Effect.succeed({
              ...detail,
              reactions: [],
              key,
              displayKey: `#${key}`,
              url: `https://github.com/${scope}/issues/${key}`,
            }),
          getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
          create: ({ scope }: { readonly scope: string }) =>
            Effect.succeed({
              key: "99",
              displayKey: "#99",
              url: `https://github.com/${scope}/issues/99`,
            }),
        };
        const issueLayer = IssueService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              twoProjectsLayer,
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(null),
              }),
              Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
                list: () => Effect.succeed(new Map()),
              }),
              Layer.succeed(
                IssueTrackerRegistry.IssueTrackerRegistry,
                IssueTrackerRegistry.fromTrackers([githubTracker]),
              ),
            ),
          ),
        );
        const harness = yield* makeHarness([], issueLayer);

        // Non-team mode on a project that owns T3Tools/T3Code cannot write to an unrelated repo.
        const refused = yield* harness
          .call("create_issue", {
            repository: "other/repo",
            title: "Should be read-only",
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "IssueOperationError", reason: "read-only" });

        // With a pinned team GitHub credential, cross-repo explicit writes and URL resolution on a no-remote project succeed without borrowing project-1.
        const pinned = {
          host: "github.com",
          token: Redacted.make("ghp_test"),
          apiBaseUrl: "https://api.github.com",
          credentialFingerprint: "fp-test",
        };
        const created = yield* harness
          .call("create_issue", {
            repository: "other/repo",
            title: "Allowed with team PAT",
          })
          .pipe(Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned));
        expect(created).toMatchObject({ scope: "other/repo", key: "99" });

        const resolved = yield* IssueService.IssueService.pipe(
          Effect.flatMap((svc) =>
            svc.resolveUrl("https://github.com/other/repo/issues/12", noRemoteId),
          ),
          Effect.provide(issueLayer),
          Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned),
        );
        expect(resolved).toMatchObject({
          projectId: noRemoteId,
          scope: "other/repo",
          key: "12",
          writable: true,
        });

        // URL-based comment on an unrelated repo from a project that ALREADY owns T3Tools/T3Code succeeds with pinned team credential.
        const commentCalls: Array<string> = [];
        const commentLayer = IssueService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              twoProjectsLayer,
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () => Effect.succeed(null),
              }),
              Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
                list: () => Effect.succeed(new Map()),
              }),
              Layer.succeed(
                IssueTrackerRegistry.IssueTrackerRegistry,
                IssueTrackerRegistry.fromTrackers([
                  {
                    ...githubTracker,
                    comment: ({ scope, key }: { readonly scope: string; readonly key: string }) => {
                      commentCalls.push(`${scope}#${key}`);
                      return Effect.void;
                    },
                  },
                ]),
              ),
            ),
          ),
        );
        const commentHarness = yield* makeHarness([], commentLayer);
        yield* commentHarness
          .call("comment_on_issue", {
            url: "https://github.com/other/repo/issues/12",
            body: "Cross-repo URL comment with team PAT",
          })
          .pipe(Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned));
        expect(commentCalls).toEqual(["other/repo#12"]);

        // Strict host normalization strips :443 and rejects flag-like / trailing-dot hosts.
        expect(IssueService.normalizeExplicitGitHubHost("github.com:443")).toBe("github.com");
        expect(IssueService.normalizeExplicitGitHubHost("--help")).toBeNull();
        expect(IssueService.normalizeExplicitGitHubHost("github.com.")).toBeNull();
      }),
  );

  it("advertises descriptions for all issue and GitHub tool parameters", () => {
    for (const [name, tool] of [
      ...Object.entries(IssuesToolkit.tools),
      ...Object.entries(TeamGitHubToolkit.tools),
    ]) {
      const schema = advertisedJsonSchema(tool) as {
        properties?: Record<string, { description?: string }>;
      };
      for (const [field, prop] of Object.entries(schema.properties ?? {})) {
        expect(prop.description?.trim().length ?? 0, `${name}.${field}`).toBeGreaterThan(0);
      }
    }
    const createSchema = advertisedJsonSchema(IssuesToolkit.tools.create_issue) as {
      properties: Record<string, { description?: string }>;
    };
    expect(createSchema.properties.scope?.description).toContain("owner/repo");
    expect(createSchema.properties.repository?.description).toContain("owner/repo");
  });
});
