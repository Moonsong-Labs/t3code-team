import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  DEFAULT_GITHUB_WEB_BASE_URL,
  type TeamAutomationGitHubIdentity,
  type TeamGitHubIdentity,
  type TeamInferredGitHubRepository,
  type TeamProjectAssignment,
} from "@t3tools/contracts/team";

export interface TeamGitHubRepositoryOwnerGroup {
  readonly host: string;
  readonly owner: string;
  readonly repositories: ReadonlyArray<TeamInferredGitHubRepository>;
}

export interface ClientProjectSummaryForGitHubHelp {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

function cleanRepoName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
}

function isSafeRepoSegment(segment: string): boolean {
  return segment.length > 0 && !segment.includes("/") && !/\s/.test(segment);
}

function hasMixedCase(value: string): boolean {
  return value !== value.toLowerCase();
}

function normalizeGitHubHost(hostname: string, port: string): string {
  const lower = hostname.toLowerCase();
  let normalizedHostname = lower;
  if (lower === "api.github.com" || lower === "github.com") {
    normalizedHostname = "github.com";
  } else {
    const gheCloudApiMatch = /^api\.(.+\.ghe\.com)$/.exec(lower);
    if (gheCloudApiMatch?.[1]) {
      normalizedHostname = gheCloudApiMatch[1];
    }
  }
  return port ? `${normalizedHostname}:${port}` : normalizedHostname;
}

function gitHubHostFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return normalizeGitHubHost(parsed.hostname, parsed.port);
  } catch {
    return null;
  }
}

function webOriginFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return `${parsed.protocol}//${normalizeGitHubHost(parsed.hostname, parsed.port)}`;
  } catch {
    return null;
  }
}

function configuredWebOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function matchesConfiguredGitHubAppHost(
  apiUrl: string,
  githubAppApiBaseUrl: string | null | undefined,
  githubAppWebBaseUrl: string | null | undefined,
): boolean {
  const apiHost = gitHubHostFromUrl(apiUrl);
  if (apiHost === null) return false;
  const appApiHost = gitHubHostFromUrl(githubAppApiBaseUrl);
  if (appApiHost !== null && appApiHost === apiHost) return true;
  const appWebHost = gitHubHostFromUrl(githubAppWebBaseUrl);
  return appWebHost !== null && appWebHost === apiHost;
}

export function resolveGitHubWebBaseUrl(input: {
  readonly explicitApiBaseUrl?: string | null | undefined;
  readonly savedApiBaseUrl?: string | null | undefined;
  readonly githubAppApiBaseUrl?: string | null | undefined;
  readonly githubAppWebBaseUrl?: string | null | undefined;
  readonly inferredRepositories?: ReadonlyArray<TeamInferredGitHubRepository> | undefined;
}): string {
  const appWebOrigin = configuredWebOrigin(input.githubAppWebBaseUrl);

  const explicitApi = input.explicitApiBaseUrl?.trim();
  if (explicitApi) {
    const explicitWeb = webOriginFromUrl(explicitApi);
    if (explicitWeb !== null) {
      if (
        appWebOrigin !== null &&
        matchesConfiguredGitHubAppHost(
          explicitApi,
          input.githubAppApiBaseUrl,
          input.githubAppWebBaseUrl,
        )
      ) {
        return appWebOrigin;
      }
      return explicitWeb;
    }
  }

  const savedApi = input.savedApiBaseUrl?.trim();
  if (savedApi) {
    const savedHost = gitHubHostFromUrl(savedApi);
    if (savedHost !== null) {
      if (
        appWebOrigin !== null &&
        matchesConfiguredGitHubAppHost(
          savedApi,
          input.githubAppApiBaseUrl,
          input.githubAppWebBaseUrl,
        )
      ) {
        return appWebOrigin;
      }
      if (savedHost !== "github.com") {
        return webOriginFromUrl(savedApi) ?? `https://${savedHost}`;
      }
    }
  }

  if (appWebOrigin !== null) {
    return appWebOrigin;
  }

  const hosts = new Set((input.inferredRepositories ?? []).map((repo) => repo.host.toLowerCase()));
  if (hosts.size === 1) {
    const [onlyHost] = hosts;
    if (onlyHost && onlyHost !== "github.com") {
      return `https://${onlyHost}`;
    }
  }
  return DEFAULT_GITHUB_WEB_BASE_URL;
}

export function buildGitHubFineGrainedTokenUrl(webBaseUrl: string): string {
  const base = webBaseUrl.replace(/\/+$/, "");
  return `${base}/settings/personal-access-tokens/new`;
}

export function buildGitHubClassicTokenUrl(webBaseUrl: string, description: string): string {
  const base = webBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    scopes: "repo,read:org,user:email",
    description,
  });
  return `${base}/settings/tokens/new?${params.toString()}`;
}

export function hasClassicPatRepoScope(
  identity:
    | Pick<TeamGitHubIdentity, "authMethod" | "patKind" | "tokenScopes">
    | Pick<TeamAutomationGitHubIdentity, "authMethod" | "patKind" | "tokenScopes">
    | null
    | undefined,
): boolean {
  if (!identity || identity.authMethod !== "pat" || identity.patKind !== "classic") return true;
  if (identity.tokenScopes === undefined || identity.tokenScopes === null) return true;
  return identity.tokenScopes.includes("repo") || identity.tokenScopes.includes("public_repo");
}

function primaryHostFromIdentity(identity: RepositoryIdentity): string | null {
  if (identity.webUrl) {
    try {
      const parsed = new URL(identity.webUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.host.toLowerCase();
      }
    } catch {
      // Fall through to canonicalKey.
    }
  }
  const canonicalParts = identity.canonicalKey
    .trim()
    .split("/")
    .filter((part) => part.length > 0);
  return canonicalParts.length >= 3 ? canonicalParts[0]!.toLowerCase() : null;
}

function extractClientRepoFromIdentity(
  identity: RepositoryIdentity | null | undefined,
  knownHosts: ReadonlySet<string>,
): {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly webUrl: string;
  readonly preservesCase: boolean;
} | null {
  if (!identity) return null;

  if (identity.origin) {
    const originParts = identity.origin.canonicalKey
      .trim()
      .split("/")
      .filter((part) => part.length > 0);
    if (originParts.length !== 3) return null;
    const host = originParts[0]!.toLowerCase();
    const primaryHost = primaryHostFromIdentity(identity);
    const isGitHub =
      host === "github.com" ||
      knownHosts.has(host) ||
      (identity.provider === "github" && primaryHost === host);
    if (!isGitHub) return null;

    let displayOwner: string | null = null;
    let displayName: string | null = null;
    if (identity.origin.displayName) {
      const displayParts = identity.origin.displayName
        .trim()
        .split("/")
        .filter((part) => part.length > 0);
      if (
        displayParts.length === 2 &&
        displayParts[0]!.toLowerCase() === originParts[1]!.toLowerCase() &&
        cleanRepoName(displayParts[1]!).toLowerCase() ===
          cleanRepoName(originParts[2]!).toLowerCase()
      ) {
        displayOwner = displayParts[0]!;
        displayName = cleanRepoName(displayParts[1]!);
      }
    }

    const owner = displayOwner ?? originParts[1]!.trim();
    const name = displayName ?? cleanRepoName(originParts[2]!);
    if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(name)) return null;
    return {
      host,
      owner,
      name,
      webUrl: `https://${host}/${owner}/${name}`,
      preservesCase: displayOwner !== null && displayName !== null,
    };
  }

  let host: string | null = null;
  let urlOwner: string | null = null;
  let urlName: string | null = null;
  let validatedWebUrl: string | null = null;
  if (identity.webUrl) {
    try {
      const parsed = new URL(identity.webUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        host = parsed.host.toLowerCase();
        validatedWebUrl = parsed.toString().replace(/\/+$/, "");
        const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
        if (parts.length === 2 && parts[0] && parts[1]) {
          urlOwner = parts[0];
          urlName = cleanRepoName(parts[1]);
        }
      }
    } catch {
      // Fall back to canonicalKey below.
    }
  }
  const canonicalParts = identity.canonicalKey
    .trim()
    .split("/")
    .filter((part) => part.length > 0);
  if (host === null && canonicalParts.length >= 3) {
    host = canonicalParts[0]!.toLowerCase();
  }
  if (host === null) return null;
  const isGitHub = identity.provider === "github" || host === "github.com" || knownHosts.has(host);
  if (!isGitHub) return null;
  const owner = identity.owner?.trim() || urlOwner || canonicalParts[1] || "";
  const name = cleanRepoName(identity.name?.trim() || urlName || canonicalParts[2] || "");
  if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(name)) return null;
  return {
    host,
    owner,
    name,
    webUrl: validatedWebUrl ?? `https://${host}/${owner}/${name}`,
    preservesCase: Boolean(identity.owner?.trim() || urlOwner),
  };
}

function extractClientRepoFromCanonicalKey(
  repoIdentityKey: string | null | undefined,
  knownHosts: ReadonlySet<string>,
): {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly webUrl: string;
  readonly preservesCase: boolean;
} | null {
  if (!repoIdentityKey) return null;
  const parts = repoIdentityKey
    .trim()
    .split("/")
    .filter((part) => part.length > 0);
  if (parts.length !== 3) return null;
  const host = parts[0]!.toLowerCase();
  if (host !== "github.com" && !knownHosts.has(host)) return null;
  const owner = parts[1]!.trim();
  const name = cleanRepoName(parts[2]!);
  if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(name)) return null;
  return {
    host,
    owner,
    name,
    webUrl: `https://${host}/${owner}/${name}`,
    preservesCase: false,
  };
}

/**
 * Merges server-inferred GitHub repositories (which include multi-repo trackedFolders on the Team
 * Server) with client-visible project metadata and team project assignments (covering local
 * checkouts and providing instant data before the RPC finishes).
 */
export function mergeInferredGitHubRepositories(input: {
  readonly serverRepositories: ReadonlyArray<TeamInferredGitHubRepository>;
  readonly environmentId: EnvironmentId;
  readonly teamType?: "personal" | "professional" | undefined;
  readonly projects: ReadonlyArray<ClientProjectSummaryForGitHubHelp>;
  readonly assignments: ReadonlyArray<TeamProjectAssignment>;
  readonly gitHubBaseUrls?: ReadonlyArray<string | null | undefined>;
}): ReadonlyArray<TeamInferredGitHubRepository> {
  const knownHosts = new Set<string>(["github.com"]);
  for (const raw of input.gitHubBaseUrls ?? []) {
    const host = gitHubHostFromUrl(raw);
    if (host !== null) knownHosts.add(host);
  }

  const byKey = new Map<
    string,
    {
      host: string;
      owner: string;
      name: string;
      webUrl: string;
      preservesCase: boolean;
      projectTitles: Set<string>;
    }
  >();

  const upsert = (
    repo: {
      readonly host: string;
      readonly owner: string;
      readonly name: string;
      readonly webUrl: string;
      readonly preservesCase: boolean;
    } | null,
    projectTitles: ReadonlyArray<string>,
  ) => {
    if (repo === null) return;
    const key = `${repo.host.toLowerCase()}/${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      const upgradesCase =
        (!existing.preservesCase && repo.preservesCase) ||
        (!hasMixedCase(existing.owner) && hasMixedCase(repo.owner)) ||
        (!hasMixedCase(existing.name) && hasMixedCase(repo.name));
      if (upgradesCase) {
        existing.owner = hasMixedCase(repo.owner) ? repo.owner : existing.owner;
        existing.name = hasMixedCase(repo.name) ? repo.name : existing.name;
        existing.webUrl = repo.webUrl;
        existing.preservesCase = existing.preservesCase || repo.preservesCase;
      }
      for (const title of projectTitles) {
        if (title.trim()) existing.projectTitles.add(title.trim());
      }
      return;
    }
    byKey.set(key, {
      host: repo.host,
      owner: repo.owner,
      name: repo.name,
      webUrl: repo.webUrl,
      preservesCase: repo.preservesCase,
      projectTitles: new Set(projectTitles.filter((title) => title.trim().length > 0)),
    });
  };

  for (const repo of input.serverRepositories) {
    upsert(
      {
        ...repo,
        preservesCase: hasMixedCase(repo.owner) || hasMixedCase(repo.name),
      },
      repo.projectTitles,
    );
  }

  const assignedProjectIds = new Set(input.assignments.map((assignment) => assignment.projectId));
  const assignedRepoKeys = new Set(
    input.assignments
      .map((assignment) => assignment.repoIdentityKey?.toLowerCase())
      .filter((key): key is string => Boolean(key)),
  );
  const projectTitleById = new Map<string, string>();
  for (const project of input.projects) {
    if (project.environmentId === input.environmentId) {
      projectTitleById.set(project.id, project.title);
    }
    const repoKey =
      project.repositoryIdentity?.origin?.canonicalKey?.toLowerCase() ??
      project.repositoryIdentity?.canonicalKey?.toLowerCase() ??
      null;
    const belongsToTeam =
      (project.environmentId === input.environmentId &&
        (input.teamType === "professional" || assignedProjectIds.has(project.id))) ||
      assignedProjectIds.has(project.id) ||
      (repoKey !== null && assignedRepoKeys.has(repoKey));
    if (!belongsToTeam) continue;
    upsert(extractClientRepoFromIdentity(project.repositoryIdentity, knownHosts), [project.title]);
  }

  for (const assignment of input.assignments) {
    const title = projectTitleById.get(assignment.projectId);
    upsert(
      extractClientRepoFromCanonicalKey(assignment.repoIdentityKey, knownHosts),
      title ? [title] : [],
    );
  }

  return [...byKey.values()]
    .map((entry): TeamInferredGitHubRepository => ({
      host: entry.host,
      owner: entry.owner,
      name: entry.name,
      fullName: `${entry.owner}/${entry.name}`,
      webUrl: entry.webUrl,
      projectTitles: [...entry.projectTitles].toSorted((a, b) => a.localeCompare(b)),
    }))
    .toSorted(
      (a, b) =>
        a.host.localeCompare(b.host) ||
        a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
}

export function groupInferredGitHubRepositoriesByOwner(
  repositories: ReadonlyArray<TeamInferredGitHubRepository>,
): ReadonlyArray<TeamGitHubRepositoryOwnerGroup> {
  const byOwner = new Map<
    string,
    {
      readonly host: string;
      owner: string;
      readonly repositories: Array<TeamInferredGitHubRepository>;
    }
  >();
  for (const repo of repositories) {
    const key = `${repo.host.toLowerCase()}/${repo.owner.toLowerCase()}`;
    const existing = byOwner.get(key);
    if (existing) {
      if (!hasMixedCase(existing.owner) && hasMixedCase(repo.owner)) {
        existing.owner = repo.owner;
      }
      existing.repositories.push(repo);
    } else {
      byOwner.set(key, { host: repo.host, owner: repo.owner, repositories: [repo] });
    }
  }
  return [...byOwner.values()].toSorted(
    (a, b) =>
      a.host.localeCompare(b.host) || a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()),
  );
}

export function summarizeInferredGitHubRepositoryHosts(
  ownerGroups: ReadonlyArray<TeamGitHubRepositoryOwnerGroup>,
): {
  readonly distinctHosts: ReadonlyArray<string>;
  readonly hasMultipleHosts: boolean;
  readonly multiOwnerGroups: ReadonlyArray<TeamGitHubRepositoryOwnerGroup>;
  readonly hasMultipleOwnersOnSameHost: boolean;
} {
  const hostGroups = new Map<string, Array<TeamGitHubRepositoryOwnerGroup>>();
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
  const multiOwnerGroups = [...hostGroups.values()].filter((groups) => groups.length > 1).flat();
  return {
    distinctHosts,
    hasMultipleHosts: distinctHosts.length > 1,
    multiOwnerGroups,
    hasMultipleOwnersOnSameHost: multiOwnerGroups.length > 0,
  };
}
