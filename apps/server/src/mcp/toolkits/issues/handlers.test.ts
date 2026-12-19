import {
  CommandId,
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type IssueDetail,
  type IssueTrackerProjectBinding,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { TeamGitHubToolkit } from "../../../team/mcpGitHubTools.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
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

const defaultIssueOverrides: Partial<IssueService.IssueService["Service"]> = {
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
};

interface HarnessOptions {
  readonly issueLayer?: Layer.Layer<IssueService.IssueService>;
  readonly issues?: ReadonlyArray<ThreadIssueLink>;
  readonly trackers?: ReadonlyArray<StandaloneIssueTrackerApi>;
  readonly binding?: IssueTrackerProjectBinding;
  readonly issueOverrides?: Partial<IssueService.IssueService["Service"]> | null;
}

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (options: HarnessOptions = {}) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-issues-",
    name: "mcp-issues",
    environmentDescriptor: {
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:issues"),
        aggregateKind: "project",
        aggregateId: PROJECT_ID,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: PROJECT_ID,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const shell = {
        ...liveThreadShell(THREAD_ID),
        projectId: PROJECT_ID,
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:issues"),
          type: "thread.created",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:issues"),
          type: "run.created",
          threadId: THREAD_ID,
          runId: RUN_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: RUN_ID,
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gateway/kimi-3[1m]",
            },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:issues:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* eventSink.write({ events });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const [index, issue] of (options.issues ?? []).entries()) {
        yield* orchestrator.dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make(`seed:issue-link:${index}`),
          threadId: THREAD_ID,
          tracker: issue.tracker,
          host: issue.host,
          scope: issue.scope,
          key: issue.key,
          projectId: issue.projectId,
          url: issue.url,
          displayKey: issue.displayKey,
          title: issue.title,
          source: issue.source,
        });
      }
      if (options.binding !== undefined) {
        const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        yield* bindings.set({
          projectId: PROJECT_ID,
          binding: options.binding,
          updatedAt: project.updatedAt,
        });
      }
    }),
  );

  const layerBindings = IssueTrackerBindings.layer.pipe(Layer.provideMerge(layerBase));
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBindings));
  const layerProjects = Layer.merge(
    layerSupport,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getShell: (id) =>
            Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
          listShells: () => Effect.succeed([project]),
        }),
      ),
    ).pipe(Layer.provide(layerSupport)),
  );
  const layerRealIssueService = IssueService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers(options.trackers ?? []),
      ),
    ),
    Layer.provideMerge(layerProjects),
  );
  const overrides =
    options.issueOverrides === null ? undefined : (options.issueOverrides ?? defaultIssueOverrides);
  const layerIssueService = options.issueLayer
    ? Layer.merge(layerProjects, options.issueLayer)
    : overrides === undefined
      ? layerRealIssueService
      : Layer.merge(
          layerRealIssueService,
          Layer.effect(
            IssueService.IssueService,
            Effect.map(IssueService.IssueService, (real) =>
              IssueService.IssueService.of({ ...real, ...overrides }),
            ),
          ).pipe(Layer.provide(layerRealIssueService)),
        );
  const layerThreadIssues = Layer.effect(
    ThreadIssueService.ThreadIssueService,
    Effect.map(ThreadIssueService.ThreadIssueService, (real) =>
      ThreadIssueService.ThreadIssueService.of({
        ...real,
        link: (input) =>
          Ref.update(links, (recorded) => [...recorded, input]).pipe(
            Effect.andThen(real.link(input)),
          ),
      }),
    ),
  ).pipe(Layer.provide(ThreadIssueService.layer), Layer.provideMerge(layerIssueService));

  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
      Layer.provideMerge(layerThreadIssues),
    ),
  );
  const toolkit = yield* IssuesToolkit.pipe(Effect.provideContext(built));
  const threadIssues = yield* ThreadIssueService.ThreadIssueService.pipe(
    Effect.provideContext(built),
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
      Effect.provideContext(built),
    );
  return { links, call, threadIssues };
});

const LINEAR = IssueTrackerKind.make("linear");

const makeLinearTracker = (
  overrides: Partial<StandaloneIssueTrackerApi>,
): StandaloneIssueTrackerApi => ({
  kind: LINEAR,
  capabilities: detail.capabilities,
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: () => null,
  probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
  getViewer: () => Effect.succeed("user"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  getIssue: () => Effect.die("unused"),
  ...overrides,
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = "https://linear.app/acme/issue/ENG-7/seven";
        const readsLeft = yield* Ref.make(1);
        const linear = makeLinearTracker({
          parseIssueUrl: (link) =>
            link.href === url
              ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
              : null,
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
                        tracker: LINEAR,
                        operation: "getIssue",
                        reason: "rate-limited",
                        detail: "Linear's rate limit was reached.",
                      }),
                    ),
              ),
            ),
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG" },
          issueOverrides: null,
        });
        const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Success",
          success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
        });
      }),
    ),
  );

  it.effect("files an issue in the bound Linear team an agent names", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
        const linear = makeLinearTracker({
          create: ({ scope }) =>
            Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
              Effect.as({
                key: `${scope}-1`,
                url: `https://linear.app/acme/issue/${scope}-1`,
                displayKey: `${scope}-1`,
              }),
            ),
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
          issueOverrides: null,
        });

        expect(
          yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
        ).toMatchObject({ tracker: LINEAR, scope: "OPS", key: "OPS-1" });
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
    ),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_issues", {}, ["pull-requests"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "issues",
        });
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
    ),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.scoped(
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
    ),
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
          create: ({
            scope,
            title,
            body,
          }: {
            readonly scope: string;
            readonly title: string;
            readonly body: string;
          }) => {
            expect(body).toBe("Details\n\nco-authored by t3code-team with gateway/kimi-3[1m]");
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
        const harness = yield* makeHarness({ issueLayer });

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
        const harness = yield* makeHarness({ issueLayer });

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
        const commentHarness = yield* makeHarness({ issueLayer: commentLayer });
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
  it.effect("reads but refuses to link an issue another project only lends its tracker for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const lent = { ...detail, projectId: ProjectId.make("other"), writable: false };
        const harness = yield* makeHarness({
          issueOverrides: {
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
          },
        });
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
    ),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          issues: [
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
          ],
        });
        const result = yield* harness.call("list_thread_issues", {});
        expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
        const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
        expect(unlinked.wasLinked).toBe(true);
      }),
    ),
  );

  describe.each([
    ["links a Linear issue by canonical key so linkedThreads and URL calls match", "ENG-7"],
    ["links a Linear issue by lowercase key so linkedThreads and URL calls match", "eng-7"],
  ] as const)("%s", (title, key) => {
    it.effect(title, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const url = "https://linear.app/acme/issue/ENG-7/seven";
          const linear = makeLinearTracker({
            parseIssueUrl: (link) =>
              link.href === url
                ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
                : null,
            getIssue: ({ key: requested }) => {
              const canonical = requested.trim().toUpperCase();
              return canonical === "ENG-7"
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key: canonical,
                    displayKey: canonical,
                    url,
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker: LINEAR,
                      operation: "getIssue",
                      reason: "not-found",
                      detail: "Not found",
                    }),
                  );
            },
          });
          const harness = yield* makeHarness({
            trackers: [linear],
            binding: { tracker: LINEAR, scope: "ENG" },
            issueOverrides: null,
          });

          const linked = yield* harness.call("link_issue", { key });
          expect(linked.alreadyLinked).toBe(false);

          const found = yield* harness.threadIssues.linkedThreads({
            tracker: LINEAR,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-7",
          });
          expect(found.threads.map((thread) => thread.id)).toEqual([THREAD_ID]);

          const relinked = yield* harness.call("link_issue", { url });
          expect(relinked.alreadyLinked).toBe(true);
          expect((yield* harness.call("list_thread_issues", {})).issues).toHaveLength(1);

          const unlinked = yield* harness.call("unlink_issue", { url });
          expect(unlinked.wasLinked).toBe(true);

          expect((yield* harness.call("link_issue", { url })).alreadyLinked).toBe(false);
          expect((yield* harness.call("unlink_issue", { key })).wasLinked).toBe(true);
        }),
      ),
    );
  });
});
