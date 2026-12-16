import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import {
  TeamGitHubShareCoordinator,
  cancelPendingTeamGitHubShare,
  setTeamGitHubShareEnabled,
} from "./TeamGitHubShareCoordinator";

const mocks = vi.hoisted(() => ({
  connected: true,
  localConnected: false,
  generation: 1,
  teamType: "professional" as "personal" | "professional",
  creatorMemberId: "host-creator",
  read: vi.fn(async () => ({
    _tag: "Success",
    value: { token: "local-only-pat", githubLogin: "octocat" },
  })),
  save: vi.fn(async () => ({ _tag: "Success" })),
  share: vi.fn(async () => ({
    _tag: "Success",
    value: { githubLogin: "octocat", githubName: "Octo Cat", githubEmail: "octo@example.com" },
  })),
}));
vi.mock(import("~/env"), () => ({ isElectron: true }));
vi.mock(import("~/state/environments"), () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: EnvironmentId.make("local"),
        connection: { phase: mocks.localConnected ? "connected" : "reconnecting", generation: 1 },
      },
      {
        environmentId: EnvironmentId.make("shared"),
        connection: {
          phase: mocks.connected ? "connected" : "reconnecting",
          generation: mocks.generation,
        },
      },
    ],
  })) as never,
}));
vi.mock(import("~/state/team"), () => ({
  teamEnvironment: {
    readLocalGitHubShare: { run: mocks.read },
    saveLocalGitHubShare: { run: mocks.save },
    connectMyGitHub: { run: mocks.share },
  } as never,
  useTeamStatesByEnvironment: (() =>
    new Map([
      [
        EnvironmentId.make("shared"),
        {
          singleAccountMode: true,
          team: { id: "team", teamType: mocks.teamType, creatorMemberId: mocks.creatorMemberId },
          currentMember: { id: "peer", teamId: "team", role: "owner", status: "active" },
        },
      ],
    ])) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { run: unknown }) => command.run) as never,
}));

describe("desktop GitHub auto-share", () => {
  it("never reads or sends a Personal colleague's cached credentials, even when auto-share is enabled", async () => {
    mocks.connected = true;
    mocks.localConnected = true;
    mocks.teamType = "personal";
    mocks.creatorMemberId = "host-creator";
    setTeamGitHubShareEnabled("team", true);
    mocks.read.mockClear();
    mocks.share.mockClear();
    try {
      await using screen = await render(<TeamGitHubShareCoordinator />);
      expect(mocks.read).not.toHaveBeenCalled();
      expect(mocks.share).not.toHaveBeenCalled();
      mocks.creatorMemberId = "peer";
      await screen.rerender(<TeamGitHubShareCoordinator />);
      await expect.poll(() => mocks.share.mock.calls.length).toBe(1);
    } finally {
      mocks.teamType = "professional";
      mocks.creatorMemberId = "host-creator";
    }
  });

  it("reads only the local backend and re-shares on each remote reconnect", async () => {
    mocks.connected = true;
    mocks.localConnected = false;
    mocks.generation = 1;
    setTeamGitHubShareEnabled("team", true);
    mocks.read.mockClear();
    mocks.share.mockClear();
    await using screen = await render(<TeamGitHubShareCoordinator />);
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.localConnected = true;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.share.mock.calls.length).toBe(1);
    expect(mocks.read).toHaveBeenCalledWith({ environmentId: "local", input: { teamId: "team" } });
    expect(mocks.share).toHaveBeenCalledWith({
      environmentId: "shared",
      input: { token: "local-only-pat", githubLogin: "octocat", optimisticVerify: true },
    });
    mocks.connected = false;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    mocks.connected = true;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.share.mock.calls.length).toBe(2);
    mocks.generation += 1;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.share.mock.calls.length).toBe(3);
    cancelPendingTeamGitHubShare("team");
    mocks.generation += 1;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    expect(mocks.share).toHaveBeenCalledTimes(3);
    expect(window.localStorage.getItem("t3:team-github-auto-share:team")).toBe("false");
    setTeamGitHubShareEnabled("team", true);
  });
});
