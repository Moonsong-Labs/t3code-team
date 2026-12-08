import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, TeamId, TeamMemberId, TeamViewId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { TeamJoinForm } from "./TeamJoinForm";
import "~/index.css";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), redeem: vi.fn() }));
vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("~/state/team", () => ({ previewTeamInvite: "preview", redeemTeamInvite: "redeem" }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "preview" ? mocks.preview : mocks.redeem),
}));
vi.mock("./teamGitHubOnboardingState", () => ({ openTeamGitHubOnboarding: vi.fn() }));

function setup(teamType: "personal" | "professional" = "personal") {
  mocks.preview.mockReset().mockResolvedValue(
    AsyncResult.success({
      teamId: TeamId.make("team"),
      teamName: "Knowledge",
      teamType,
      requiresPassword: teamType === "personal",
      role: "regular",
      prefilledPseudo: null,
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  );
  mocks.redeem.mockReset().mockResolvedValue(
    AsyncResult.success({
      environmentId: EnvironmentId.make("host"),
      team: {
        id: TeamId.make("team"),
        name: "Knowledge",
        teamType,
        creatorMemberId: TeamMemberId.make("creator"),
        defaultViewId: TeamViewId.make("default"),
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      member: { pseudo: "bob" },
    }),
  );
}

it("requires the invite password and supports signing in without another invite", async () => {
  setup();
  const joined = vi.fn();
  await using screen = await render(
    <TeamJoinForm
      initialServerUrl="https://t3.example.com"
      initialToken="t3team_invite"
      initialPseudo="bob"
      onJoined={joined}
    />,
  );
  await expect.element(screen.getByLabelText("Password", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Personal Team", { exact: true })).toBeVisible();
  expect(screen.getByText("Regular", { exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: "Join team", exact: true }).click();
  expect(mocks.redeem).not.toHaveBeenCalled();
  await screen.getByLabelText("Password", { exact: true }).fill("member-password");
  await screen.getByRole("button", { name: "Join team", exact: true }).click();
  expect(mocks.redeem).toHaveBeenLastCalledWith({
    serverUrl: "https://t3.example.com",
    token: "t3team_invite",
    pseudo: "bob",
    password: "member-password",
    signInWithPassword: false,
    establishBrowserSession: false,
  });
  await screen.getByRole("button", { name: "Sign in with password", exact: true }).click();
  await screen.getByLabelText("Password", { exact: true }).fill("rotated-password");
  await screen.getByRole("button", { name: "Sign in", exact: true }).click();
  expect(mocks.redeem).toHaveBeenLastCalledWith(
    expect.objectContaining({ password: "rotated-password", signInWithPassword: true }),
  );
  expect(joined).toHaveBeenCalledTimes(2);
});

it("omits password controls for a Professional Team invite", async () => {
  setup("professional");
  await using screen = await render(
    <TeamJoinForm
      initialServerUrl="https://t3.example.com"
      initialToken="t3team_invite"
      initialPseudo="bob"
      onJoined={vi.fn()}
    />,
  );
  await expect.element(screen.getByTestId("team-join-preview")).toBeVisible();
  expect(screen.getByLabelText("Password", { exact: true }).query()).toBeNull();
  expect(
    screen.getByRole("button", { name: "Sign in with password", exact: true }).query(),
  ).toBeNull();
});

it("previews and joins a team invite over SSH on desktop", async () => {
  setup("professional");
  const joined = vi.fn();
  await using screen = await render(
    <TeamJoinForm
      initialServerUrl=""
      initialSshHost="user@45.143.198.196:2222"
      initialToken="t3team_ssh_invite"
      initialPseudo="elois"
      onJoined={joined}
    />,
  );
  await expect.element(screen.getByTestId("team-join-preview")).toBeVisible();
  expect(mocks.preview).toHaveBeenCalledWith({
    serverUrl: "",
    sshTarget: {
      alias: "45.143.198.196",
      hostname: "45.143.198.196",
      username: "user",
      port: 2222,
    },
    token: "t3team_ssh_invite",
  });
  await expect.element(screen.getByText("SSH: user@45.143.198.196:2222")).toBeVisible();
  await screen.getByRole("button", { name: "Join team", exact: true }).click();
  expect(mocks.redeem).toHaveBeenLastCalledWith({
    serverUrl: "",
    sshTarget: {
      alias: "45.143.198.196",
      hostname: "45.143.198.196",
      username: "user",
      port: 2222,
    },
    token: "t3team_ssh_invite",
    pseudo: "elois",
    signInWithPassword: false,
    establishBrowserSession: false,
  });
  expect(joined).toHaveBeenCalledTimes(1);
});

it("lets desktop users switch to manual SSH host entry", async () => {
  setup("professional");
  const joined = vi.fn();
  await using screen = await render(
    <TeamJoinForm initialServerUrl="" initialToken="" initialPseudo={null} onJoined={joined} />,
  );
  await screen.getByRole("button", { name: "SSH host", exact: true }).click();
  await screen.getByTestId("team-join-ssh-host-input").fill("msl");
  await screen.getByLabelText("Invite token", { exact: true }).fill("t3team_manual_ssh");
  await screen.getByTestId("team-join-pseudo-input").fill("elois");
  expect(mocks.preview).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Join team", exact: true }).click();
  expect(mocks.redeem).toHaveBeenLastCalledWith({
    serverUrl: "",
    sshTarget: {
      alias: "msl",
      hostname: "msl",
      username: null,
      port: null,
    },
    token: "t3team_manual_ssh",
    pseudo: "elois",
    signInWithPassword: false,
    establishBrowserSession: false,
  });
  expect(joined).toHaveBeenCalledTimes(1);
});
