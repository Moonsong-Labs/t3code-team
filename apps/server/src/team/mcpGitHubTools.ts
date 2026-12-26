import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
const shared = {
  failure: Schema.Union([OrchestratorMcpFailure, McpCapabilityUnavailableError]),
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
};
const status = Tool.make("github_status", {
  ...shared,
  description:
    "Read active GitHub identity, auth status, default repo, gh CLI availability, and capabilities. Follow hint when disconnected.",
  parameters: Schema.Struct({
    host: Schema.optionalKey(
      Schema.String.annotate({
        description: 'GitHub host (defaults to thread repo host or "github.com").',
      }),
    ),
  }),
  success: Schema.Struct({
    connected: Schema.Boolean,
    authMethod: Schema.NullOr(Schema.String),
    authorKind: Schema.String,
    login: Schema.NullOr(Schema.String),
    name: Schema.NullOr(Schema.String),
    email: Schema.NullOr(Schema.String),
    host: Schema.NullOr(Schema.String),
    defaultRepository: Schema.NullOr(Schema.String),
    ghCliInstalled: Schema.Boolean,
    capabilities: Schema.Struct({
      git: Schema.Boolean,
      ghCli: Schema.Boolean,
      ghApi: Schema.Boolean,
      issueTracker: Schema.Boolean,
      pullRequestTools: Schema.Boolean,
    }),
    needsReconnect: Schema.Boolean,
    hint: Schema.NullOr(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const search = Tool.make("github_search", {
  ...shared,
  description:
    'Search GitHub issues and PRs. Defaults to thread repo; pass repository ("owner/repo") or repo:/org:/user: in query otherwise.',
  parameters: Schema.Struct({
    query: Schema.NonEmptyString.annotate({
      description: 'Search query (e.g. "reconnect" or "org:acme bug").',
    }),
    kind: Schema.optionalKey(
      Schema.Literals(["all", "issue", "pr"]).annotate({
        description: 'Item type: "all", "issue", or "pr".',
      }),
    ),
    state: Schema.optionalKey(
      Schema.Literals(["all", "open", "closed"]).annotate({
        description: 'State filter: "all", "open", or "closed".',
      }),
    ),
    repository: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: 'Target "owner/repo" when project has no GitHub remote.',
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
        description: "Results per page (1–100, default 20).",
      }),
    ),
    page: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based page number.",
      }),
    ),
  }),
  success: Schema.Struct({
    totalCount: Schema.Number,
    results: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["issue", "pr"]),
        number: Schema.Number,
        repository: Schema.String,
        title: Schema.String,
        state: Schema.String,
        author: Schema.NullOr(Schema.String),
        labels: Schema.Array(Schema.String),
        url: Schema.String,
        updatedAt: Schema.String,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
export const TeamGitHubToolkit = Toolkit.make(status, search);
