import type { TeamGitHubPatKind, TeamInferredGitHubRepository } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { ensureLocalApi } from "~/localApi";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  buildGitHubClassicTokenUrl,
  buildGitHubFineGrainedTokenUrl,
  groupInferredGitHubRepositoriesByOwner,
} from "./teamGitHubTokenHelp.logic";

type TokenGuideTab = "fine_grained" | "classic";

export function TeamGitHubTokenHelp({
  repositories,
  loading = false,
  webBaseUrl,
  tokenKindHint = null,
  audience = "member",
  onOpenChange,
  testIdPrefix = "team-github-token-help",
}: {
  readonly repositories: ReadonlyArray<TeamInferredGitHubRepository>;
  readonly loading?: boolean;
  readonly webBaseUrl: string;
  readonly tokenKindHint?: TeamGitHubPatKind | null;
  readonly audience?: "member" | "automation";
  readonly onOpenChange?: (open: boolean) => void;
  readonly testIdPrefix?: string;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<TokenGuideTab | null>(null);
  const activeTab: TokenGuideTab = selectedTab ?? tokenKindHint ?? "fine_grained";

  const ownerGroups = groupInferredGitHubRepositoriesByOwner(repositories);
  const hostGroups = new Map<string, Array<(typeof ownerGroups)[number]>>();
  for (const group of ownerGroups) {
    const hostKey = group.host.toLowerCase();
    const existing = hostGroups.get(hostKey);
    if (existing) {
      existing.push(group);
    } else {
      hostGroups.set(hostKey, [group]);
    }
  }
  const distinctHosts = [...hostGroups.keys()];
  const hasMultipleHosts = distinctHosts.length > 1;
  const multiOwnerGroups = [...hostGroups.values()].filter((groups) => groups.length > 1).flat();
  const hasMultipleOwnersOnSameHost = multiOwnerGroups.length > 0;

  const fineGrainedUrl = buildGitHubFineGrainedTokenUrl(webBaseUrl);
  const classicUrl = buildGitHubClassicTokenUrl(
    webBaseUrl,
    audience === "automation" ? "T3 Code Team Automation" : "T3 Code Team",
  );

  const { copyToClipboard: copyRepos, isCopied: reposCopied } = useCopyToClipboard({
    target: {
      target: "repository list",
      unavailableMessage: msg("Clipboard API is unavailable while copying the repository list."),
      failureMessage: msg("Failed to copy the repository list."),
    },
  });

  const formatOwnerLabel = (group: (typeof ownerGroups)[number]) =>
    hasMultipleHosts ? `${group.owner} (${group.host})` : group.owner;
  const ownerNamesText = ownerGroups.map(formatOwnerLabel).join(", ");
  const multiOwnerNamesText = multiOwnerGroups.map(formatOwnerLabel).join(", ");
  const distinctHostsText = distinctHosts.join(", ");
  const allReposCopyText = ownerGroups
    .map(
      (group) =>
        `${formatOwnerLabel(group)}: ${group.repositories.map((repo) => repo.name).join(", ")}`,
    )
    .join("\n");

  const handleToggleOpen = () => {
    const nextOpen = !open;
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  return (
    <div className="space-y-2" data-testid={testIdPrefix}>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={handleToggleOpen}
        data-testid={`${testIdPrefix}-toggle`}
      >
        {open ? (
          <ChevronDownIcon className="size-3.5" />
        ) : (
          <ChevronRightIcon className="size-3.5" />
        )}
        <HelpCircleIcon className="size-3.5" />
        {open ? (
          <T>Hide token setup guide</T>
        ) : (
          <T>How to configure a GitHub token (fine-grained or classic)</T>
        )}
      </Button>

      {open ? (
        <div
          className="space-y-3 rounded-lg border border-border/70 bg-muted/15 p-3 text-xs"
          data-testid={`${testIdPrefix}-panel`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="tablist">
              <Button
                type="button"
                size="xs"
                variant={activeTab === "fine_grained" ? "secondary" : "ghost"}
                role="tab"
                aria-selected={activeTab === "fine_grained"}
                onClick={() => setSelectedTab("fine_grained")}
                data-testid={`${testIdPrefix}-tab-fine-grained`}
              >
                <T>Fine-grained token (recommended)</T>
              </Button>
              <Button
                type="button"
                size="xs"
                variant={activeTab === "classic" ? "secondary" : "ghost"}
                role="tab"
                aria-selected={activeTab === "classic"}
                onClick={() => setSelectedTab("classic")}
                data-testid={`${testIdPrefix}-tab-classic`}
              >
                <T>Classic (legacy) token</T>
              </Button>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                void ensureLocalApi().shell.openExternal(
                  activeTab === "fine_grained" ? fineGrainedUrl : classicUrl,
                )
              }
              data-testid={`${testIdPrefix}-open-github`}
            >
              <ExternalLinkIcon />
              {activeTab === "fine_grained" ? (
                <T>Create fine-grained token</T>
              ) : (
                <T>Create classic token</T>
              )}
            </Button>
          </div>

          <div
            className="space-y-2 rounded-md border border-border/60 bg-background/60 p-2.5"
            data-testid={`${testIdPrefix}-inferred-repos`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">
                <T>Inferred from your team&apos;s projects</T>
              </p>
              {ownerGroups.length > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => copyRepos(allReposCopyText)}
                  data-testid={`${testIdPrefix}-copy-repos`}
                >
                  {reposCopied ? <CheckIcon /> : <CopyIcon />}
                  {reposCopied ? gt`Copied` : gt`Copy list`}
                </Button>
              ) : null}
            </div>

            {loading && ownerGroups.length === 0 ? (
              <p className="flex items-center gap-1.5 text-muted-foreground">
                <Spinner />
                <T>Detecting GitHub repositories from team projects…</T>
              </p>
            ) : ownerGroups.length === 0 ? (
              <p className="text-muted-foreground">
                <T>
                  No GitHub repositories were detected from your team&apos;s projects yet. Choose
                  the organization or account that owns your team&apos;s repositories and select
                  each repository your team works on.
                </T>
              </p>
            ) : (
              <div className="space-y-2">
                {hasMultipleHosts ? (
                  <div
                    className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-warning-foreground"
                    data-testid={`${testIdPrefix}-multi-host-warning`}
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    <p>
                      <T>
                        Your team&apos;s projects span multiple GitHub hosts (
                        <Var>{distinctHostsText}</Var>). Each token only authenticates against one
                        GitHub host, so configure separate credentials and the matching Enterprise
                        API URL for each host.
                      </T>
                    </p>
                  </div>
                ) : null}

                {activeTab === "fine_grained" && hasMultipleOwnersOnSameHost ? (
                  <div
                    className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-warning-foreground"
                    data-testid={`${testIdPrefix}-multi-org-warning`}
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    <div className="space-y-1">
                      <p>
                        {hasMultipleHosts ? (
                          <T>
                            Multiple GitHub organizations or accounts share a host (
                            <Var>{multiOwnerNamesText}</Var>). A fine-grained token can only target
                            one resource owner; a classic (legacy) token can cover multiple
                            organizations on the same host.
                          </T>
                        ) : (
                          <T>
                            Your team&apos;s projects span multiple GitHub organizations or accounts
                            (<Var>{multiOwnerNamesText}</Var>). A fine-grained token can only target
                            one resource owner. Use a classic (legacy) token to cover all of them
                            with one token, or pick the primary resource owner below.
                          </T>
                        )}
                      </p>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setSelectedTab("classic")}
                        data-testid={`${testIdPrefix}-switch-classic`}
                      >
                        <T>Switch to classic token guide</T>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {ownerGroups.map((group) => (
                  <div
                    key={`${group.host}/${group.owner}`}
                    className="space-y-1.5 rounded-md border border-border/50 bg-muted/20 px-2.5 py-2"
                    data-testid={`${testIdPrefix}-owner-group`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">
                        <T>Resource owner:</T>
                      </span>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono font-medium text-foreground">
                        {group.owner}
                      </code>
                      {hasMultipleHosts || group.host !== "github.com" ? (
                        <Badge variant="outline" size="sm">
                          {group.host}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">
                        <T>Repositories:</T>
                      </span>
                      {group.repositories.map((repo) => (
                        <code
                          key={repo.fullName}
                          className="rounded bg-background px-1.5 py-0.5 font-mono text-foreground"
                        >
                          {repo.name}
                          {repo.projectTitles.length > 0 ? (
                            <span className="ml-1 font-sans text-2xs text-muted-foreground">
                              ({repo.projectTitles.join(", ")})
                            </span>
                          ) : null}
                        </code>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {activeTab === "fine_grained" ? (
            <div className="space-y-2 text-muted-foreground">
              <p className="font-medium text-foreground">
                <T>Fine-grained personal access token settings</T>
              </p>
              <ol className="list-decimal space-y-1 pl-4">
                <li>
                  <T>
                    Set <strong>Resource owner</strong> to the organization or account listed above
                    (if an organization requires approval, an org admin may need to approve the
                    token).
                  </T>
                </li>
                <li>
                  <T>
                    Under <strong>Repository access</strong>, select{" "}
                    <strong>Only select repositories</strong> and pick the repositories listed
                    above.
                  </T>
                </li>
                <li>
                  <T>
                    Under <strong>Repository permissions</strong>, grant:
                  </T>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    <li>
                      <T>
                        <strong>Contents</strong>: Read and write (clone, fetch, push commits and
                        branches)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Pull requests</strong>: Read and write (create, review, comment, and
                        merge PRs)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Issues</strong>: Read and write (read and update issues)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Checks</strong>: Read-only (read pull request check runs and CI
                        status)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Commit statuses</strong>: Read-only (read external CI commit
                        statuses)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Actions</strong>: Read-only (read workflow runs and CI logs)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Workflows</strong>: Read and write (optional, only if pushing
                        changes under <code>.github/workflows</code>)
                      </T>
                    </li>
                    <li>
                      <T>
                        <strong>Metadata</strong>: Read-only (selected automatically)
                      </T>
                    </li>
                  </ul>
                </li>
                <li>
                  <T>
                    Under <strong>Account permissions</strong> (optional), set{" "}
                    <strong>Email addresses</strong> to Read-only so T3 Code can auto-fill your
                    verified git commit email.
                  </T>
                </li>
              </ol>
            </div>
          ) : (
            <div className="space-y-2 text-muted-foreground">
              <p className="font-medium text-foreground">
                <T>Classic (legacy) personal access token settings</T>
              </p>
              <p>
                <T>
                  Classic tokens (<code>ghp_…</code> or legacy 40-character tokens) work across
                  multiple GitHub organizations in a single token and on older GitHub Enterprise
                  servers.
                </T>
              </p>
              <ul className="list-disc space-y-1 pl-4">
                <li>
                  <T>
                    <code>repo</code>: required for private repositories, pushing branches, pull
                    requests, and issues (use <code>public_repo</code> if all team repositories are
                    public).
                  </T>
                </li>
                <li>
                  <T>
                    <code>workflow</code>: optional, only needed when pushing edits to{" "}
                    <code>.github/workflows</code>.
                  </T>
                </li>
                <li>
                  <T>
                    <code>read:org</code> and <code>user:email</code>: optional, for organization
                    metadata and auto-filling your verified git commit email.
                  </T>
                </li>
                <li>
                  {ownerGroups.length > 0 ? (
                    <T>
                      If <Var>{ownerNamesText}</Var> enforces SAML SSO, click{" "}
                      <strong>Configure SSO → Authorize</strong> next to the token on GitHub after
                      generating it.
                    </T>
                  ) : (
                    <T>
                      If your organization enforces SAML SSO, click{" "}
                      <strong>Configure SSO → Authorize</strong> next to the token on GitHub after
                      generating it.
                    </T>
                  )}
                </li>
              </ul>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
