export const DEFAULT_GITHUB_PREPROMPT = {
  name: "GitHub access via T3 Code tools",
  providerDriver: "*" as const,
  injectionScope: "thread" as const,
  enabled: true,
  content: `In this shared team workspace, T3 Code manages GitHub authentication per member. Never run gh auth login or rely on ambient GH_TOKEN. Use T3 Code MCP tools for GitHub interactions rather than gh CLI or raw curl against GitHub APIs: github_status to check the active identity and capabilities; github_search to search issues and pull requests; list_issues, read_issue, create_issue, comment_on_issue, set_issue_state (pass explicit repository "owner/repo" when the workspace has no GitHub remote); and pull_request_*, ci_logs, ci_rerun when the project has a GitHub remote. Standard git push, git fetch, and git pull over HTTPS authenticate automatically per turn using the active member's credentials.`,
};
