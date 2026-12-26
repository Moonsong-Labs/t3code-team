import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { classifyGitHubPatKind, TeamId, TeamMemberId } from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGitHubClassicTokenUrl,
  buildGitHubFineGrainedTokenUrl,
  groupInferredGitHubRepositoriesByOwner,
  hasClassicPatRepoScope,
  mergeInferredGitHubRepositories,
  resolveGitHubWebBaseUrl,
  summarizeInferredGitHubRepositoryHosts,
} from "./teamGitHubTokenHelp.logic";

describe("teamGitHubTokenHelp.logic", () => {
  it("classifies fine-grained, classic ghp_, and legacy 40-char hex GitHub tokens", () => {
    expect(classifyGitHubPatKind("github_pat_11ABC_example")).toBe("fine_grained");
    expect(classifyGitHubPatKind("ghp_example123456")).toBe("classic");
    expect(classifyGitHubPatKind("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678")).toBe("classic");
    expect(classifyGitHubPatKind("not-a-known-token")).toBeNull();
  });

  it("merges server-inferred multi-repo projects with client assignments and groups by owner", () => {
    const envId = EnvironmentId.make("env-team");
    const merged = mergeInferredGitHubRepositories({
      serverRepositories: [
        {
          host: "github.com",
          owner: "Moonsong-Labs",
          name: "t3code-team",
          fullName: "Moonsong-Labs/t3code-team",
          webUrl: "https://github.com/Moonsong-Labs/t3code-team",
          projectTitles: ["Workspace"],
        },
        {
          host: "github.com",
          owner: "moonsong-labs",
          name: "docs",
          fullName: "moonsong-labs/docs",
          webUrl: "https://github.com/moonsong-labs/docs",
          projectTitles: ["Workspace"],
        },
      ],
      environmentId: envId,
      teamType: "professional",
      projects: [
        {
          id: ProjectId.make("proj-docs"),
          environmentId: envId,
          title: "Docs",
          repositoryIdentity: {
            canonicalKey: "github.com/moonsong-labs/docs",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/Moonsong-Labs/Docs.git",
            },
            webUrl: "javascript:alert(1)",
            provider: SourceControlProviderKind.make("github"),
            owner: "Moonsong-Labs",
            name: "Docs",
          },
        },
      ],
      assignments: [
        {
          projectId: ProjectId.make("proj-1"),
          teamId: TeamId.make("team-1"),
          defaultViewId: null,
          repoIdentityKey: "github.com/moonsong-labs/t3code-team",
          assignedByMemberId: TeamMemberId.make("member-1"),
          createdAt: "2026-12-09T10:00:00.000Z",
          updatedAt: "2026-12-09T10:00:00.000Z",
        },
        {
          projectId: ProjectId.make("proj-2"),
          teamId: TeamId.make("team-1"),
          defaultViewId: null,
          repoIdentityKey: "github.com/partner-org/sdk",
          assignedByMemberId: TeamMemberId.make("member-1"),
          createdAt: "2026-12-09T10:00:00.000Z",
          updatedAt: "2026-12-09T10:00:00.000Z",
        },
      ],
    });

    const groups = groupInferredGitHubRepositoriesByOwner(merged);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.owner).toBe("Moonsong-Labs");
    expect(groups[0]?.repositories.map((repo) => repo.name)).toEqual(["Docs", "t3code-team"]);
    expect(groups[0]?.repositories[0]?.webUrl).toBe("https://github.com/Moonsong-Labs/Docs");
    expect(groups[1]?.owner).toBe("partner-org");
    expect(groups[1]?.repositories.map((repo) => repo.name)).toEqual(["sdk"]);
  });

  it("prefers repositoryIdentity.origin on forked checkouts instead of reporting the upstream repo", () => {
    const envId = EnvironmentId.make("env-team");
    const merged = mergeInferredGitHubRepositories({
      serverRepositories: [],
      environmentId: envId,
      teamType: "professional",
      projects: [
        {
          id: ProjectId.make("proj-fork"),
          environmentId: envId,
          title: "T3 Code Team",
          repositoryIdentity: {
            canonicalKey: "github.com/pingdotgg/t3code",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/pingdotgg/t3code.git",
            },
            webUrl: "https://github.com/pingdotgg/t3code",
            provider: SourceControlProviderKind.make("github"),
            owner: "pingdotgg",
            name: "t3code",
            origin: {
              canonicalKey: "github.com/moonsong-labs/t3code-team",
              remoteUrl: "git@github.com:Moonsong-Labs/t3code-team.git",
              displayName: "Moonsong-Labs/t3code-team",
            },
          },
        },
      ],
      assignments: [
        {
          projectId: ProjectId.make("proj-fork"),
          teamId: TeamId.make("team-1"),
          defaultViewId: null,
          repoIdentityKey: "github.com/moonsong-labs/t3code-team",
          assignedByMemberId: TeamMemberId.make("member-1"),
          createdAt: "2026-12-09T10:00:00.000Z",
          updatedAt: "2026-12-09T10:00:00.000Z",
        },
      ],
    });

    expect(merged).toEqual([
      {
        host: "github.com",
        owner: "Moonsong-Labs",
        name: "t3code-team",
        fullName: "Moonsong-Labs/t3code-team",
        webUrl: "https://github.com/Moonsong-Labs/t3code-team",
        projectTitles: ["T3 Code Team"],
      },
    ]);
  });

  it("checks classic PAT repo scopes and builds GitHub token creation URLs including Enterprise Cloud", () => {
    expect(
      hasClassicPatRepoScope({ authMethod: "pat", patKind: "classic", tokenScopes: ["repo"] }),
    ).toBe(true);
    expect(
      hasClassicPatRepoScope({
        authMethod: "pat",
        patKind: "classic",
        tokenScopes: ["public_repo"],
      }),
    ).toBe(true);
    expect(
      hasClassicPatRepoScope({
        authMethod: "pat",
        patKind: "classic",
        tokenScopes: ["read:user"],
      }),
    ).toBe(false);
    expect(
      hasClassicPatRepoScope({
        authMethod: "pat",
        patKind: "fine_grained",
        tokenScopes: null,
      }),
    ).toBe(true);

    const gheWeb = resolveGitHubWebBaseUrl({ explicitApiBaseUrl: "https://ghe.acme.corp/api/v3" });
    expect(gheWeb).toBe("https://ghe.acme.corp");
    expect(buildGitHubFineGrainedTokenUrl(gheWeb)).toBe(
      "https://ghe.acme.corp/settings/personal-access-tokens/new",
    );
    expect(
      resolveGitHubWebBaseUrl({
        savedApiBaseUrl: "https://api.acme.ghe.com",
      }),
    ).toBe("https://acme.ghe.com");
    expect(
      resolveGitHubWebBaseUrl({
        savedApiBaseUrl: "https://api.github.internal.corp",
        githubAppApiBaseUrl: "https://api.github.internal.corp",
        githubAppWebBaseUrl: "https://github.internal.corp",
      }),
    ).toBe("https://github.internal.corp");
    expect(
      resolveGitHubWebBaseUrl({
        explicitApiBaseUrl: "https://api.github.com",
        githubAppApiBaseUrl: "https://ghe.acme.corp/api/v3",
        githubAppWebBaseUrl: "https://ghe.acme.corp",
      }),
    ).toBe("https://github.com");
    expect(buildGitHubClassicTokenUrl("https://github.com", "T3 Code Team")).toBe(
      "https://github.com/settings/tokens/new?scopes=repo%2Cread%3Aorg%2Cuser%3Aemail&description=T3+Code+Team",
    );
  });

  it("distinguishes multi-host repositories from multi-org repositories on the same host", () => {
    const multiHostGroups = groupInferredGitHubRepositoriesByOwner([
      {
        host: "github.com",
        owner: "acme",
        name: "public-sdk",
        fullName: "acme/public-sdk",
        webUrl: "https://github.com/acme/public-sdk",
        projectTitles: ["Public SDK"],
      },
      {
        host: "ghe.acme.corp",
        owner: "acme",
        name: "internal-api",
        fullName: "acme/internal-api",
        webUrl: "https://ghe.acme.corp/acme/internal-api",
        projectTitles: ["Internal API"],
      },
    ]);
    const multiHostSummary = summarizeInferredGitHubRepositoryHosts(multiHostGroups);
    expect(multiHostSummary.hasMultipleHosts).toBe(true);
    expect(multiHostSummary.hasMultipleOwnersOnSameHost).toBe(false);
    expect(multiHostSummary.distinctHosts).toEqual(["ghe.acme.corp", "github.com"]);

    const multiOrgGroups = groupInferredGitHubRepositoriesByOwner([
      {
        host: "github.com",
        owner: "Moonsong-Labs",
        name: "t3code-team",
        fullName: "Moonsong-Labs/t3code-team",
        webUrl: "https://github.com/Moonsong-Labs/t3code-team",
        projectTitles: ["T3 Code"],
      },
      {
        host: "github.com",
        owner: "Partner-Org",
        name: "sdk",
        fullName: "Partner-Org/sdk",
        webUrl: "https://github.com/Partner-Org/sdk",
        projectTitles: ["SDK"],
      },
    ]);
    const multiOrgSummary = summarizeInferredGitHubRepositoryHosts(multiOrgGroups);
    expect(multiOrgSummary.hasMultipleHosts).toBe(false);
    expect(multiOrgSummary.hasMultipleOwnersOnSameHost).toBe(true);
    expect(multiOrgSummary.multiOwnerGroups.map((group) => group.owner)).toEqual([
      "Moonsong-Labs",
      "Partner-Org",
    ]);
  });
});
