import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { EnvironmentId, TeamId, TeamMemberId, TeamPseudo } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { TeamGitHubSettingsSection } from "./TeamGitHubSettingsSection";
import { isTeamGitHubShareEnabled, setTeamGitHubShareEnabled } from "./TeamGitHubShareCoordinator";

const permission = Atom.make(true);
const mocks = vi.hoisted(() => ({
  clear: vi.fn(),
  disconnect: vi.fn(),
  listGitHubRepositories: vi.fn(),
}));
vi.mock(import("~/env"), () => ({ isElectron: true }));
vi.mock(import("~/state/environments"), () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
  usePrimaryEnvironment: () => null,
}));
vi.mock(import("./confirmTeamDestructiveAction"), () => ({
  confirmTeamDestructiveAction: async () => true,
}));
vi.mock(import("~/state/team"), () => ({
  useTeamStatesByEnvironment: (() => new Map()) as never,
  teamEnvironment: Object.fromEntries(
    [
      "saveLocalGitHubShare",
      "clearLocalGitHubShare",
      "connectMyGitHub",
      "disconnectMyGitHub",
      "setAutomationGitHub",
      "clearAutomationGitHub",
      "setGitHubAppConfig",
      "clearGitHubAppConfig",
      "startGitHubOAuth",
      "completeGitHubOAuth",
      "startGitHubDeviceFlow",
      "pollGitHubDeviceFlow",
      "cancelGitHubDeviceFlow",
      "listGitHubRepositories",
    ].map((name) => [
      name,
      {
        run:
          name === "clearLocalGitHubShare"
            ? mocks.clear
            : name === "listGitHubRepositories"
              ? mocks.listGitHubRepositories
              : mocks.disconnect,
        permissionAtom: () => permission,
      },
    ]),
  ) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { run: unknown }) => command.run) as never,
}));

describe("desktop GitHub disconnect", () => {
  it("revokes the live share even when local cleanup fails and keeps auto-share disabled", async () => {
    mocks.clear.mockReset().mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Local backend unavailable")),
    });
    mocks.disconnect.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
    mocks.listGitHubRepositories
      .mockReset()
      .mockResolvedValue({ _tag: "Success", value: { repositories: [] } });
    setTeamGitHubShareEnabled("team", true);
    const member = {
      id: TeamMemberId.make("alice"),
      teamId: TeamId.make("team"),
      pseudo: TeamPseudo.make("alice"),
      role: "regular" as const,
      status: "active" as const,
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    };
    await using screen = await render(
      <TeamGitHubSettingsSection
        memberOnly
        singleAccountMode
        teamId="team"
        environmentId={EnvironmentId.make("shared")}
        serverBaseUrl="https://team.example"
        currentMember={member}
        memberById={new Map([[member.id, member]])}
        automationGitHubIdentity={null}
        githubAppConfig={null}
        myGitHubIdentity={{
          authMethod: "pat",
          githubLogin: "alice",
          githubName: null,
          githubEmail: null,
          apiBaseUrl: "https://api.github.com",
          connectedAt: member.createdAt,
          updatedAt: member.updatedAt,
          ephemeral: true,
        }}
      />,
    );
    await screen.getByTestId("team-my-github-disconnect").click();
    await vi.waitFor(() =>
      expect(mocks.disconnect).toHaveBeenCalledExactlyOnceWith({
        environmentId: "shared",
        input: {},
      }),
    );
    expect(mocks.clear).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { teamId: "team" },
    });
    expect(isTeamGitHubShareEnabled("team")).toBe(false);
    setTeamGitHubShareEnabled("team", true);
  });

  it("shows inferred multi-org repositories in the token setup guide, supports classic PAT detection, and warns when classic repo scope is missing", async () => {
    mocks.listGitHubRepositories.mockReset().mockResolvedValue({
      _tag: "Success",
      value: {
        repositories: [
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
            owner: "Moonsong-Labs",
            name: "docs",
            fullName: "Moonsong-Labs/docs",
            webUrl: "https://github.com/Moonsong-Labs/docs",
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
        ],
      },
    });
    const member = {
      id: TeamMemberId.make("alice"),
      teamId: TeamId.make("team"),
      pseudo: TeamPseudo.make("alice"),
      role: "owner" as const,
      status: "active" as const,
      createdAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    };
    await using screen = await render(
      <TeamGitHubSettingsSection
        memberOnly
        teamId="team"
        environmentId={EnvironmentId.make("shared")}
        serverBaseUrl="https://team.example"
        currentMember={member}
        memberById={new Map([[member.id, member]])}
        automationGitHubIdentity={null}
        githubAppConfig={null}
        myGitHubIdentity={{
          authMethod: "pat",
          patKind: "classic",
          tokenScopes: ["read:user"],
          githubLogin: "alice",
          githubName: null,
          githubEmail: null,
          apiBaseUrl: "https://api.github.com",
          connectedAt: member.createdAt,
          updatedAt: member.updatedAt,
        }}
      />,
    );

    await expect
      .element(screen.getByTestId("team-my-github-method-badge"))
      .toHaveTextContent("Classic PAT");
    await expect.element(screen.getByTestId("team-my-github-missing-repo-scope")).toBeVisible();

    await screen.getByTestId("team-my-github-token-help-toggle").click();
    await expect
      .element(screen.getByTestId("team-my-github-token-help-inferred-repos"))
      .toMatchTextContent("Moonsong-Labs");
    await expect
      .element(screen.getByTestId("team-my-github-token-help-inferred-repos"))
      .toMatchTextContent("t3code-team");
    await expect
      .element(screen.getByTestId("team-my-github-token-help-inferred-repos"))
      .toMatchTextContent("Partner-Org");
    await expect
      .element(screen.getByTestId("team-my-github-token-help-multi-org-warning"))
      .toBeVisible();

    await screen.getByTestId("team-my-github-token-help-switch-classic").click();
    await expect
      .element(screen.getByTestId("team-my-github-token-help-tab-classic"))
      .toHaveAttribute("aria-selected", "true");

    await screen.getByTestId("team-my-github-token-input").fill("ghp_classic_example_token");
    await expect
      .element(screen.getByTestId("team-my-github-token-kind-hint"))
      .toHaveTextContent("Detected classic (legacy) personal access token.");
  });
});
