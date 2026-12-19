export interface TeamGitHubCapabilityBlockInput {
  readonly actorLabel: string;
  readonly automation?: boolean;
  readonly connected: boolean;
  readonly host: string | null;
  readonly login: string | null;
  readonly authMethod: string | null;
  readonly needsReconnect: boolean;
  readonly projectRepository: string | null;
  readonly ghCliInstalled: boolean;
  readonly hasPullRequestTools: boolean;
}

function formatAuthMethod(authMethod: string | null): string {
  switch (authMethod) {
    case "pat":
      return "PAT";
    case "oauth":
      return "OAuth";
    case "github_app":
      return "GitHub App";
    default:
      return authMethod === null ? "token" : sanitizeInline(authMethod) || "token";
  }
}

function sanitizeInline(value: string): string {
  return value.replaceAll(/[\r\n`<>]+/g, " ").trim();
}

const BASE_GITHUB_MCP_TOOLS = [
  "github_status",
  "github_search",
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
] as const;

const FORGE_PULL_REQUEST_MCP_TOOLS = [
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
] as const;

/**
 * Compact per-turn GitHub summary for team workspaces so agents know the acting
 * member's auth, git broker, project repo, `gh` CLI availability, and registered
 * MCP tools immediately without exploratory shell or `tool_search` turns.
 */
export function formatTeamGitHubCapabilityBlock(input: TeamGitHubCapabilityBlockInput): string {
  const actorLabel = sanitizeInline(input.actorLabel) || "team";
  const authLine = input.connected
    ? `- Auth: connected to ${sanitizeInline(input.host ?? "github.com")} as \`${sanitizeInline(input.login ?? "unknown")}\` (${formatAuthMethod(input.authMethod)}).`
    : input.needsReconnect
      ? "- Auth: disconnected. GitHub reconnect required in Settings → Teams → Providers & GitHub."
      : "- Auth: not connected. Connect GitHub in Settings → Teams → Providers & GitHub.";

  const gitLine = input.connected
    ? "- Git: HTTPS credentials and `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL` are injected automatically by T3's git broker. Use standard `git` commands over HTTPS; do not look for `git config user.name` or tokens."
    : "- Git: no GitHub credentials are active for this turn. Do not run `gh auth login` or rely on ambient `GH_TOKEN`.";

  const repoLine =
    input.projectRepository !== null
      ? `- Project repo: \`${sanitizeInline(input.projectRepository)}\`.`
      : '- Project repo: none (local checkout has no GitHub remote; pass explicit `repository` ("owner/repo") where supported).';

  const cliLine = input.ghCliInstalled
    ? input.connected
      ? "- CLI: `gh` is available and pre-authenticated via T3 wrapper (do not run `gh auth login`)."
      : "- CLI: `gh` is installed on this host, but no GitHub credentials are connected for this turn."
    : input.connected
      ? "- CLI: `gh` is NOT installed on this host (only `gh api` works via T3 wrapper; prefer T3 MCP tools)."
      : "- CLI: `gh` is NOT installed on this host.";

  const tools = input.hasPullRequestTools
    ? [...BASE_GITHUB_MCP_TOOLS, ...FORGE_PULL_REQUEST_MCP_TOOLS]
    : [...BASE_GITHUB_MCP_TOOLS];
  const toolsLine = `- MCP tools available: ${tools.map((name) => `\`${name}\``).join(", ")}.`;

  if (input.automation) {
    return [
      `## GitHub (${actorLabel})`,
      input.connected ? authLine : "- No automation GitHub account is available for this turn.",
      "- Use authorized MCP tools for GitHub. Shell git and gh have no access to the automation credential.",
      repoLine,
      toolsLine,
    ].join("\n");
  }
  return [`## GitHub (${actorLabel})`, authLine, gitLine, repoLine, cliLine, toolsLine].join("\n");
}
