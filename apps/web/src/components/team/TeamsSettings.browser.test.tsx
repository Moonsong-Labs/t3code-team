import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  ALL_TEAM_ROLES,
  makeTeamProviderInstanceId,
  TeamId,
  TeamInviteId,
  TeamMemberId,
  TeamProviderId,
  TeamViewId,
  type TeamInviteCreatedResult,
  type TeamProvider,
  type TeamPseudo,
  type TeamView,
} from "@t3tools/contracts/team";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { fakeTimers, render, stubGlobal } from "../../../test/render";
import { ProviderStatusBanner } from "../chat/ProviderStatusBanner";
import { MemberSignInLink } from "./MemberSignInLink";
import { resetShareableSshHostOverrides } from "./shareableSshHost";
import { TeamMemberCodexCard } from "./TeamMemberCodexCard";
import { TeamProvidersSettingsSection } from "./TeamProvidersSettingsSection";
import { TeamsSettings } from "./TeamsSettings";

const envLocal = EnvironmentId.make("env-local-device");
const envA = EnvironmentId.make("env-team-a");
const envB = EnvironmentId.make("env-team-b");
const envC = EnvironmentId.make("env-team-c");
const urlA = "https://team-a.example.com";
const urlB = "https://team-b.example.com";
const urlC = "https://team-c.example.com";

const makeTeamState = (
  id: string,
  name: string,
  pseudo: string,
  role: "owner" | "regular" = "owner",
): TeamEnvironmentState => {
  const teamId = TeamId.make(`team-${id}`);
  const memberId = TeamMemberId.make(`member-${id}`);
  const member = {
    id: memberId,
    teamId,
    pseudo: pseudo as TeamPseudo,
    role,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const defaultViewId = TeamViewId.make(`view-${id}`);
  const defaultView: TeamView = {
    id: defaultViewId,
    teamId,
    name: "Default",
    description: null,
    isDefault: true,
    readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
    postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    team: {
      creatorMemberId: null,
      teamType: "professional",
      id: teamId,
      name,
      defaultViewId,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    currentMember: member,
    members: [member],
    views: [defaultView],
    invites: [],
    threadAttributions: [],
    pinnedByThreadId: new Map(),
    snoozedByThreadId: new Map(),
    visitedByThreadId: new Map(),
    followedThreadIds: new Set(),
    latestTurnByThreadId: new Map(),
    turnAuthorByTurnId: new Map(),
    memberById: new Map([[memberId, member]]),
    viewById: new Map([[defaultViewId, defaultView]]),
    attributionByThreadId: new Map(),
    teamProjects: [],
    projectAssignmentByProjectId: new Map(),
    projectAssignmentByRepoKey: new Map(),
    environments: [],
    environmentById: new Map(),
    threadNotesByThreadId: new Map(),
    providers: [],
    skills: [],
    preprompts: [],
    assetsRevision: 0,
    myGitHubIdentity: null,
    automationGitHubIdentity: null,
    githubAppConfig: null,
    scheduledTaskMetas: [],
    scheduledTaskMetaByTaskId: new Map(),
    queuedMessageNotifications: [],
  };
};

const alwaysAllowedAtom = Atom.make(true);

const mockState = vi.hoisted(() => ({
  teamStateA: null as unknown as TeamEnvironmentState,
  teamStateB: null as unknown as TeamEnvironmentState,
  teamStateC: null as unknown as TeamEnvironmentState,
  sshEnvId: null as EnvironmentId | null,
  setPublicServerUrlHandler: vi.fn(),
  setMemberPasswordHandler: vi.fn(),
  createInviteHandler:
    vi.fn<
      (args: {
        readonly environmentId: EnvironmentId;
        readonly input: unknown;
      }) => Promise<AsyncResult.AsyncResult<TeamInviteCreatedResult, unknown>>
    >(),
  createMemberReconnectLinkHandler: vi.fn(),
  leaveTeamHandler: vi.fn(),
  deleteTeamHandler: vi.fn(),
  removeLocalBindingHandler: vi.fn(),
  removeEnvironmentHandler: vi.fn(),
  confirmDialogHandler: vi.fn<(message: string, options?: unknown) => Promise<boolean>>(),
  primaryEnvironmentId: null as EnvironmentId | null,
  providersByEnvAtoms: new Map<EnvironmentId, Atom.Writable<ReadonlyArray<ServerProvider>>>(),
  installStateAtoms: new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<ProviderInstallState | null>>
  >(),
  startProviderInstallHandler: vi.fn(),
  cancelProviderInstallHandler: vi.fn(),
  startMyCodexLoginHandler: vi.fn(),
  getMyCodexLoginStatusHandler: vi.fn(),
  cancelMyCodexLoginHandler: vi.fn(),
  hasProvidersManageScope: false,
}));

function setup() {
  mockState.teamStateA = makeTeamState("a", "Team Alpha", "alice", "owner");
  mockState.teamStateB = makeTeamState("b", "Team Beta", "alice", "owner");
  mockState.teamStateC = makeTeamState("c", "Team Gamma", "bob", "regular");
  mockState.sshEnvId = null;
  mockState.primaryEnvironmentId = null;
  mockState.hasProvidersManageScope = false;
  mockState.providersByEnvAtoms.clear();
  mockState.installStateAtoms.clear();
  mockState.setPublicServerUrlHandler.mockReset();
  mockState.setMemberPasswordHandler.mockReset();
  mockState.createInviteHandler.mockReset();
  mockState.createMemberReconnectLinkHandler.mockReset();
  mockState.leaveTeamHandler.mockReset();
  mockState.deleteTeamHandler.mockReset();
  mockState.removeLocalBindingHandler.mockReset();
  mockState.removeEnvironmentHandler.mockReset();
  mockState.confirmDialogHandler.mockReset();
  mockState.startProviderInstallHandler.mockReset();
  mockState.cancelProviderInstallHandler.mockReset();
  mockState.startMyCodexLoginHandler.mockReset();
  mockState.getMyCodexLoginStatusHandler.mockReset();
  mockState.cancelMyCodexLoginHandler.mockReset();
  resetShareableSshHostOverrides();
}

vi.mock(import("../../confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: ((message: string, options?: unknown) =>
    mockState.confirmDialogHandler(message, options)) as never,
}));

vi.mock(import("../../connection/catalog"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      remove: { tag: "environmentCatalog.remove" },
    } as never,
  };
});

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => new Map(),
  useEnvironment: ((environmentId: EnvironmentId | null) => {
    if (environmentId === null || environmentId !== mockState.sshEnvId) return null;
    return {
      environmentId,
      label: "Shared Server",
      entry: {
        target: new SshConnectionTarget({
          environmentId,
          label: "Shared Server",
          connectionId: "ssh:env-ssh-prod",
        }),
        profile: Option.some(
          new SshConnectionProfile({
            connectionId: "ssh:env-ssh-prod",
            environmentId,
            label: "Shared Server",
            target: {
              alias: "team-box",
              hostname: "203.0.113.10",
              username: "t3",
              port: null,
            },
            teamMember: true,
          }),
        ),
        enabled: true,
      },
    };
  }) as never,
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: envLocal,
        label: "Local Mac",
        displayUrl: "http://127.0.0.1:3773",
        connection: { phase: "connected" },
      },
      {
        environmentId: envA,
        label: "Server A",
        displayUrl: urlA,
        connection: { phase: "connected" },
      },
      {
        environmentId: envB,
        label: "Server B",
        displayUrl: urlB,
        connection: { phase: "connected" },
      },
      {
        environmentId: envC,
        label: "Server C",
        displayUrl: urlC,
        connection: { phase: "connected" },
      },
    ],
  })) as never,
  usePrimaryEnvironmentId: (() => mockState.primaryEnvironmentId ?? envA) as never,
  useEnvironmentHttpBaseUrl: ((environmentId: EnvironmentId | null) =>
    environmentId === envA
      ? urlA
      : environmentId === envB
        ? urlB
        : environmentId === envC
          ? urlC
          : null) as never,
}));

vi.mock(import("../../state/team"), async (original) => ({
  ...(await original()),
  useShowColleaguesThreads: () => false,
  useTeamStatesByEnvironment: () =>
    new Map<EnvironmentId, TeamEnvironmentState>([
      [envA, mockState.teamStateA],
      [envB, mockState.teamStateB],
      [envC, mockState.teamStateC],
    ]),
  useTeamEnvironmentState: (environmentId: EnvironmentId | null) =>
    environmentId === envLocal
      ? EMPTY_TEAM_ENVIRONMENT_STATE
      : environmentId === envC
        ? mockState.teamStateC
        : environmentId === envB
          ? mockState.teamStateB
          : mockState.teamStateA,
  teamEnvironment: Object.fromEntries(
    [
      "updateIcon",
      "initialize",
      "updateMyPseudo",
      "leave",
      "deleteTeam",
      "removeLocalBinding",
      "setMemberPassword",
      "setPublicServerUrl",
      "createInvite",
      "revokeInvite",
      "createMemberReconnectLink",
      "updateMemberRole",
      "updateMemberStatus",
      "createView",
      "updateView",
      "deleteView",
      "setThreadView",
      "setThreadLocked",
      "attachEnvironment",
      "updateEnvironment",
      "detachEnvironment",
      "upsertProvider",
      "deleteProvider",
      "listProviderUsage",
      "upsertSkill",
      "deleteSkill",
      "upsertPreprompt",
      "deletePreprompt",
      "updateMyMobileVisibility",
      "createMobilePairingLink",
      "listMyMobilePairingLinks",
      "revokeMyMobilePairingLink",
      "readLocalGitHubShare",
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
      "startMyCodexLogin",
      "getMyCodexLoginStatus",
      "cancelMyCodexLogin",
      "disconnectMyCodex",
    ].map((tag) => [tag, { tag, permissionAtom: () => alwaysAllowedAtom }]),
  ) as never,
}));

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: ((envId: EnvironmentId | null, scope: unknown) =>
      mockState.hasProvidersManageScope && envId !== null
        ? true
        : actual.useEnvironmentScope(envId, scope as never)) as never,
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: ((environmentId: EnvironmentId) => {
        let atom = mockState.providersByEnvAtoms.get(environmentId);
        if (!atom) {
          atom = Atom.make<ReadonlyArray<ServerProvider>>([]);
          mockState.providersByEnvAtoms.set(environmentId, atom);
        }
        return atom;
      }) as never,
      providerInstallState: (({
        environmentId,
        input,
      }: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly instanceId: ProviderInstanceId };
      }) => {
        const key = `${environmentId}\0${input.instanceId}`;
        let atom = mockState.installStateAtoms.get(key);
        if (!atom) {
          atom = Atom.make<AsyncResult.AsyncResult<ProviderInstallState | null>>(
            AsyncResult.success<ProviderInstallState | null>(null),
          );
          mockState.installStateAtoms.set(key, atom);
        }
        return atom;
      }) as never,
      startProviderInstall: { tag: "startProviderInstall" },
      cancelProviderInstall: { tag: "cancelProviderInstall" },
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => {
    const tag =
      command && typeof command === "object" && "tag" in command
        ? (command as { readonly tag?: string }).tag
        : undefined;
    return vi.fn(async (args: { environmentId: EnvironmentId; input: unknown }) => {
      if (tag === "setPublicServerUrl") return mockState.setPublicServerUrlHandler(args);
      if (tag === "setMemberPassword") return mockState.setMemberPasswordHandler(args);
      if (tag === "createInvite") return mockState.createInviteHandler(args);
      if (tag === "createMemberReconnectLink") {
        return mockState.createMemberReconnectLinkHandler(args);
      }
      if (tag === "listMyMobilePairingLinks") {
        return AsyncResult.success({ pairingLinks: [] });
      }
      if (tag === "listGitHubRepositories") {
        return AsyncResult.success({ repositories: [] });
      }
      if (tag === "leave") return mockState.leaveTeamHandler(args);
      if (tag === "deleteTeam") return mockState.deleteTeamHandler(args);
      if (tag === "removeLocalBinding") return mockState.removeLocalBindingHandler(args);
      if (tag === "environmentCatalog.remove") return mockState.removeEnvironmentHandler(args);
      if (tag === "startProviderInstall") {
        return mockState.startProviderInstallHandler(args) ?? AsyncResult.success(undefined);
      }
      if (tag === "cancelProviderInstall") {
        return mockState.cancelProviderInstallHandler(args) ?? AsyncResult.success(undefined);
      }
      if (tag === "startMyCodexLogin") return mockState.startMyCodexLoginHandler(args);
      if (tag === "getMyCodexLoginStatus") return mockState.getMyCodexLoginStatusHandler(args);
      if (tag === "cancelMyCodexLogin") return mockState.cancelMyCodexLoginHandler(args);
      return AsyncResult.success(undefined);
    });
  }) as never,
}));

vi.mock(import("./useDirectTeamWeb"), () => ({ useDirectTeamWeb: () => false }));

const makeInviteResult = (token: string): TeamInviteCreatedResult => ({
  token,
  invite: {
    requiresPassword: false,
    id: TeamInviteId.make(`invite-${token}`),
    teamId: mockState.teamStateA.team!.id,
    role: "regular",
    prefilledPseudo: null,
    maxUses: 1,
    uses: 0,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdByMemberId: mockState.teamStateA.currentMember!.id,
    revokedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
});

describe("TeamsSettings multi-server isolation & destructive actions", () => {
  it("isolates mid-flight invite generation, unsaved public URL, and unsaved PAT across server switches", async () => {
    setup();
    const creator = mockState.teamStateA.currentMember!;
    const personalTeamA = {
      ...mockState.teamStateA.team!,
      teamType: "personal" as const,
      creatorMemberId: creator.id,
      publicServerUrl: "https://public.example.com",
    };
    mockState.teamStateA = { ...mockState.teamStateA, team: personalTeamA };
    mockState.teamStateB = {
      ...mockState.teamStateB,
      team: {
        ...mockState.teamStateB.team!,
        teamType: "personal",
        creatorMemberId: mockState.teamStateB.currentMember!.id,
        publicServerUrl: "https://public-b.example.com",
      },
    };
    mockState.setPublicServerUrlHandler.mockResolvedValue(AsyncResult.success(personalTeamA));

    let resolveInvite!: (value: AsyncResult.AsyncResult<TeamInviteCreatedResult, unknown>) => void;
    mockState.createInviteHandler.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInvite = resolve;
        }),
    );

    await using screen = await render(
      <>
        <style>{`[data-slot="dialog-viewport"]{position:fixed;inset:0;z-index:50}`}</style>
        <TeamsSettings />
      </>,
    );

    // 1. Unsaved public URL draft on Server A does not leak to Server B, and editing B replaces the draft.
    await screen.getByLabelText("Public server URL (HTTPS)").fill("https://unsaved-a.example.com");
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server B/ }).click();
    await expect
      .element(screen.getByLabelText("Public server URL (HTTPS)"))
      .toHaveValue("https://public-b.example.com");
    await screen.getByLabelText("Public server URL (HTTPS)").fill("https://unsaved-b.example.com");
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server A/ }).click();
    await expect
      .element(screen.getByLabelText("Public server URL (HTTPS)"))
      .toHaveValue("https://public.example.com");

    // 2. Mid-flight createInvite on Server A never pairs Server A's token with Server B's URL.
    await screen.getByTestId("team-invite-open-form").click();
    await screen.getByRole("button", { name: "Generate password", exact: true }).click();
    await screen.getByTestId("team-invite-create").click();

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server B/ }).click();

    resolveInvite(AsyncResult.success(makeInviteResult("t3team_server_a_inflight")));
    await screen.getByTestId("team-invite-open-form").click();
    await expect.element(screen.getByTestId("team-invite-create")).toBeEnabled();
    expect(screen.getByTestId("team-invite-generated").query()).toBeNull();

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server A/ }).click();
    await expect.element(screen.getByTestId("team-invite-generated")).toBeVisible();
    await expect
      .element(screen.getByTestId("team-invite-deeplink"))
      .toHaveValue(
        `t3code-team://team/join?server=${encodeURIComponent("https://public.example.com")}&token=t3team_server_a_inflight`,
      );

    // 3. Unsaved PAT input on Server A is cleared when switching to Server C (regular member).
    await screen.getByTestId("teams-tab-providers").click();
    const tokenInputA = screen.getByTestId("team-my-github-token-input");
    await tokenInputA.fill("github_pat_server_a_unsaved");
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server C/ }).click();
    await expect.element(screen.getByTestId("team-my-github-token-input")).toHaveValue("");
    expect(screen.getByTestId("team-automation-github-token-input").query()).toBeNull();
  });

  it("keeps Personal creator Leave disabled with another owner, gates Delete Team on typed confirmation, and lets regular members leave", async () => {
    setup();
    const creator = mockState.teamStateA.currentMember!;
    mockState.teamStateA = {
      ...mockState.teamStateA,
      team: {
        ...mockState.teamStateA.team!,
        teamType: "personal",
        creatorMemberId: creator.id,
      },
      members: [
        creator,
        { ...creator, id: TeamMemberId.make("promoted-owner"), pseudo: "colleague" as TeamPseudo },
      ],
    };
    mockState.confirmDialogHandler.mockResolvedValue(true);
    mockState.deleteTeamHandler.mockResolvedValueOnce(
      AsyncResult.success({ deleted: true, teamId: mockState.teamStateA.team!.id }),
    );
    mockState.leaveTeamHandler.mockResolvedValueOnce(
      AsyncResult.success({ left: true, memberId: mockState.teamStateC.currentMember!.id }),
    );
    mockState.removeLocalBindingHandler.mockResolvedValue(AsyncResult.success(undefined));
    mockState.removeEnvironmentHandler.mockResolvedValue(AsyncResult.success(undefined));

    await using screen = await render(
      <>
        <style>{`[data-slot="dialog-viewport"]{position:fixed;inset:0;z-index:50}`}</style>
        <TeamsSettings />
      </>,
    );

    // Immutable Personal creator cannot leave even with another owner, but can delete via typed team name.
    await expect.element(screen.getByTestId("team-leave-button")).toBeDisabled();
    await screen.getByTestId("team-delete-open-button").click();
    await expect.element(screen.getByTestId("team-delete-confirm-submit")).toBeDisabled();
    await screen.getByTestId("team-delete-confirm-input").fill("Team Alpha");
    await expect.element(screen.getByTestId("team-delete-confirm-submit")).toBeEnabled();
    await screen.getByTestId("team-delete-confirm-submit").click();
    expect(mockState.deleteTeamHandler).toHaveBeenCalledWith({
      environmentId: envA,
      input: { confirmTeamName: "Team Alpha" },
    });

    // Regular member on Server C can leave after confirm dialog and never sees Delete Team.
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server C/ }).click();
    expect(screen.getByTestId("team-delete-open-button").query()).toBeNull();
    await screen.getByTestId("team-leave-button").click();
    expect(mockState.confirmDialogHandler).toHaveBeenCalled();
    expect(mockState.leaveTeamHandler).toHaveBeenCalledWith({
      environmentId: envC,
      input: {},
    });
  });

  it("defers SSH alias resolution via desktopBridge.resolveSshHost until MemberSignInLink is expanded", async () => {
    setup();
    mockState.sshEnvId = envA;
    mockState.createMemberReconnectLinkHandler.mockResolvedValueOnce(
      AsyncResult.success({ token: "t3team_reconnect_bob999" }),
    );
    const resolveSshHost = vi.fn().mockResolvedValue({
      alias: "team-box",
      hostname: "203.0.113.10",
      username: "t3",
      port: 2222,
    });
    using _bridge = stubGlobal("desktopBridge", { resolveSshHost });
    onTestFinished(() => resetShareableSshHostOverrides());

    const owner = mockState.teamStateA.currentMember!;
    const teammate = {
      ...owner,
      id: TeamMemberId.make("member-bob"),
      pseudo: "bob" as TeamPseudo,
      role: "regular" as const,
    };

    await using screen = await render(
      <AppAtomRegistryProvider>
        <MemberSignInLink environmentId={envA} actor={owner} member={teammate} />
      </AppAtomRegistryProvider>,
    );

    expect(resolveSshHost).not.toHaveBeenCalled();
    await screen.getByTestId("member-sign-in-link-bob").click();
    await expect
      .element(screen.getByTestId("member-sign-in-use-resolved-ssh-bob"))
      .toHaveTextContent("Use t3@203.0.113.10:2222");
    expect(resolveSshHost).toHaveBeenCalledTimes(1);
    await screen.getByTestId("member-sign-in-use-resolved-ssh-bob").click();
    await expect
      .element(screen.getByTestId("member-sign-in-desktop-link-bob"))
      .toHaveValue(
        "t3code-team://team/join?ssh=t3%40203.0.113.10%3A2222&reconnect=t3team_reconnect_bob999",
      );
  });
});

describe("Team provider runtime installation & Codex seat OAuth polling", () => {
  it("offers inline install progress/cancel/retry in ProviderStatusBanner and gates Team Server install on singleAccountMode", async () => {
    setup();
    const teamId = mockState.teamStateA.team!.id;
    const virtualAntigravityId = makeTeamProviderInstanceId(
      teamId,
      ProviderInstanceId.make("antigravity"),
    );
    const missingLocalAntigravity: ServerProvider = {
      instanceId: virtualAntigravityId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Antigravity ACP runtime is not installed.",
      checkedAt: "2026-12-11T17:00:00.000Z",
      models: [],
      skills: [],
      slashCommands: [],
      setup: { canAuthenticate: true, canInstall: true },
    };
    const teamAntigravity: TeamProvider = {
      id: TeamProviderId.make("tp-agy-install"),
      teamId,
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      deliveryStrategy: "proxy",
      upstreamBaseUrl: "https://generativelanguage.googleapis.com",
      apiKeyHeader: "x-goog-api-key",
      apiKeyPrefix: "",
      config: {},
      enabled: true,
      hasSecret: true,
      updatedByMemberId: mockState.teamStateA.currentMember!.id,
      createdAt: "2026-12-11T17:00:00.000Z",
      updatedAt: "2026-12-11T17:00:00.000Z",
    };

    const localProvidersAtom = Atom.make<ReadonlyArray<ServerProvider>>([missingLocalAntigravity]);
    const installKey = `${envLocal}\0${virtualAntigravityId}`;
    const installAtom = Atom.make<AsyncResult.AsyncResult<ProviderInstallState | null>>(
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "idle",
        operationId: null,
        version: null,
        installedVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: null,
        source: "managed",
        canRemove: false,
      }),
    );

    mockState.primaryEnvironmentId = envLocal;
    mockState.hasProvidersManageScope = true;
    mockState.providersByEnvAtoms.set(envLocal, localProvidersAtom);
    mockState.installStateAtoms.set(installKey, installAtom);

    mockState.startProviderInstallHandler.mockReturnValue(
      AsyncResult.success({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "downloading",
        operationId: "op-agy-1",
        version: "1.4.0",
        installedVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: "Running the Antigravity installer.",
        source: "local",
        canRemove: false,
      }),
    );

    await using bannerScreen = await render(
      <AppAtomRegistryProvider>
        <ProviderStatusBanner
          environmentId={envLocal}
          status={missingLocalAntigravity}
          onDismiss={vi.fn()}
          onOpenProviderSetup={vi.fn()}
        />
      </AppAtomRegistryProvider>,
    );
    const bannerInstallBtn = bannerScreen.getByTestId(
      `team-provider-install-${envLocal}-${virtualAntigravityId}`,
    );
    await expect.element(bannerInstallBtn).toHaveTextContent("Install Antigravity");
    expect(bannerScreen.getByRole("button", { name: "Open provider setup" }).query()).toBeNull();
    await bannerInstallBtn.click();
    expect(mockState.startProviderInstallHandler).toHaveBeenCalledWith({
      environmentId: envLocal,
      input: { instanceId: virtualAntigravityId },
    });

    appAtomRegistry.set(
      installAtom,
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "downloading",
        operationId: "op-agy-1",
        version: "1.4.0",
        installedVersion: null,
        downloadedBytes: 12_000_000,
        totalBytes: 40_000_000,
        message: null,
        source: "managed",
        canRemove: false,
      }),
    );
    await expect.element(bannerScreen.getByText(/Downloading 12\.0 MB of 40\.0 MB/)).toBeVisible();
    await bannerScreen
      .getByTestId(`team-provider-install-cancel-${envLocal}-${virtualAntigravityId}`)
      .click();
    expect(mockState.cancelProviderInstallHandler).toHaveBeenCalledWith({
      environmentId: envLocal,
      input: { instanceId: virtualAntigravityId, operationId: "op-agy-1" },
    });

    appAtomRegistry.set(
      installAtom,
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "succeeded",
        operationId: "op-agy-1",
        version: "1.4.0",
        installedVersion: "1.4.0",
        downloadedBytes: 40_000_000,
        totalBytes: 40_000_000,
        message: null,
        source: "managed",
        canRemove: true,
      }),
    );
    await expect.element(bannerScreen.getByText("Checking Antigravity.")).toBeVisible();
    expect(
      bannerScreen.getByTestId(`team-provider-install-${envLocal}-${virtualAntigravityId}`).query(),
    ).toBeNull();

    appAtomRegistry.set(
      installAtom,
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "failed",
        operationId: "op-agy-1",
        version: "1.4.0",
        installedVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: "Download failed.",
        source: "managed",
        canRemove: false,
      }),
    );
    await expect.element(bannerScreen.getByText("Download failed.")).toBeVisible();
    await bannerScreen.unmount();

    const remoteProvidersAtom = Atom.make<ReadonlyArray<ServerProvider>>([missingLocalAntigravity]);
    mockState.providersByEnvAtoms.set(envA, remoteProvidersAtom);
    appAtomRegistry.set(
      installAtom,
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "idle",
        operationId: null,
        version: null,
        installedVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: null,
        source: "managed",
        canRemove: false,
      }),
    );
    mockState.startProviderInstallHandler.mockClear();
    await using settingsScreen = await render(
      <AppAtomRegistryProvider>
        <TeamProvidersSettingsSection
          environmentId={envA}
          teamId={teamId}
          currentMember={mockState.teamStateA.currentMember}
          memberById={mockState.teamStateA.memberById}
          providers={[teamAntigravity]}
          singleAccountMode={false}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(settingsScreen.getByText("Not installed on this device")).toBeVisible();
    expect(settingsScreen.getByText("Not installed on Team Server").query()).toBeNull();
    await settingsScreen
      .getByTestId(`team-provider-install-${envLocal}-${virtualAntigravityId}`)
      .click();
    expect(mockState.startProviderInstallHandler).toHaveBeenCalledWith({
      environmentId: envLocal,
      input: { instanceId: virtualAntigravityId },
    });

    await settingsScreen.rerender(
      <AppAtomRegistryProvider>
        <TeamProvidersSettingsSection
          environmentId={envA}
          teamId={teamId}
          currentMember={mockState.teamStateA.currentMember}
          memberById={mockState.teamStateA.memberById}
          providers={[teamAntigravity]}
          singleAccountMode={true}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(settingsScreen.getByText("Not installed on Team Server")).toBeVisible();
  });

  it("invalidates in-flight Codex seat OAuth polling on cancel and unmount", async () => {
    setup();
    const pendingFlow = {
      status: "pending" as const,
      verificationUrl: "https://auth.openai.com/device",
      userCode: "CODEX-99",
      error: null,
      codexAuth: null,
    };
    const inFlightPoll =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof pendingFlow, unknown>>();
    mockState.startMyCodexLoginHandler.mockResolvedValue(AsyncResult.success(pendingFlow));
    mockState.getMyCodexLoginStatusHandler.mockReturnValueOnce(inFlightPoll.promise);
    mockState.cancelMyCodexLoginHandler.mockResolvedValue(AsyncResult.success({ cancelled: true }));

    await using screen = await render(
      <AppAtomRegistryProvider>
        <TeamMemberCodexCard environmentId={envA} singleAccountMode />
      </AppAtomRegistryProvider>,
    );
    using _timers = fakeTimers();

    // 1. Start login, let first poll begin, then click Cancel before poll resolves.
    await screen.getByTestId("team-member-codex-connect").click();
    await expect.element(screen.getByTestId("team-member-codex-user-code")).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockState.getMyCodexLoginStatusHandler).toHaveBeenCalledTimes(1);

    await screen.getByTestId("team-member-codex-cancel").click();
    expect(mockState.cancelMyCodexLoginHandler).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("team-member-codex-device-flow").query()).toBeNull();

    // Resolving the stale in-flight poll must NOT restore the cancelled flow or schedule another poll.
    inFlightPoll.resolve(AsyncResult.success(pendingFlow));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mockState.getMyCodexLoginStatusHandler).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("team-member-codex-device-flow").query()).toBeNull();

    // 2. Starting again and unmounting stops all further polling.
    mockState.getMyCodexLoginStatusHandler
      .mockReset()
      .mockResolvedValue(AsyncResult.success(pendingFlow));
    await screen.getByTestId("team-member-codex-connect").click();
    await expect.element(screen.getByTestId("team-member-codex-user-code")).toBeVisible();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mockState.getMyCodexLoginStatusHandler).not.toHaveBeenCalled();
  });
});
