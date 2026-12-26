import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { Project } from "@t3tools/contracts/project";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  type TeamInferredGitHubRepository,
  type TeamProjectAssignment,
} from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";

import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";

const REPOSITORY_RESOLVE_CONCURRENCY = 6;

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

function gitHubHostFromBaseUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return normalizeGitHubHost(parsed.hostname, parsed.port);
  } catch {
    return null;
  }
}

interface ParsedGitHubRepo {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly webUrl: string;
  readonly preservesCase: boolean;
}

function cleanRepoName(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
}

function isSafeRepoSegment(segment: string): boolean {
  return segment.length > 0 && !segment.includes("/") && !/\s/.test(segment);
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

function extractGitHubRepoFromIdentity(
  identity: RepositoryIdentity | null | undefined,
  knownGitHubHosts: ReadonlySet<string>,
): ParsedGitHubRepo | null {
  if (!identity) return null;

  // Match repositoryGroupingKeyOf / TeamService.assignProject: forked checkouts prefer `origin`
  // (the team's push repository) over `upstream` so PAT guidance never tells teammates to grant
  // write access to an upstream repository they do not own.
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
      knownGitHubHosts.has(host) ||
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
      // Fall back to canonicalKey parsing below.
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

  const isGitHub =
    identity.provider === "github" ||
    host === "github.com" ||
    knownGitHubHosts.has(host.toLowerCase());
  if (!isGitHub) return null;

  const owner = identity.owner?.trim() || urlOwner || canonicalParts[1] || "";
  const name = cleanRepoName(identity.name?.trim() || urlName || canonicalParts[2] || "");
  if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(name)) return null;

  const preservesCase = Boolean(identity.owner?.trim() || urlOwner);
  const webUrl = validatedWebUrl ?? `https://${host}/${owner}/${name}`;
  return { host, owner, name, webUrl, preservesCase };
}

function extractGitHubRepoFromCanonicalKey(
  repoIdentityKey: string | null | undefined,
  knownGitHubHosts: ReadonlySet<string>,
): ParsedGitHubRepo | null {
  if (!repoIdentityKey) return null;
  const parts = repoIdentityKey
    .trim()
    .split("/")
    .filter((part) => part.length > 0);
  if (parts.length !== 3) return null;
  const host = parts[0]!.toLowerCase();
  if (host !== "github.com" && !knownGitHubHosts.has(host)) return null;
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

export const collectTeamInferredGitHubRepositories = Effect.fn("TeamGitHubRepositories.collect")(
  function* (input: {
    readonly projects: ReadonlyArray<Project>;
    readonly assignments: ReadonlyArray<TeamProjectAssignment>;
    readonly repositoryIdentityResolver?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
    readonly gitHubBaseUrls?: ReadonlyArray<string | null | undefined>;
  }): Effect.fn.Return<ReadonlyArray<TeamInferredGitHubRepository>> {
    const knownGitHubHosts = new Set<string>(["github.com"]);
    for (const raw of input.gitHubBaseUrls ?? [DEFAULT_GITHUB_API_BASE_URL]) {
      const host = gitHubHostFromBaseUrl(raw);
      if (host !== null) knownGitHubHosts.add(host);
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

    const record = (parsed: ParsedGitHubRepo | null, projectTitle: string | null) => {
      if (parsed === null) return;
      const key = `${parsed.host.toLowerCase()}/${parsed.owner.toLowerCase()}/${parsed.name.toLowerCase()}`;
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.preservesCase && parsed.preservesCase) {
          existing.owner = parsed.owner;
          existing.name = parsed.name;
          existing.webUrl = parsed.webUrl;
          existing.preservesCase = true;
        }
        if (projectTitle) existing.projectTitles.add(projectTitle);
        return;
      }
      const projectTitles = new Set<string>();
      if (projectTitle) projectTitles.add(projectTitle);
      byKey.set(key, {
        host: parsed.host,
        owner: parsed.owner,
        name: parsed.name,
        webUrl: parsed.webUrl,
        preservesCase: parsed.preservesCase,
        projectTitles,
      });
    };

    const projectById = new Map<string, Project>();
    for (const project of input.projects) {
      if (project.deletedAt !== null) continue;
      projectById.set(project.id, project);
    }

    const resolvePath = (folderPath: string) =>
      input.repositoryIdentityResolver
        ? input.repositoryIdentityResolver
            .resolve(folderPath)
            .pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed<RepositoryIdentity | null>(null);

    yield* Effect.forEach(
      [...projectById.values()],
      (project) =>
        Effect.gen(function* () {
          const rootIdentity =
            project.repositoryIdentity ?? (yield* resolvePath(project.workspaceRoot));
          record(extractGitHubRepoFromIdentity(rootIdentity, knownGitHubHosts), project.title);

          const trackedFolders = project.trackedFolders ?? [];
          if (trackedFolders.length === 0) return;
          const folderIdentities = yield* Effect.forEach(
            trackedFolders,
            (folder) => resolvePath(folder.path),
            { concurrency: REPOSITORY_RESOLVE_CONCURRENCY },
          );
          for (const identity of folderIdentities) {
            record(extractGitHubRepoFromIdentity(identity, knownGitHubHosts), project.title);
          }
        }),
      { concurrency: REPOSITORY_RESOLVE_CONCURRENCY },
    );

    for (const assignment of input.assignments) {
      const project = projectById.get(assignment.projectId);
      record(
        extractGitHubRepoFromCanonicalKey(assignment.repoIdentityKey, knownGitHubHosts),
        project?.title ?? null,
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
  },
);
