import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TeamId,
  TeamMemberId,
  TeamOperationError,
  TeamPseudo,
  TeamViewId,
} from "@t3tools/contracts/team";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { fakeTimers, render, stubGlobal } from "../../../test/render";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { teamMissingGitHubComposerBannerItem } from "./teamComposerBanner";
import { TeamGitHubOnboardingDialog } from "./TeamGitHubOnboardingDialog";
import {
  closeTeamGitHubOnboarding,
  openTeamGitHubOnboarding,
  teamGitHubOnboardingAtom,
} from "./teamGitHubOnboardingState";
import { TeamGitHubSettingsSection } from "./TeamGitHubSettingsSection";
import {
  TeamGitHubShareCoordinator,
  cancelPendingTeamGitHubShare,
  isTeamGitHubShareEnabled,
  setTeamGitHubShareEnabled,
  useTeamGitHubAutoSharePending,
} from "./TeamGitHubShareCoordinator";
import { closeTeamJoinDialog, openTeamJoinDialog } from "./teamJoinDialogState";

const localEnvId = EnvironmentId.make("local");
const sharedEnvId = EnvironmentId.make("shared");
const permission = Atom.make(true);

const mocks = vi.hoisted(() => ({
  connected: true,
  localConnected: true,
  generation: 1,
  localGeneration: 1,
  teamStates: new Map<EnvironmentId, TeamEnvironmentState>(),
  readLocalGitHubShare: vi.fn(),
  saveLocalGitHubShare: vi.fn(),
  clearLocalGitHubShare: vi.fn(),
  connectMyGitHub: vi.fn(),
  disconnectMyGitHub: vi.fn(),
  startGitHubOAuth: vi.fn(),
  completeGitHubOAuth: vi.fn(),
  startGitHubDeviceFlow: vi.fn(),
  pollGitHubDeviceFlow: vi.fn(),
  cancelGitHubDeviceFlow: vi.fn(),
  listGitHubRepositories: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("~/env"), () => ({ isElectron: true }));
vi.mock(import("~/localApi"), () => ({
  ensureLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() => ({
    usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    personalWorkspaceEnabled: true,
  })) as never,
}));
vi.mock(import("./TeamWorkspaceBar"), () => ({ useWorkspaceTeams: () => [] }));
vi.mock(import("./useDirectTeamWeb"), () => ({ useDirectTeamWeb: () => false }));
vi.mock(import("./TeamMemberCodexCard"), () => ({
  TeamMemberCodexCard: () => <div>Optional Codex Enterprise card</div>,
}));
vi.mock(import("./confirmTeamDestructiveAction"), () => ({
  confirmTeamDestructiveAction: async () => true,
}));
vi.mock(import("~/state/environments"), () => ({
  usePrimaryEnvironmentId: () => localEnvId,
  usePrimaryEnvironment: () => null,
  useEnvironmentHttpBaseUrl: () => "https://team.example",
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: localEnvId,
        connection: {
          phase: mocks.localConnected ? "connected" : "reconnecting",
          generation: mocks.localGeneration,
        },
      },
      {
        environmentId: sharedEnvId,
        connection: {
          phase: mocks.connected ? "connected" : "reconnecting",
          generation: mocks.generation,
        },
      },
    ],
  })) as never,
}));
vi.mock(import("~/state/team"), () => ({
  useTeamStatesByEnvironment: () => mocks.teamStates,
  useTeamEnvironmentState: (environmentId: EnvironmentId | null) =>
    (environmentId ? mocks.teamStates.get(environmentId) : undefined) ??
    EMPTY_TEAM_ENVIRONMENT_STATE,
  teamEnvironment: {
    readLocalGitHubShare: { run: mocks.readLocalGitHubShare, permissionAtom: () => permission },
    saveLocalGitHubShare: { run: mocks.saveLocalGitHubShare, permissionAtom: () => permission },
    clearLocalGitHubShare: { run: mocks.clearLocalGitHubShare, permissionAtom: () => permission },
    connectMyGitHub: { run: mocks.connectMyGitHub, permissionAtom: () => permission },
    disconnectMyGitHub: { run: mocks.disconnectMyGitHub, permissionAtom: () => permission },
    setAutomationGitHub: { run: vi.fn(), permissionAtom: () => permission },
    clearAutomationGitHub: { run: vi.fn(), permissionAtom: () => permission },
    setGitHubAppConfig: { run: vi.fn(), permissionAtom: () => permission },
    clearGitHubAppConfig: { run: vi.fn(), permissionAtom: () => permission },
    startGitHubOAuth: { run: mocks.startGitHubOAuth, permissionAtom: () => permission },
    completeGitHubOAuth: { run: mocks.completeGitHubOAuth, permissionAtom: () => permission },
    startGitHubDeviceFlow: { run: mocks.startGitHubDeviceFlow, permissionAtom: () => permission },
    pollGitHubDeviceFlow: { run: mocks.pollGitHubDeviceFlow, permissionAtom: () => permission },
    cancelGitHubDeviceFlow: { run: mocks.cancelGitHubDeviceFlow, permissionAtom: () => permission },
    listGitHubRepositories: { run: mocks.listGitHubRepositories, permissionAtom: () => permission },
  } as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { run: unknown }) => command.run) as never,
}));

const NOW = "2026-12-03T00:00:00.000Z";

function makeMember(teamId: string, memberId = "alice", role: "owner" | "regular" = "regular") {
  return {
    id: TeamMemberId.make(memberId),
    teamId: TeamId.make(teamId),
    pseudo: TeamPseudo.make(memberId),
    role,
    status: "active" as const,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeGitHubAppConfig() {
  return {
    enabled: true,
    mode: "github_app" as const,
    clientId: "Iv1.testapp",
    webBaseUrl: "https://github.com",
    apiBaseUrl: "https://api.github.com",
    scopes: "",
    hasClientSecret: true,
    updatedAt: NOW,
  };
}

function setup() {
  mocks.connected = true;
  mocks.localConnected = true;
  mocks.generation = 1;
  mocks.localGeneration = 1;
  mocks.teamStates = new Map();
  mocks.readLocalGitHubShare.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { token: "local-only-pat", githubLogin: "octocat" },
  });
  mocks.saveLocalGitHubShare.mockReset().mockResolvedValue({ _tag: "Success" });
  mocks.clearLocalGitHubShare.mockReset().mockResolvedValue({ _tag: "Success" });
  mocks.connectMyGitHub.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { githubLogin: "octocat", githubName: "Octo Cat", githubEmail: "octo@example.com" },
  });
  mocks.disconnectMyGitHub.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.startGitHubOAuth.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { authorizeUrl: "https://github.com/login/oauth/authorize?state=st1", state: "st1" },
  });
  mocks.completeGitHubOAuth.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.startGitHubDeviceFlow.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      deviceFlowId: "ghdev_1",
      userCode: "WXYZ-1234",
      verificationUri: "https://github.com/login/device",
      expiresAt: "2099-01-01T00:00:00.000Z",
      intervalSeconds: 1,
    },
  });
  mocks.pollGitHubDeviceFlow.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { status: "pending", intervalSeconds: 1 },
  });
  mocks.cancelGitHubDeviceFlow
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { cancelled: true } });
  mocks.listGitHubRepositories
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { repositories: [] } });
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  closeTeamGitHubOnboarding();
  closeTeamJoinDialog();
}

describe("TeamGitHubSettingsSection", () => {
  it.each(["default", "opted out", "failed cleanup"] as const)(
    "revokes the live PAT immediately and preserves the preference on successful cleanup (%s)",
    async (scenario) => {
      setup();
      const cleanup = Promise.withResolvers<unknown>();
      mocks.clearLocalGitHubShare.mockReturnValue(cleanup.promise);
      const teamId = `pro-${scenario}`;
      onTestFinished(() => setTeamGitHubShareEnabled(teamId, true));
      if (scenario === "opted out") setTeamGitHubShareEnabled(teamId, false);
      const member = makeMember(teamId);
      const renderSection = () => (
        <TeamGitHubSettingsSection
          singleAccountMode
          teamId={teamId}
          environmentId={sharedEnvId}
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
            connectedAt: NOW,
            updatedAt: NOW,
            ephemeral: true,
          }}
        />
      );
      await using screen = await render(renderSection());
      const remember = screen.getByRole("switch", { name: /Remember my PAT/ });
      if (scenario === "opted out") await expect.element(remember).not.toBeChecked();
      else await expect.element(remember).toBeChecked();
      await screen.getByTestId("team-my-github-disconnect").click();
      await vi.waitFor(() =>
        expect(mocks.disconnectMyGitHub).toHaveBeenCalledExactlyOnceWith({
          environmentId: sharedEnvId,
          input: {},
        }),
      );
      expect(mocks.clearLocalGitHubShare).toHaveBeenCalledExactlyOnceWith({
        environmentId: localEnvId,
        input: { teamId },
      });
      await screen.rerender(<div />);
      await screen.rerender(renderSection());
      await expect.element(remember).toBeDisabled();
      await expect.element(screen.getByTestId("team-my-github-disconnect")).toBeDisabled();
      expect(isTeamGitHubShareEnabled(teamId)).toBe(false);
      cleanup.resolve(
        scenario === "failed cleanup"
          ? { _tag: "Failure", cause: Cause.fail(new Error("Local backend unavailable")) }
          : { _tag: "Success" },
      );
      await expect.element(remember).toBeEnabled();
      expect(isTeamGitHubShareEnabled(teamId)).toBe(scenario === "default");
      if (scenario === "default") await expect.element(remember).toBeChecked();
      else await expect.element(remember).not.toBeChecked();
    },
  );

  it("clears any remembered local PAT when starting Browser OAuth or Device Flow", async () => {
    setup();
    const teamId = "oauth-clears-pat";
    setTeamGitHubShareEnabled(teamId, true);
    onTestFinished(() => setTeamGitHubShareEnabled(teamId, true));
    using _bridge = stubGlobal("desktopBridge", {});
    const member = makeMember(teamId);
    await using screen = await render(
      <TeamGitHubSettingsSection
        memberOnly
        singleAccountMode
        teamId={teamId}
        environmentId={sharedEnvId}
        serverBaseUrl="https://team.example"
        currentMember={member}
        memberById={new Map([[member.id, member]])}
        automationGitHubIdentity={null}
        githubAppConfig={makeGitHubAppConfig()}
        myGitHubIdentity={null}
      />,
    );

    await screen.getByTestId("team-my-github-oauth-signin").click();
    await vi.waitFor(() =>
      expect(mocks.clearLocalGitHubShare).toHaveBeenCalledWith({
        environmentId: localEnvId,
        input: { teamId },
      }),
    );
    expect(mocks.openExternal).toHaveBeenCalledWith(
      "https://github.com/login/oauth/authorize?state=st1",
    );

    mocks.clearLocalGitHubShare.mockClear();
    await screen.getByTestId("team-my-github-device-signin").click();
    await vi.waitFor(() =>
      expect(mocks.clearLocalGitHubShare).toHaveBeenCalledWith({
        environmentId: localEnvId,
        input: { teamId },
      }),
    );
    await expect.element(screen.getByTestId("team-my-github-device-code")).toBeVisible();
  });

  it("retries transient device-flow poll errors and aborts immediately on TeamOperationError or unmount", async () => {
    setup();
    const teamId = "device-poll-team";
    const member = makeMember(teamId);
    mocks.pollGitHubDeviceFlow
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("transient 1")) })
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("transient 2")) })
      .mockResolvedValueOnce({
        _tag: "Success",
        value: {
          status: "completed",
          intervalSeconds: 1,
          identity: {
            authMethod: "github_app",
            githubLogin: "alice",
            githubName: "Alice",
            githubEmail: "alice@example.com",
            apiBaseUrl: "https://api.github.com",
            connectedAt: NOW,
            updatedAt: NOW,
          },
        },
      });

    await using screen = await render(
      <TeamGitHubSettingsSection
        memberOnly
        teamId={teamId}
        environmentId={sharedEnvId}
        serverBaseUrl="https://team.example"
        currentMember={member}
        memberById={new Map([[member.id, member]])}
        automationGitHubIdentity={null}
        githubAppConfig={makeGitHubAppConfig()}
        myGitHubIdentity={null}
      />,
    );
    using _timers = fakeTimers();

    // 1. Two transient errors are retried and the 3rd poll completes cleanly.
    await screen.getByTestId("team-my-github-device-signin").click();
    await expect.element(screen.getByTestId("team-my-github-device-card")).toBeVisible();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(mocks.pollGitHubDeviceFlow).toHaveBeenCalledTimes(3);
    await expect.element(screen.getByTestId("team-my-github-device-card")).not.toBeInTheDocument();

    // 2. A TeamOperationError aborts immediately without retrying.
    mocks.pollGitHubDeviceFlow.mockReset().mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new TeamOperationError({ code: "invalid_input", message: "Device code expired" }),
      ),
    });
    await screen.getByTestId("team-my-github-device-signin").click();
    await expect.element(screen.getByTestId("team-my-github-device-card")).toBeVisible();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.pollGitHubDeviceFlow).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByTestId("team-my-github-device-card")).not.toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.pollGitHubDeviceFlow).toHaveBeenCalledTimes(1);

    // 3. Unmounting aborts the active poll loop so no further polls fire.
    mocks.pollGitHubDeviceFlow.mockReset().mockResolvedValue({
      _tag: "Success",
      value: { status: "pending", intervalSeconds: 1 },
    });
    await screen.getByTestId("team-my-github-device-signin").click();
    await expect.element(screen.getByTestId("team-my-github-device-card")).toBeVisible();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.pollGitHubDeviceFlow).not.toHaveBeenCalled();
  });
});

describe("TeamGitHubShareCoordinator", () => {
  const makeCoordinatorState = (
    teamId: string,
    overrides?: {
      readonly teamType?: "personal" | "professional";
      readonly creatorMemberId?: TeamMemberId | null;
      readonly myGitHubIdentity?: TeamEnvironmentState["myGitHubIdentity"];
    },
  ): TeamEnvironmentState => {
    const member = makeMember(teamId, "peer", "owner");
    return {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      singleAccountMode: true,
      team: {
        id: TeamId.make(teamId),
        name: "Team",
        teamType: overrides?.teamType ?? "professional",
        creatorMemberId: overrides?.creatorMemberId ?? null,
        defaultViewId: TeamViewId.make("default"),
        createdAt: NOW,
        updatedAt: NOW,
      },
      currentMember: member,
      members: [member],
      memberById: new Map([[member.id, member]]),
      myGitHubIdentity: overrides?.myGitHubIdentity ?? null,
    };
  };

  it("never reads or sends a Personal colleague's cached credentials, even when auto-share is enabled", async () => {
    setup();
    const teamId = "personal-iso";
    setTeamGitHubShareEnabled(teamId, true);
    onTestFinished(() => setTeamGitHubShareEnabled(teamId, true));
    mocks.teamStates = new Map([
      [
        sharedEnvId,
        makeCoordinatorState(teamId, {
          teamType: "personal",
          creatorMemberId: TeamMemberId.make("host-creator"),
        }),
      ],
    ]);
    await using screen = await render(<TeamGitHubShareCoordinator />);
    expect(mocks.readLocalGitHubShare).not.toHaveBeenCalled();
    expect(mocks.connectMyGitHub).not.toHaveBeenCalled();

    mocks.teamStates = new Map([
      [
        sharedEnvId,
        makeCoordinatorState(teamId, {
          teamType: "personal",
          creatorMemberId: TeamMemberId.make("peer"),
        }),
      ],
    ]);
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.connectMyGitHub.mock.calls.length).toBe(1);
  });

  it("reads only the local backend, re-shares on each reconnect/generation, and stops on cancel", async () => {
    setup();
    const teamId = "pro-reconnect";
    setTeamGitHubShareEnabled(teamId, true);
    onTestFinished(() => setTeamGitHubShareEnabled(teamId, true));
    mocks.localConnected = false;
    mocks.teamStates = new Map([[sharedEnvId, makeCoordinatorState(teamId)]]);

    await using screen = await render(<TeamGitHubShareCoordinator />);
    expect(mocks.readLocalGitHubShare).not.toHaveBeenCalled();

    mocks.localConnected = true;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.connectMyGitHub.mock.calls.length).toBe(1);
    expect(mocks.readLocalGitHubShare).toHaveBeenCalledWith({
      environmentId: localEnvId,
      input: { teamId },
    });
    expect(mocks.connectMyGitHub).toHaveBeenCalledWith({
      environmentId: sharedEnvId,
      input: { token: "local-only-pat", githubLogin: "octocat", optimisticVerify: true },
    });

    mocks.connected = false;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    mocks.connected = true;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.connectMyGitHub.mock.calls.length).toBe(2);

    mocks.generation += 1;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    await expect.poll(() => mocks.connectMyGitHub.mock.calls.length).toBe(3);

    cancelPendingTeamGitHubShare(teamId);
    mocks.generation += 1;
    await screen.rerender(<TeamGitHubShareCoordinator />);
    expect(mocks.connectMyGitHub).toHaveBeenCalledTimes(3);
    expect(window.localStorage.getItem(`t3:team-github-auto-share:${teamId}`)).toBe("false");
  });

  it("backfills legacy local credentials without optimisticVerify, skips save if cancelled mid-flight, and suppresses missing-GitHub banner while pending", async () => {
    setup();
    const teamId = "legacy-backfill";
    setTeamGitHubShareEnabled(teamId, true);
    onTestFinished(() => setTeamGitHubShareEnabled(teamId, true));

    const firstShare = Promise.withResolvers<unknown>();
    mocks.readLocalGitHubShare.mockResolvedValue({
      _tag: "Success",
      value: { authMethod: "pat", token: "legacy-pat" },
    });
    mocks.connectMyGitHub.mockReturnValueOnce(firstShare.promise);
    const state = makeCoordinatorState(teamId);
    mocks.teamStates = new Map([[sharedEnvId, state]]);

    function BannerProbe({ tick: _tick }: { readonly tick: number }) {
      const pending = useTeamGitHubAutoSharePending(sharedEnvId, state);
      const item = teamMissingGitHubComposerBannerItem(
        { teamEnvironmentId: sharedEnvId, teamState: state, autoSharePending: pending },
        m,
      );
      return <ComposerBannerStack items={item ? [item] : []} detached />;
    }

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <TeamGitHubShareCoordinator />
        <BannerProbe tick={0} />
      </RegistryContext.Provider>,
    );

    // While auto-share is in flight, missing-GitHub banner stays suppressed and optimisticVerify is omitted.
    await vi.waitFor(() => expect(mocks.connectMyGitHub).toHaveBeenCalledTimes(1));
    expect(mocks.connectMyGitHub).toHaveBeenCalledWith({
      environmentId: sharedEnvId,
      input: { authMethod: "pat", token: "legacy-pat" },
    });
    expect(screen.getByTestId("team-github-missing-banner").query()).toBeNull();

    // Resolving share backfills cached identity to the local backend and settles pending state.
    firstShare.resolve({
      _tag: "Success",
      value: {
        githubLogin: "octocat",
        githubName: "Octo Cat",
        githubEmail: "octo@example.com",
        patKind: "fine_grained",
        tokenScopes: null,
      },
    });
    await vi.waitFor(() => expect(mocks.saveLocalGitHubShare).toHaveBeenCalledTimes(1));
    expect(mocks.saveLocalGitHubShare).toHaveBeenCalledWith({
      environmentId: localEnvId,
      input: {
        teamId,
        credential: {
          authMethod: "pat",
          token: "legacy-pat",
          githubLogin: "octocat",
          cachedGitHubName: "Octo Cat",
          cachedGitHubEmail: "octo@example.com",
          patKind: "fine_grained",
          tokenScopes: null,
        },
      },
    });
    await expect.element(screen.getByTestId("team-github-missing-banner")).toBeVisible();

    // Cancelling mid-flight prevents saving backfilled credentials on completion.
    const secondShare = Promise.withResolvers<unknown>();
    mocks.saveLocalGitHubShare.mockClear();
    mocks.connectMyGitHub.mockReturnValueOnce(secondShare.promise);
    mocks.generation += 1;
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <TeamGitHubShareCoordinator />
        <BannerProbe tick={1} />
      </RegistryContext.Provider>,
    );
    await vi.waitFor(() => expect(mocks.connectMyGitHub).toHaveBeenCalledTimes(2));
    cancelPendingTeamGitHubShare(teamId);
    secondShare.resolve({
      _tag: "Success",
      value: { githubLogin: "octocat", githubName: null, githubEmail: null },
    });
    await vi.waitFor(() => expect(isTeamGitHubShareEnabled(teamId)).toBe(false));
    expect(mocks.saveLocalGitHubShare).not.toHaveBeenCalled();
  });
});

describe("TeamGitHubOnboardingDialog", () => {
  const fixture = () => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <style>{`[data-slot="dialog-viewport"]{position:fixed;inset:0;z-index:50}`}</style>
      <TeamGitHubOnboardingDialog />
    </RegistryContext.Provider>
  );

  it("gates Personal host onboarding to the immutable creator and defers until hydration and join dialog close", async () => {
    setup();
    onTestFinished(() => {
      closeTeamGitHubOnboarding();
      closeTeamJoinDialog();
    });
    const member = makeMember("acme", "alice", "owner");

    // 1. Personal colleague (not creator) never sees onboarding; creator does.
    mocks.teamStates = new Map([
      [
        sharedEnvId,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          currentMember: member,
          team: {
            id: member.teamId,
            name: "Knowledge",
            teamType: "personal",
            creatorMemberId: TeamMemberId.make("host-creator"),
            defaultViewId: TeamViewId.make("default"),
            createdAt: NOW,
            updatedAt: NOW,
          },
        },
      ],
    ]);
    openTeamGitHubOnboarding(sharedEnvId);
    await using screen = await render(fixture());
    expect(page.getByTestId("team-github-onboarding").query()).toBeNull();

    // 2. While join dialog is open or member not hydrated, onboarding waits.
    openTeamJoinDialog({
      serverUrl: "https://team.example",
      token: "invite",
      prefilledPseudo: "alice",
    });
    mocks.teamStates = new Map([
      [
        sharedEnvId,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          currentMember: null,
          team: {
            id: member.teamId,
            name: "Knowledge",
            teamType: "personal",
            creatorMemberId: member.id,
            defaultViewId: TeamViewId.make("default"),
            createdAt: NOW,
            updatedAt: NOW,
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    expect(page.getByTestId("team-github-onboarding").query()).toBeNull();

    // Hydrate member while join dialog is still open -> still deferred.
    mocks.teamStates = new Map([
      [
        sharedEnvId,
        {
          ...mocks.teamStates.get(sharedEnvId)!,
          currentMember: member,
          memberById: new Map([[member.id, member]]),
        },
      ],
    ]);
    await screen.rerender(fixture());
    expect(page.getByTestId("team-github-onboarding").query()).toBeNull();

    // Closing join dialog opens onboarding; Skip closes it and clears the atom.
    closeTeamJoinDialog();
    await expect.element(page.getByTestId("team-github-onboarding")).toBeVisible();
    await page.getByTestId("team-github-skip").click();
    await expect.element(page.getByTestId("team-github-onboarding")).not.toBeInTheDocument();
    expect(appAtomRegistry.get(teamGitHubOnboardingAtom)).toBeNull();
  });

  it("offers optional Codex Enterprise login and auto-closes once both GitHub and Codex are connected", async () => {
    setup();
    onTestFinished(() => closeTeamGitHubOnboarding());
    const member = makeMember("acme", "alice", "regular");
    const baseState: TeamEnvironmentState = {
      ...EMPTY_TEAM_ENVIRONMENT_STATE,
      singleAccountMode: true,
      currentMember: member,
      memberById: new Map([[member.id, member]]),
      team: {
        id: member.teamId,
        name: "Moonsong Labs",
        teamType: "professional",
        creatorMemberId: null,
        defaultViewId: TeamViewId.make("default"),
        allowMemberCodexLogin: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      myCodexAuth: null,
    };
    mocks.teamStates = new Map([[sharedEnvId, baseState]]);
    openTeamGitHubOnboarding(sharedEnvId);
    await using screen = await render(fixture());
    await expect.element(page.getByTestId("team-github-onboarding")).toBeVisible();
    await expect.element(page.getByTestId("team-onboarding-codex")).toBeVisible();

    // Connecting GitHub keeps dialog open for optional Codex.
    const withGitHub: TeamEnvironmentState = {
      ...baseState,
      myGitHubIdentity: {
        githubLogin: "alice",
        githubName: "Alice",
        githubEmail: "alice@example.com",
        apiBaseUrl: "https://api.github.com",
        authMethod: "pat",
        connectedAt: NOW,
        updatedAt: NOW,
      },
    };
    mocks.teamStates = new Map([[sharedEnvId, withGitHub]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-onboarding-codex")).toBeVisible();

    // Connecting Codex auto-closes the onboarding dialog.
    mocks.teamStates = new Map([
      [
        sharedEnvId,
        {
          ...withGitHub,
          myCodexAuth: {
            connected: true,
            accountLabel: "alice@moonsong.xyz",
            planType: "enterprise",
            connectedAt: NOW,
            updatedAt: NOW,
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-github-onboarding")).not.toBeInTheDocument();
  });
});
