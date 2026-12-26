import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentAuthorizationError,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamId, TeamMemberId, TeamViewId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as TeamService from "./TeamService.ts";
import { TeamRepository } from "./TeamRepository.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import * as Handlers from "./mcpGitHubHandlers.ts";
import { githubBody } from "./githubAttribution.ts";
import { TeamGitHubToolkit } from "./mcpGitHubTools.ts";

const invocation = (memberId?: TeamMemberId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("test"),
  requestNamespace: "test",
  capabilities: new Set(["pull-requests"]),
  issuedAt: 1,
  client: undefined,
  thread: {
    threadId: ThreadId.make("test"),
    providerSessionId: "test",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(memberId === undefined ? {} : { actingMemberId: memberId }),
  },
});

describe("team GitHub MCP tools", () => {
  it.effect("reads the personal viewer without applying a team credential", () =>
    Effect.gen(function* () {
      const toolkit = yield* TeamGitHubToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(
            Layer.provide(
              Layer.mock(GitHubRest.GitHubRest)({
                rest: () =>
                  Effect.gen(function* () {
                    expect(yield* GitHubRequestPolicy.PinnedGitHubCredential).toBeNull();
                    return {
                      status: 200,
                      headers: {},
                      truncated: false,
                      invalidUtf8: false,
                      body: JSON.stringify({ login: "personal", name: null, email: null }),
                    };
                  }),
              }),
            ),
          ),
        ),
      );
      const status = yield* toolkit
        .handle("github_status", {})
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
        );
      expect(status.at(-1)?.result).toMatchObject({
        connected: true,
        login: "personal",
        authorKind: "personal",
      });
      const refused = yield* toolkit.handle("github_status", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...invocation(),
          capabilities: new Set<McpInvocationContext.McpCapability>(),
        }),
      );
      expect(refused.at(-1)?.result).toMatchObject({ _tag: "McpCapabilityUnavailableError" });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["professional", "personal", "missing"] as const)(
    "%s team metadata controls GitHub MCP access and member credential pinning",
    (teamType) =>
      Effect.gen(function* () {
        const hits: Array<{ path: string; token: string }> = [];
        let connected = true;
        const deps = Layer.mergeAll(
          teamType === "missing"
            ? Layer.empty
            : Layer.mock(TeamRepository)({
                getWorkspace: () =>
                  Effect.succeedSome({
                    creatorMemberId: null,
                    id: TeamId.make("github-team"),
                    name: "GitHub team",
                    teamType,
                    defaultViewId: TeamViewId.make("default"),
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  }),
              }),
          Layer.mock(TeamService.TeamService)({
            isTeamConfigured: () => Effect.succeed(true),
            isActorPersonalThread: () => Effect.succeed(false),
            assertActorIsActiveMember: () => Effect.void,
            assertActorCanExecuteLocally: () =>
              Effect.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: AuthOrchestrationOperateScope,
                  requiredPermission: "team:creator",
                  message: "Only the Personal Team creator can execute on this host.",
                }),
              ),
          }),
          Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
            resolveMcpContext: () => Effect.succeed(null),
            resolveMcpCredential: (input) =>
              Effect.succeed(
                connected
                  ? {
                      token: `token-${input.authorMemberId}`,
                      authMethod: "pat",
                      githubLogin: String(input.authorMemberId),
                      githubName: null,
                      githubEmail: null,
                      apiBaseUrl: "https://ghe.example:8443/api/v3",
                    }
                  : null,
              ),
          }),
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) =>
              Effect.gen(function* () {
                const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
                expect(pinned?.host).toBe("ghe.example:8443");
                hits.push({ path: input.path, token: Redacted.value(pinned!.token) });
                return {
                  status: 200,
                  headers: {},
                  truncated: false,
                  invalidUtf8: false,
                  body: JSON.stringify({
                    total_count: 1,
                    items: [
                      {
                        number: 7,
                        title: "Fix it",
                        state: "open",
                        html_url: "https://ghe.example/acme/app/pull/7",
                        repository_url: "https://ghe.example:8443/api/v3/repos/acme/app",
                        user: { login: "author" },
                        labels: [{ name: "bug" }],
                        updated_at: "2026-01-01",
                        pull_request: {},
                      },
                    ],
                  }),
                };
              }),
          }),
        );
        const toolkit = yield* TeamGitHubToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(deps)),
          ),
        );
        if (teamType !== "professional") {
          const status = yield* toolkit
            .handle("github_status", {})
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                invocation(TeamMemberId.make("alice")),
              ),
            );
          expect(status.at(-1)?.result).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
          });
          expect(hits).toEqual([]);
          return;
        }
        for (const name of ["alice", "bob"]) {
          const context = invocation(TeamMemberId.make(name));
          const status = yield* toolkit
            .handle("github_status", {})
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, context),
            );
          expect(status.at(-1)?.result).toMatchObject({
            connected: true,
            login: name,
            authMethod: "pat",
            host: "ghe.example:8443",
          });
          const search = yield* toolkit
            .handle("github_search", {
              query: "org:acme build",
              kind: "pr",
              state: "open",
              limit: 3,
              page: 2,
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, context),
            );
          expect(search.at(-1)?.result).toMatchObject({
            totalCount: 1,
            results: [
              { kind: "pr", number: 7, repository: "acme/app", author: "author", labels: ["bug"] },
            ],
          });
        }
        expect(hits.map((hit) => hit.token)).toEqual(["token-alice", "token-bob"]);
        expect(new URL(`https://ghe.example/${hits[0]!.path}`).searchParams.get("q")).toBe(
          "org:acme build is:pr is:open",
        );
        connected = false;
        const context = invocation(TeamMemberId.make("bob"));
        const status = yield* toolkit
          .handle("github_status", {})
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, context),
          );
        expect(status.at(-1)?.result).toMatchObject({
          connected: false,
          defaultRepository: null,
          capabilities: {
            git: false,
            ghCli: false,
            ghApi: false,
            issueTracker: false,
            pullRequestTools: false,
          },
          hint: expect.stringContaining("Connect GitHub"),
        });
        yield* toolkit
          .handle("github_search", { query: "hello" })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, context),
          );
        expect(hits).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "diagnoses missing project repository on github_search instead of reporting an auth failure",
    () =>
      Effect.gen(function* () {
        const restCalls: Array<string> = [];
        const deps = Layer.mergeAll(
          Layer.mock(TeamRepository)({
            getWorkspace: () =>
              Effect.succeedSome({
                creatorMemberId: null,
                id: TeamId.make("github-team"),
                name: "GitHub team",
                teamType: "professional",
                defaultViewId: TeamViewId.make("default"),
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              }),
          }),
          Layer.mock(TeamService.TeamService)({
            isTeamConfigured: () => Effect.succeed(true),
            isActorPersonalThread: () => Effect.succeed(false),
            assertActorIsActiveMember: () => Effect.void,
          }),
          Layer.mock(TeamGitHubBroker.TeamGitHubBroker)({
            resolveMcpContext: () => Effect.succeed(null),
            resolveMcpCredential: () =>
              Effect.succeed({
                token: "token-elois",
                authMethod: "pat",
                githubLogin: "librelois",
                githubName: "Elois",
                githubEmail: null,
                apiBaseUrl: "https://api.github.com",
              }),
          }),
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) => {
              restCalls.push(input.path);
              return Effect.succeed({
                status: 200,
                headers: {},
                truncated: false,
                invalidUtf8: false,
                body: JSON.stringify({ total_count: 0, items: [] }),
              });
            },
          }),
        );
        const toolkit = yield* TeamGitHubToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(deps)),
          ),
        );
        const ctx = invocation(TeamMemberId.make("elois"));

        const status = yield* toolkit
          .handle("github_status", {})
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, ctx),
          );
        expect(status.at(-1)?.result).toMatchObject({
          connected: true,
          login: "librelois",
          defaultRepository: null,
          capabilities: {
            git: true,
            ghApi: true,
            issueTracker: true,
            pullRequestTools: false,
          },
        });

        const missingRepo = yield* toolkit
          .handle("github_search", { query: "is:open" })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, ctx),
          );
        expect(missingRepo.at(-1)?.result).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
          message: expect.stringContaining("No GitHub repository is associated with this project"),
        });
        expect(restCalls).toEqual([]);

        const invalidRepo = yield* toolkit
          .handle("github_search", { query: "is:open", repository: "bad/repo extra:term" })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, ctx),
          );
        expect(invalidRepo.at(-1)?.result).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "invalid_request",
          message: expect.stringContaining("Invalid repository"),
        });
        expect(restCalls).toEqual([]);

        const explicitRepo = yield* toolkit
          .handle("github_search", { query: "is:open", repository: "Moonsong-Labs/solana-tsv" })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(McpInvocationContext.McpInvocationContext, ctx),
          );
        expect(explicitRepo.at(-1)?.result).toMatchObject({ totalCount: 0, results: [] });
        expect(restCalls).toHaveLength(1);
        expect(new URL(`https://api.github.com/${restCalls[0]}`).searchParams.get("q")).toBe(
          "is:open repo:Moonsong-Labs/solana-tsv",
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("githubBody preserves fenced suggestions and <pre>, sanitizes @mentions, deduplicates footers, and enforces the 65,536-char cap", () => {
    // Preserves ```suggestion and <pre> blocks even when they contain a credit-like line.
    const withSuggestion = [
      "Fix typo:",
      "```suggestion",
      "co-authored by t3code-team with gpt-5",
      "```",
      "<pre>",
      "co-authored by t3code-team with gpt-5",
      "</pre>",
    ].join("\n");
    const signedSuggestion = githubBody(withSuggestion, "gpt-5");
    expect(signedSuggestion).toBe(`${withSuggestion}\n\nco-authored by t3code-team with gpt-5`);

    // Unclosed fence or <pre> returns body untouched.
    const unclosedFence = "Hello\n```suggestion\nfoo";
    expect(githubBody(unclosedFence, "gpt-5")).toBe(unclosedFence);
    const unclosedPre = "Hello\n<pre>\nfoo";
    expect(githubBody(unclosedPre, "gpt-5")).toBe(unclosedPre);

    // Sanitizes @mentions so model names never ping GitHub users.
    expect(githubBody("Summary", "acme/@alice-model")).toBe(
      "Summary\n\nco-authored by t3code-team with acme/ alice-model".replace("  ", " "),
    );
    expect(githubBody("Summary", "@alice/gpt-5")).not.toContain("@alice");

    // Deduplicates existing footer instead of appending a second copy.
    const alreadySigned = "Details\n\nco-authored by t3code-team with old-model";
    expect(githubBody(alreadySigned, "gpt-5")).toBe(
      "Details\n\nco-authored by t3code-team with gpt-5",
    );

    // Skips auto/default models and empty bodies.
    expect(githubBody("Details", "auto")).toBe("Details");
    expect(githubBody("Details", "provider/antigravity-default")).toBe("Details");
    expect(githubBody("   ", "gpt-5")).toBe("   ");

    // Enforces 65,536-character GitHub body limit.
    const nearLimit = "x".repeat(65_530);
    expect(githubBody(nearLimit, "gpt-5")).toBe(nearLimit);
  });
});
