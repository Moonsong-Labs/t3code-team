import {
  classifyGitHubPatKind,
  EnvironmentId,
  ProjectId,
  TeamId,
  TeamMemberId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGitHubClassicTokenUrl,
  buildGitHubFineGrainedTokenUrl,
  groupInferredGitHubRepositoriesByOwner,
  hasClassicPatRepoScope,
  mergeInferredGitHubRepositories,
  resolveGitHubWebBaseUrl,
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
          owner: "Moonsong-Labs",
          name: "docs",
          fullName: "Moonsong-Labs/docs",
          webUrl: "https://github.com/Moonsong-Labs/docs",
          projectTitles: ["Workspace"],
        },
      ],
      environmentId: envId,
      teamType: "professional",
      projects: [],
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
    expect(groups[0]?.repositories.map((repo) => repo.name)).toEqual(["docs", "t3code-team"]);
    expect(groups[1]?.owner).toBe("partner-org");
    expect(groups[1]?.repositories.map((repo) => repo.name)).toEqual(["sdk"]);
  });

  it("checks classic PAT repo scopes and builds GitHub token creation URLs", () => {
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

    const gheWeb = resolveGitHubWebBaseUrl({ apiBaseUrl: "https://ghe.acme.corp/api/v3" });
    expect(gheWeb).toBe("https://ghe.acme.corp");
    expect(buildGitHubFineGrainedTokenUrl(gheWeb)).toBe(
      "https://ghe.acme.corp/settings/personal-access-tokens/new",
    );
    expect(buildGitHubClassicTokenUrl("https://github.com", "T3 Code Team")).toBe(
      "https://github.com/settings/tokens/new?scopes=repo%2Cread%3Aorg%2Cuser%3Aemail&description=T3+Code+Team",
    );
  });
});
