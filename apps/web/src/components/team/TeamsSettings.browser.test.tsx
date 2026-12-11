import {
  ALL_TEAM_ROLES,
  EnvironmentId,
  makeTeamProviderInstanceId,
  ProviderDriverKind,
  ProviderInstanceId,
  TeamId,
  TeamInviteId,
  TeamMemberId,
  TeamProviderId,
  TeamViewId,
  type ProviderInstallState,
  type ServerProvider,
  type TeamInviteCreatedResult,
  type TeamProvider,
  type TeamPseudo,
  type TeamView,
} from "@t3tools/contracts";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { ProviderStatusBanner } from "../chat/ProviderStatusBanner";
import { TeamProvidersSettingsSection } from "./TeamProvidersSettingsSection";
import { TeamViewsSettingsSection } from "./TeamViewsSettingsSection";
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
      teamType: "professional" as const,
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

const teamStateA = makeTeamState("a", "Team Alpha", "alice", "owner");
const teamStateB = makeTeamState("b", "Team Beta", "alice", "owner");
const teamStateC = makeTeamState("c", "Team Gamma", "bob", "regular");

const mockState = vi.hoisted(() => ({
  setPublicServerUrlHandler: vi.fn(),
  setMemberPasswordHandler: vi.fn(),
  createInviteHandler:
    vi.fn<
      (args: {
        readonly environmentId: EnvironmentId;
        readonly input: unknown;
      }) => Promise<AsyncResult.AsyncResult<TeamInviteCreatedResult, unknown>>
    >(),
  updateMobileVisibilityHandler: vi.fn(),
  createMobilePairingHandler: vi.fn(),
  listMobilePairingsHandler: vi.fn(),
  revokeMobilePairingHandler: vi.fn(),
  setGitHubAppConfigHandler: vi.fn(),
  clearGitHubAppConfigHandler: vi.fn(),
  startGitHubOAuthHandler: vi.fn(),
  completeGitHubOAuthHandler: vi.fn(),
  startGitHubDeviceFlowHandler: vi.fn(),
  pollGitHubDeviceFlowHandler: vi.fn(),
  cancelGitHubDeviceFlowHandler: vi.fn(),
  listGitHubRepositoriesHandler: vi.fn(),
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
  hasProvidersManageScope: false,
}));

const alwaysAllowedAtom = Atom.make(true);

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
      [envA, teamStateA],
      [envB, teamStateB],
      [envC, teamStateC],
    ]),
  useTeamEnvironmentState: (environmentId: EnvironmentId | null) =>
    environmentId === envLocal
      ? EMPTY_TEAM_ENVIRONMENT_STATE
      : environmentId === envC
        ? teamStateC
        : environmentId === envB
          ? teamStateB
          : teamStateA,
  teamEnvironment: {
    updateIcon: { tag: "updateIcon", permissionAtom: () => alwaysAllowedAtom },
    initialize: { tag: "initialize", permissionAtom: () => alwaysAllowedAtom },
    updateMyPseudo: { tag: "updateMyPseudo", permissionAtom: () => alwaysAllowedAtom },
    leave: { tag: "leave", permissionAtom: () => alwaysAllowedAtom },
    deleteTeam: { tag: "deleteTeam", permissionAtom: () => alwaysAllowedAtom },
    removeLocalBinding: { tag: "removeLocalBinding", permissionAtom: () => alwaysAllowedAtom },
    setMemberPassword: { tag: "setMemberPassword", permissionAtom: () => alwaysAllowedAtom },
    setPublicServerUrl: { tag: "setPublicServerUrl", permissionAtom: () => alwaysAllowedAtom },
    createInvite: { tag: "createInvite", permissionAtom: () => alwaysAllowedAtom },
    revokeInvite: { tag: "revokeInvite", permissionAtom: () => alwaysAllowedAtom },
    updateMemberRole: { tag: "updateMemberRole", permissionAtom: () => alwaysAllowedAtom },
    updateMemberStatus: { tag: "updateMemberStatus", permissionAtom: () => alwaysAllowedAtom },
    createView: { tag: "createView", permissionAtom: () => alwaysAllowedAtom },
    updateView: { tag: "updateView", permissionAtom: () => alwaysAllowedAtom },
    deleteView: { tag: "deleteView", permissionAtom: () => alwaysAllowedAtom },
    setThreadView: { tag: "setThreadView", permissionAtom: () => alwaysAllowedAtom },
    setThreadLocked: { tag: "setThreadLocked", permissionAtom: () => alwaysAllowedAtom },
    attachEnvironment: { tag: "attachEnvironment", permissionAtom: () => alwaysAllowedAtom },
    updateEnvironment: { tag: "updateEnvironment", permissionAtom: () => alwaysAllowedAtom },
    detachEnvironment: { tag: "detachEnvironment", permissionAtom: () => alwaysAllowedAtom },
    upsertProvider: { tag: "upsertProvider", permissionAtom: () => alwaysAllowedAtom },
    deleteProvider: { tag: "deleteProvider", permissionAtom: () => alwaysAllowedAtom },
    listProviderUsage: { tag: "listProviderUsage", permissionAtom: () => alwaysAllowedAtom },
    upsertSkill: { tag: "upsertSkill", permissionAtom: () => alwaysAllowedAtom },
    deleteSkill: { tag: "deleteSkill", permissionAtom: () => alwaysAllowedAtom },
    upsertPreprompt: { tag: "upsertPreprompt", permissionAtom: () => alwaysAllowedAtom },
    deletePreprompt: { tag: "deletePreprompt", permissionAtom: () => alwaysAllowedAtom },
    updateMyMobileVisibility: {
      tag: "updateMyMobileVisibility",
      permissionAtom: () => alwaysAllowedAtom,
    },
    createMobilePairingLink: {
      tag: "createMobilePairingLink",
      permissionAtom: () => alwaysAllowedAtom,
    },
    listMyMobilePairingLinks: {
      tag: "listMyMobilePairingLinks",
      permissionAtom: () => alwaysAllowedAtom,
    },
    revokeMyMobilePairingLink: {
      tag: "revokeMyMobilePairingLink",
      permissionAtom: () => alwaysAllowedAtom,
    },
    readLocalGitHubShare: { tag: "readLocalGitHubShare", permissionAtom: () => alwaysAllowedAtom },
    saveLocalGitHubShare: { tag: "saveLocalGitHubShare", permissionAtom: () => alwaysAllowedAtom },
    clearLocalGitHubShare: {
      tag: "clearLocalGitHubShare",
      permissionAtom: () => alwaysAllowedAtom,
    },
    connectMyGitHub: { tag: "connectMyGitHub", permissionAtom: () => alwaysAllowedAtom },
    disconnectMyGitHub: { tag: "disconnectMyGitHub", permissionAtom: () => alwaysAllowedAtom },
    setAutomationGitHub: { tag: "setAutomationGitHub", permissionAtom: () => alwaysAllowedAtom },
    clearAutomationGitHub: {
      tag: "clearAutomationGitHub",
      permissionAtom: () => alwaysAllowedAtom,
    },
    setGitHubAppConfig: { tag: "setGitHubAppConfig", permissionAtom: () => alwaysAllowedAtom },
    clearGitHubAppConfig: { tag: "clearGitHubAppConfig", permissionAtom: () => alwaysAllowedAtom },
    startGitHubOAuth: { tag: "startGitHubOAuth", permissionAtom: () => alwaysAllowedAtom },
    completeGitHubOAuth: { tag: "completeGitHubOAuth", permissionAtom: () => alwaysAllowedAtom },
    startGitHubDeviceFlow: {
      tag: "startGitHubDeviceFlow",
      permissionAtom: () => alwaysAllowedAtom,
    },
    pollGitHubDeviceFlow: { tag: "pollGitHubDeviceFlow", permissionAtom: () => alwaysAllowedAtom },
    cancelGitHubDeviceFlow: {
      tag: "cancelGitHubDeviceFlow",
      permissionAtom: () => alwaysAllowedAtom,
    },
    listGitHubRepositories: {
      tag: "listGitHubRepositories",
      permissionAtom: () => alwaysAllowedAtom,
    },
  } as never,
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
    const mock = vi.fn(async (args: { environmentId: EnvironmentId; input: unknown }) => {
      const tag =
        command && typeof command === "object" && "tag" in command
          ? (command as { readonly tag?: string }).tag
          : undefined;
      if (tag === "createView")
        return AsyncResult.success({ ...teamStateA.views[0]!, name: "Shared knowledge" });
      if (tag === "setPublicServerUrl") return mockState.setPublicServerUrlHandler(args);
      if (tag === "setMemberPassword") return mockState.setMemberPasswordHandler(args);
      if (tag === "createInvite") {
        return mockState.createInviteHandler(args);
      }
      if (tag === "updateMyMobileVisibility") {
        return mockState.updateMobileVisibilityHandler(args);
      }
      if (tag === "createMobilePairingLink") {
        return mockState.createMobilePairingHandler(args);
      }
      if (tag === "listMyMobilePairingLinks") {
        return (
          mockState.listMobilePairingsHandler(args) ?? AsyncResult.success({ pairingLinks: [] })
        );
      }
      if (tag === "revokeMyMobilePairingLink") {
        return mockState.revokeMobilePairingHandler(args);
      }
      if (tag === "setGitHubAppConfig") {
        return mockState.setGitHubAppConfigHandler(args);
      }
      if (tag === "clearGitHubAppConfig") {
        return mockState.clearGitHubAppConfigHandler(args);
      }
      if (tag === "startGitHubOAuth") {
        return mockState.startGitHubOAuthHandler(args);
      }
      if (tag === "completeGitHubOAuth") {
        return mockState.completeGitHubOAuthHandler(args);
      }
      if (tag === "startGitHubDeviceFlow") {
        return mockState.startGitHubDeviceFlowHandler(args);
      }
      if (tag === "pollGitHubDeviceFlow") {
        return mockState.pollGitHubDeviceFlowHandler(args);
      }
      if (tag === "cancelGitHubDeviceFlow") {
        return mockState.cancelGitHubDeviceFlowHandler(args);
      }
      if (tag === "listGitHubRepositories") {
        return (
          mockState.listGitHubRepositoriesHandler(args) ??
          Promise.resolve(AsyncResult.success({ repositories: [] }))
        );
      }
      if (tag === "leave") {
        return mockState.leaveTeamHandler(args);
      }
      if (tag === "deleteTeam") {
        return mockState.deleteTeamHandler(args);
      }
      if (tag === "removeLocalBinding") {
        return mockState.removeLocalBindingHandler(args);
      }
      if (tag === "environmentCatalog.remove") {
        return mockState.removeEnvironmentHandler(args);
      }
      if (tag === "startProviderInstall") {
        return mockState.startProviderInstallHandler(args) ?? AsyncResult.success(undefined);
      }
      if (tag === "cancelProviderInstall") {
        return mockState.cancelProviderInstallHandler(args) ?? AsyncResult.success(undefined);
      }
      return AsyncResult.success(undefined);
    });
    return mock;
  }) as never,
}));

const makeInviteResult = (token: string): TeamInviteCreatedResult => ({
  token,
  invite: {
    requiresPassword: false,
    id: TeamInviteId.make(`invite-${token}`),
    teamId: teamStateA.team!.id,
    role: "regular",
    prefilledPseudo: null,
    maxUses: 1,
    uses: 0,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdByMemberId: teamStateA.currentMember!.id,
    revokedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
});

describe("TeamsSettings", () => {
  it("generates dedicated Personal passwords, public invite URLs, and member resets", async () => {
    const previous = teamStateA.team;
    const previousMembers = teamStateA.members;
    const previousTeamB = teamStateB.team;
    (teamStateB as { team: typeof previousTeamB }).team = {
      ...previousTeamB!,
      teamType: "personal",
      creatorMemberId: teamStateB.currentMember!.id,
      publicServerUrl: "https://public-b.example.com",
    };
    const creator = teamStateA.currentMember!;
    const team = {
      ...previous!,
      teamType: "personal" as const,
      creatorMemberId: creator.id,
      publicServerUrl: "https://public.example.com",
    };
    (teamStateA as { team: typeof team }).team = team;
    const colleague = {
      ...creator,
      id: TeamMemberId.make("password-colleague"),
      pseudo: "bob" as TeamPseudo,
      role: "regular" as const,
    };
    (teamStateA as { members: typeof previousMembers }).members = [creator, colleague];
    mockState.createInviteHandler
      .mockReset()
      .mockResolvedValue(AsyncResult.success(makeInviteResult("dedicated-invite")));
    mockState.setPublicServerUrlHandler.mockReset().mockResolvedValue(AsyncResult.success(team));
    mockState.setMemberPasswordHandler
      .mockReset()
      .mockResolvedValue(AsyncResult.success(colleague));
    try {
      await using screen = await render(<TeamsSettings />);
      expect(screen.getByTestId("team-invite-role-select").query()).toBeNull();
      expect(screen.getByTestId("team-member-role-select-bob").query()).toBeNull();
      await expect.element(screen.getByText("Creator", { exact: true }).first()).toBeVisible();
      await expect.element(screen.getByText("Member", { exact: true }).first()).toBeVisible();
      await screen.getByLabelText("Public server URL (HTTPS)").fill("https://public.example.com/");
      await screen.getByRole("button", { name: "Save", exact: true }).last().click();
      expect(mockState.setPublicServerUrlHandler).toHaveBeenCalledWith({
        environmentId: envA,
        input: { publicServerUrl: "https://public.example.com/" },
      });
      await expect
        .element(screen.getByLabelText("Public server URL (HTTPS)"))
        .toHaveValue("https://public.example.com");
      await screen
        .getByLabelText("Public server URL (HTTPS)")
        .fill("https://unsaved-a.example.com");
      await screen.getByTestId("team-server-select").click();
      await screen.getByRole("option", { name: /Server B/ }).click();
      await expect
        .element(screen.getByLabelText("Public server URL (HTTPS)"))
        .toHaveValue("https://public-b.example.com");
      await screen
        .getByLabelText("Public server URL (HTTPS)")
        .fill("https://unsaved-b.example.com");
      await screen.getByTestId("team-server-select").click();
      await screen.getByRole("option", { name: /Server A/ }).click();
      await expect
        .element(screen.getByLabelText("Public server URL (HTTPS)"))
        .toHaveValue("https://public.example.com");
      await screen.getByTestId("team-invite-open-form").click();
      await screen.getByRole("button", { name: "Generate password", exact: true }).click();
      const password = (screen.getByLabelText("Member password").query() as HTMLInputElement).value;
      expect(password).toHaveLength(20);
      await expect.element(screen.getByTestId("team-invite-max-uses-input")).toBeDisabled();
      await screen.getByTestId("team-invite-create").click();
      expect(mockState.createInviteHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ password, maxUses: 1, role: "regular" }),
        }),
      );
      await expect
        .element(screen.getByTestId("team-invite-deeplink"))
        .toHaveValue(expect.stringContaining("public.example.com"));
      expect(
        (screen.getByTestId("team-invite-deeplink").query() as HTMLInputElement).value,
      ).not.toContain(password);
      await screen.getByRole("button", { name: "Reset password", exact: true }).click();
      await screen.getByLabelText("Member password").first().fill("replacement-password");
      await screen.getByRole("button", { name: "Reset password", exact: true }).click();
      expect(mockState.setMemberPasswordHandler).toHaveBeenCalledWith({
        environmentId: envA,
        input: { memberId: colleague.id, password: "replacement-password" },
      });
    } finally {
      (teamStateA as { team: typeof previous }).team = previous;
      (teamStateA as { members: typeof previousMembers }).members = previousMembers;
      (teamStateB as { team: typeof previousTeamB }).team = previousTeamB;
    }
  });

  it("shows Personal Team settings and hides shared provider controls", async () => {
    const previous = teamStateA.team;
    (teamStateA as { team: typeof previous }).team = { ...previous!, teamType: "personal" };
    try {
      await using screen = await render(<TeamsSettings />);
      await expect
        .element(screen.getByText("Personal Team", { exact: true }).first())
        .toBeVisible();
      expect(screen.getByTestId("team-delete-open-button").query()).toBeNull();
      await screen.getByTestId("teams-tab-providers").click();
      await expect
        .element(screen.getByText("Share knowledge, not subscriptions", { exact: true }))
        .toBeVisible();
      expect(screen.getByTestId("team-provider-add-open").query()).toBeNull();
      await screen.getByTestId("teams-tab-skills").click();
      await expect
        .element(
          screen.getByText(
            "Personal Team agent instructions require individual owner approval through Cross-Thread Notes. Shared skills and pre-prompts are unavailable.",
          ),
        )
        .toBeVisible();
      expect(screen.getByTestId("team-preprompt-add-open").query()).toBeNull();
    } finally {
      (teamStateA as { team: typeof previous }).team = previous;
    }
  });

  it("hides host GitHub and View administration from a promoted Personal owner", async () => {
    const previous = teamStateA.team;
    (teamStateA as { team: typeof previous }).team = {
      ...previous!,
      teamType: "personal",
      creatorMemberId: TeamMemberId.make("different-creator"),
    };
    try {
      await using screen = await render(<TeamsSettings />);
      await screen.getByTestId("teams-tab-providers").click();
      expect(screen.getByTestId("team-my-github-status").query()).toBeNull();
      expect(screen.getByText("Your GitHub identity", { exact: true }).query()).toBeNull();
      await screen.getByTestId("teams-tab-access").click();
      expect(screen.getByTestId("team-view-create-open").query()).toBeNull();
      expect(screen.getByTestId("team-view-edit-Default").query()).toBeNull();
    } finally {
      (teamStateA as { team: typeof previous }).team = previous;
    }
  });

  it("keeps the immutable Personal creator's leave action disabled with another owner", async () => {
    const previousTeam = teamStateA.team;
    const previousMembers = teamStateA.members;
    const currentMember = teamStateA.currentMember!;
    (teamStateA as { team: typeof previousTeam }).team = {
      ...previousTeam!,
      teamType: "personal",
      creatorMemberId: currentMember.id,
    };
    (teamStateA as { members: typeof previousMembers }).members = [
      currentMember,
      {
        ...currentMember,
        id: TeamMemberId.make("promoted-owner"),
        pseudo: "colleague" as TeamPseudo,
      },
    ];
    try {
      await using screen = await render(<TeamsSettings />);
      await expect.element(screen.getByTestId("team-leave-button")).toBeDisabled();
      await expect.element(screen.getByTestId("team-delete-open-button")).toBeVisible();
      await screen.getByTestId("teams-tab-providers").click();
      await expect.element(screen.getByTestId("team-my-github-status")).toBeVisible();
    } finally {
      (teamStateA as { team: typeof previousTeam }).team = previousTeam;
      (teamStateA as { members: typeof previousMembers }).members = previousMembers;
    }
  });

  it("opens a targeted server from a GitHub reconnect action", async () => {
    await using screen = await render(<TeamsSettings initialEnvironmentId={envC} />);
    await expect.element(screen.getByTestId("team-server-select")).toHaveTextContent("Server C");
    await screen.getByTestId("teams-tab-providers").click();
    await expect.element(screen.getByTestId("team-my-github-token-input")).toBeVisible();
    expect(screen.getByTestId("team-automation-github-token-input").query()).toBeNull();
  });

  it("scopes generated invite links to their originating server after switching servers", async () => {
    mockState.createInviteHandler.mockResolvedValueOnce(
      AsyncResult.success(makeInviteResult("t3team_server_a_after")),
    );

    await using screen = await render(<TeamsSettings />);

    await screen.getByTestId("team-invite-open-form").click();
    await screen.getByTestId("team-invite-create").click();
    await expect.element(screen.getByTestId("team-invite-generated")).toBeVisible();
    await expect
      .element(screen.getByTestId("team-invite-deeplink"))
      .toHaveValue(
        `t3code-team://team/join?server=${encodeURIComponent(urlA)}&token=t3team_server_a_after`,
      );

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server B/ }).click();

    expect(screen.getByTestId("team-invite-generated").query()).toBeNull();

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server A/ }).click();

    await expect.element(screen.getByTestId("team-invite-generated")).toBeVisible();
    await expect
      .element(screen.getByTestId("team-invite-deeplink"))
      .toHaveValue(
        `t3code-team://team/join?server=${encodeURIComponent(urlA)}&token=t3team_server_a_after`,
      );
  });

  it("never pairs server A's pending invite token with server B's URL when switching mid-flight", async () => {
    let resolveInvite!: (value: AsyncResult.AsyncResult<TeamInviteCreatedResult, unknown>) => void;
    mockState.createInviteHandler.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInvite = resolve;
        }),
    );

    await using screen = await render(<TeamsSettings />);

    await screen.getByTestId("team-invite-open-form").click();
    await screen.getByTestId("team-invite-create").click();

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server B/ }).click();

    resolveInvite(AsyncResult.success(makeInviteResult("t3team_server_a_inflight")));
    // Switching servers resets transient form state; reopening on Server B shows an enabled button.
    await screen.getByTestId("team-invite-open-form").click();
    await expect.element(screen.getByTestId("team-invite-create")).toBeEnabled();

    expect(screen.getByTestId("team-invite-generated").query()).toBeNull();

    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server A/ }).click();

    await expect.element(screen.getByTestId("team-invite-generated")).toBeVisible();
    await expect
      .element(screen.getByTestId("team-invite-deeplink"))
      .toHaveValue(
        `t3code-team://team/join?server=${encodeURIComponent(urlA)}&token=t3team_server_a_inflight`,
      );
  });

  it("generates a member-bound mobile pairing code and updates mobile visibility preference", async () => {
    mockState.createMobilePairingHandler.mockResolvedValueOnce(
      AsyncResult.success({
        id: "pair-mobile-1",
        credential: "ABCD-EFGH-IJKL",
        label: "Alice iPhone",
        scopes: [],
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
    );
    mockState.updateMobileVisibilityHandler.mockResolvedValueOnce(
      AsyncResult.success({
        ...teamStateA.currentMember!,
        upstreamClientThreadVisibility: "all_accessible",
      }),
    );

    await using screen = await render(<TeamsSettings />);

    await expect.element(screen.getByTestId("team-mobile-compat-section")).toBeVisible();
    await screen.getByTestId("team-mobile-pairing-label-input").fill("Alice iPhone");
    await screen.getByTestId("team-mobile-pairing-create").click();

    await expect.element(screen.getByTestId("team-mobile-pairing-generated")).toBeVisible();
    await expect
      .element(screen.getByTestId("team-mobile-pairing-code"))
      .toHaveValue("ABCD-EFGH-IJKL");
    await expect.element(screen.getByTestId("team-mobile-pairing-qr")).toBeVisible();

    await screen.getByTestId("team-mobile-visibility-select").click();
    await screen.getByRole("option", { name: "All accessible team threads" }).click();

    expect(mockState.updateMobileVisibilityHandler).toHaveBeenCalledWith({
      environmentId: envA,
      input: { upstreamClientThreadVisibility: "all_accessible" },
    });
  });

  it("shows member GitHub identity controls for all roles, restricts team automation GitHub to owner/admin, and clears unsaved PAT inputs on server switch", async () => {
    await using screen = await render(<TeamsSettings />);
    await screen.getByTestId("teams-tab-providers").click();

    // Server A is owner -> sees both personal member GitHub identity and admin-only automation account.
    const tokenInputA = screen.getByTestId("team-my-github-token-input");
    await expect.element(tokenInputA).toBeVisible();
    await expect.element(screen.getByTestId("team-automation-github-token-input")).toBeVisible();
    await tokenInputA.fill("github_pat_server_a_unsaved");
    await expect.element(tokenInputA).toHaveValue("github_pat_server_a_unsaved");

    // Switch to Server C where current member is regular -> unsaved PAT is cleared, personal GitHub shown, automation hidden.
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server C/ }).click();

    const tokenInputC = screen.getByTestId("team-my-github-token-input");
    await expect.element(tokenInputC).toBeVisible();
    await expect.element(tokenInputC).toHaveValue("");
    expect(screen.getByTestId("team-automation-github-token-input").query()).toBeNull();
  });

  it("lets owner configure GitHub App OAuth with callback URL helper, hides admin form from regular members, and surfaces one-click OAuth, device code, and reconnect required states", async () => {
    mockState.setGitHubAppConfigHandler.mockReset().mockResolvedValueOnce(
      AsyncResult.success({
        enabled: true,
        mode: "github_app",
        clientId: "Iv1.testapp",
        webBaseUrl: "https://github.com",
        apiBaseUrl: "https://api.github.com",
        scopes: "",
        hasClientSecret: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    mockState.startGitHubDeviceFlowHandler.mockReset().mockResolvedValueOnce(
      AsyncResult.success({
        deviceFlowId: "ghdev_test_1",
        userCode: "WXYZ-1234",
        verificationUri: "https://github.com/login/device",
        expiresAt: "2099-01-01T00:00:00.000Z",
        intervalSeconds: 30,
      }),
    );
    mockState.cancelGitHubDeviceFlowHandler
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success({ cancelled: true }));

    const prevConfigC = teamStateC.githubAppConfig;
    const prevIdentityC = teamStateC.myGitHubIdentity;
    (teamStateC as { githubAppConfig: TeamEnvironmentState["githubAppConfig"] }).githubAppConfig = {
      enabled: true,
      mode: "github_app",
      clientId: "Iv1.gamma",
      webBaseUrl: "https://github.com",
      apiBaseUrl: "https://api.github.com",
      scopes: "",
      hasClientSecret: true,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    (
      teamStateC as { myGitHubIdentity: TeamEnvironmentState["myGitHubIdentity"] }
    ).myGitHubIdentity = {
      authMethod: "github_app",
      githubLogin: "bob-gh",
      githubName: "Bob Dev",
      githubEmail: "bob@example.com",
      apiBaseUrl: "https://api.github.com",
      connectedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      needsReconnect: true,
      reconnectReason: "GitHub authorization was revoked.",
    };

    try {
      await using screen = await render(<TeamsSettings />);
      await screen.getByTestId("teams-tab-providers").click();

      // Owner on Server A sees the GitHub OAuth / GitHub App configuration form & callback URL helper,
      // and OAuth scopes input is hidden in github_app mode.
      await expect
        .element(screen.getByTestId("team-github-app-callback-url"))
        .toHaveValue(`${urlA}/api/team/github/oauth/callback`);
      expect(screen.getByTestId("team-github-app-scopes-input").query()).toBeNull();
      await screen.getByTestId("team-github-app-client-id-input").fill("Iv1.testapp");
      await screen.getByTestId("team-github-app-client-secret-input").fill("secret_123");
      await screen.getByTestId("team-github-app-save").click();

      expect(mockState.setGitHubAppConfigHandler).toHaveBeenCalledWith({
        environmentId: envA,
        input: expect.objectContaining({
          mode: "github_app",
          clientId: "Iv1.testapp",
          clientSecret: "secret_123",
          enabled: true,
        }),
      });

      // Switch to Server C (regular member) -> admin OAuth config form is hidden,
      // member sees Reconnect required badge/banner + Sign in with GitHub + Use device code,
      // shared Git commit author toggle is visible, and PAT form is collapsed behind a disclosure.
      await screen.getByTestId("team-server-select").click();
      await screen.getByRole("option", { name: /Server C/ }).click();

      expect(screen.getByTestId("team-github-app-form").query()).toBeNull();
      await expect
        .element(screen.getByTestId("team-my-github-status"))
        .toHaveTextContent("Reconnect required");
      await expect
        .element(screen.getByTestId("team-my-github-reconnect-banner"))
        .toHaveTextContent("GitHub authorization was revoked.");
      await expect.element(screen.getByTestId("team-my-github-oauth-signin")).toBeVisible();
      await expect.element(screen.getByTestId("team-my-github-author-toggle")).toBeVisible();
      await expect.element(screen.getByTestId("team-my-github-pat-disclosure")).toBeVisible();
      expect(screen.getByTestId("team-my-github-token-input").query()).toBeNull();

      // Start device code flow and verify user code renders and can be cancelled cleanly.
      await screen.getByTestId("team-my-github-device-signin").click();
      await expect
        .element(screen.getByTestId("team-my-github-device-code"))
        .toHaveTextContent("WXYZ-1234");
      await screen.getByTestId("team-my-github-device-cancel").click();
      expect(mockState.cancelGitHubDeviceFlowHandler).toHaveBeenCalledWith({
        environmentId: envC,
        input: { deviceFlowId: "ghdev_test_1" },
      });
    } finally {
      (teamStateC as { githubAppConfig: TeamEnvironmentState["githubAppConfig"] }).githubAppConfig =
        prevConfigC;
      (
        teamStateC as { myGitHubIdentity: TeamEnvironmentState["myGitHubIdentity"] }
      ).myGitHubIdentity = prevIdentityC;
    }
  });

  it("renders human-readable SelectValue labels, locked edit ID, clearSecret switch, and API-only provider configuration in Providers & Skills tabs", async () => {
    const existingProvider: TeamProvider = {
      id: TeamProviderId.make("provider-claude-main"),
      teamId: teamStateA.team!.id,
      providerInstanceId: ProviderInstanceId.make("team-claude-main"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Team Claude",
      deliveryStrategy: "proxy",
      upstreamBaseUrl: "https://api.anthropic.com",
      apiKeyHeader: null,
      apiKeyPrefix: null,
      hasSecret: true,
      config: {},
      enabled: true,
      updatedByMemberId: teamStateA.currentMember!.id,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const prevProvidersA = teamStateA.providers;
    (teamStateA as { providers: ReadonlyArray<TeamProvider> }).providers = [existingProvider];

    try {
      await using screen = await render(<TeamsSettings />);

      // Providers tab: open creation form and verify human-readable <SelectValue> labels (never raw IDs).
      await screen.getByTestId("teams-tab-providers").click();
      await screen.getByTestId("team-provider-add-open").click();
      await expect
        .element(screen.getByTestId("team-provider-driver-select"))
        .toHaveTextContent("Claude Code");
      await expect
        .element(screen.getByTestId("team-provider-strategy-select"))
        .toHaveTextContent("Team proxy (API key)");

      // Edit existing API proxy provider -> ID input is disabled, clearSecret switch is shown,
      // and manual OAuth inputs are collapsed by default.
      await screen.getByTestId("team-provider-edit-team-claude-main").click();
      await expect.element(screen.getByTestId("team-provider-id-input")).toBeDisabled();
      await expect
        .element(screen.getByTestId("team-provider-strategy-select"))
        .toHaveTextContent("Team proxy (API key)");
      await expect.element(screen.getByTestId("team-provider-clear-secret-switch")).toBeVisible();
      expect(screen.getByTestId("team-provider-manual-oauth-fields").query()).toBeNull();

      // Skills & Pre-prompts tab: verify human-readable <SelectValue> labels.
      await screen.getByTestId("teams-tab-skills").click();
      await screen.getByTestId("team-skill-add-open").click();
      await expect
        .element(screen.getByTestId("team-skill-driver-select"))
        .toHaveTextContent("All providers (*)");
      await screen.getByTestId("team-preprompt-add-open").click();
      await expect
        .element(screen.getByTestId("team-preprompt-driver-select"))
        .toHaveTextContent("All providers (*)");
      await expect
        .element(screen.getByTestId("team-preprompt-scope-select"))
        .toHaveTextContent("Thread start (prefix-cached)");
    } finally {
      (teamStateA as { providers: ReadonlyArray<TeamProvider> }).providers = prevProvidersA;
    }
  });

  it("supports invite maxUses/expiresInHours, manual join button, Leave Team, and typed Delete Team confirmation", async () => {
    mockState.createInviteHandler
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success(makeInviteResult("t3team_multi")));
    mockState.confirmDialogHandler.mockReset().mockResolvedValue(true);
    mockState.leaveTeamHandler
      .mockReset()
      .mockResolvedValueOnce(
        AsyncResult.success({ left: true, memberId: teamStateC.currentMember!.id }),
      );
    mockState.deleteTeamHandler
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success({ deleted: true, teamId: teamStateA.team!.id }));
    mockState.removeLocalBindingHandler
      .mockReset()
      .mockResolvedValue(AsyncResult.success(undefined));
    mockState.removeEnvironmentHandler
      .mockReset()
      .mockResolvedValue(AsyncResult.success(undefined));

    await using screen = await render(<TeamsSettings />);

    // Manual join button opens TeamJoinDialog without needing a pasted invite URL.
    await expect.element(screen.getByTestId("team-join-manual-open")).toBeVisible();

    // WAI-ARIA tabpanel association & keyboard navigation (ArrowRight moves to Access & Environments).
    await expect.element(screen.getByRole("tabpanel")).toBeVisible();
    const overviewTab = screen.getByTestId("teams-tab-overview");
    await overviewTab.click();
    await expect.element(overviewTab).toHaveAttribute("aria-selected", "true");
    await expect.element(overviewTab).toHaveAttribute("tabindex", "0");
    await expect.element(screen.getByTestId("teams-tab-access")).toHaveAttribute("tabindex", "-1");

    // Invite form exposes maxUses and expiresInHours.
    await screen.getByTestId("team-invite-open-form").click();
    await screen.getByTestId("team-invite-max-uses-input").fill("5");
    await screen.getByTestId("team-invite-expiry-select").click();
    await screen.getByRole("option", { name: "24 hours" }).click();
    await screen.getByTestId("team-invite-create").click();
    expect(mockState.createInviteHandler).toHaveBeenCalledWith({
      environmentId: envA,
      input: expect.objectContaining({
        maxUses: 5,
        expiresInHours: 24,
      }),
    });

    // Server A: sole active owner cannot click Leave Team, but CAN open typed Delete Team dialog.
    await expect.element(screen.getByTestId("team-leave-button")).toBeDisabled();
    await screen.getByTestId("team-delete-open-button").click();
    await expect.element(screen.getByTestId("team-delete-confirm-dialog")).toBeVisible();
    await expect.element(screen.getByTestId("team-delete-confirm-submit")).toBeDisabled();
    await screen.getByTestId("team-delete-confirm-input").fill("Team Alpha");
    await expect.element(screen.getByTestId("team-delete-confirm-submit")).toBeEnabled();
    await screen.getByTestId("team-delete-confirm-submit").click();
    expect(mockState.deleteTeamHandler).toHaveBeenCalledWith({
      environmentId: envA,
      input: { confirmTeamName: "Team Alpha" },
    });

    // Server C: regular member CAN click Leave Team (uses confirm dialog, no Delete Team button).
    await screen.getByTestId("team-server-select").click();
    await screen.getByRole("option", { name: /Server C/ }).click();
    expect(screen.getByTestId("team-delete-open-button").query()).toBeNull();
    await expect.element(screen.getByTestId("team-leave-button")).toBeEnabled();
    await screen.getByTestId("team-leave-button").click();
    expect(mockState.confirmDialogHandler).toHaveBeenCalled();
    expect(mockState.leaveTeamHandler).toHaveBeenCalledWith({
      environmentId: envC,
      input: {},
    });
  });
});

vi.mock("./useDirectTeamWeb", () => ({ useDirectTeamWeb: () => false }));

vi.mock("./MemberSignInLink", () => ({ MemberSignInLink: () => null }));

describe("Personal Team Views", () => {
  it("keeps read access editable and permits saving and cancelling read-only sharing", async () => {
    await using screen = await render(
      <TeamViewsSettingsSection
        environmentId={envA}
        teamType="personal"
        creatorMemberId={teamStateA.currentMember!.id}
        currentMember={teamStateA.currentMember}
        members={teamStateA.members}
        memberById={teamStateA.memberById}
        views={teamStateA.views}
      />,
    );
    await screen.getByTestId("team-view-create-open").click();
    expect(screen.getByTestId("team-view-post-role-regular").query()).toBeNull();
    expect(screen.getByTestId("team-view-read-role-owner").query()).toBeNull();
    expect(screen.getByTestId("team-view-read-role-regular").query()).toBeNull();
    await expect.element(screen.getByTestId("team-view-read-everyone")).toBeChecked();
    await screen.getByTestId("team-view-read-everyone").click();
    await expect.element(screen.getByTestId("team-view-read-everyone")).not.toBeChecked();
    await expect.element(screen.getByTestId("team-view-cancel")).toBeEnabled();
    await screen.getByTestId("team-view-cancel").click();
    expect(screen.getByTestId("team-view-save").query()).toBeNull();
    await screen.getByTestId("team-view-create-open").click();
    await screen.getByTestId("team-view-name-input").fill("Shared knowledge");
    await expect.element(screen.getByTestId("team-view-save")).toBeEnabled();
    await screen.getByTestId("team-view-save").click();
    await expect.poll(() => screen.getByTestId("team-view-save").query()).toBeNull();
  });
});

describe("Team provider runtime installation", () => {
  it("offers inline install with live progress in ProviderStatusBanner and Install on this device in TeamProvidersSettingsSection", async () => {
    const teamId = teamStateA.team!.id;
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
      updatedByMemberId: teamStateA.currentMember!.id,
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

    using _cleanup = {
      [Symbol.dispose]() {
        mockState.primaryEnvironmentId = null;
        mockState.hasProvidersManageScope = false;
        mockState.providersByEnvAtoms.clear();
        mockState.installStateAtoms.clear();
        mockState.startProviderInstallHandler.mockReset();
        mockState.cancelProviderInstallHandler.mockReset();
      },
    };

    mockState.primaryEnvironmentId = envLocal;
    mockState.hasProvidersManageScope = true;
    mockState.providersByEnvAtoms.set(envLocal, localProvidersAtom);
    mockState.installStateAtoms.set(installKey, installAtom);

    // 1. ProviderStatusBanner renders direct inline Install button (not dead-end Open provider setup).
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
    const onOpenSetup = vi.fn();
    await using bannerScreen = await render(
      <AppAtomRegistryProvider>
        <ProviderStatusBanner
          environmentId={envLocal}
          status={missingLocalAntigravity}
          onDismiss={vi.fn()}
          onOpenProviderSetup={onOpenSetup}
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

    // Vendor-script phase (0 bytes / null total) shows "Installing…" rather than "Downloading 0.0 MB.".
    appAtomRegistry.set(
      installAtom,
      AsyncResult.success<ProviderInstallState | null>({
        driver: ProviderDriverKind.make("antigravity"),
        phase: "downloading",
        operationId: "op-agy-1",
        version: null,
        installedVersion: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: "Running the Antigravity installer.",
        source: "local",
        canRemove: false,
      }),
    );
    await expect.element(bannerScreen.getByText("Installing…")).toBeVisible();

    // Managed download progress and Cancel action appear while downloading bytes.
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

    // Post-install succeeded state for the started operation keeps "Checking Antigravity." spinner
    // instead of re-enabling Install while provider models refresh.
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

    // Failed install surfaces the failure alert alongside the retry button.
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

    // 2. TeamProvidersSettingsSection surfaces "Not installed on this device" + "Install on this device",
    // and gates "Install on Team Server" on singleAccountMode (hidden on hub-only servers).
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
          currentMember={teamStateA.currentMember}
          memberById={teamStateA.memberById}
          providers={[teamAntigravity]}
          singleAccountMode={false}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(settingsScreen.getByText("Not installed on this device")).toBeVisible();
    expect(settingsScreen.getByText("Not installed on Team Server").query()).toBeNull();
    const localInstallBtn = settingsScreen.getByTestId(
      `team-provider-install-${envLocal}-${virtualAntigravityId}`,
    );
    await expect.element(localInstallBtn).toHaveTextContent("Install on this device");
    await localInstallBtn.click();
    expect(mockState.startProviderInstallHandler).toHaveBeenCalledWith({
      environmentId: envLocal,
      input: { instanceId: virtualAntigravityId },
    });

    await settingsScreen.rerender(
      <AppAtomRegistryProvider>
        <TeamProvidersSettingsSection
          environmentId={envA}
          teamId={teamId}
          currentMember={teamStateA.currentMember}
          memberById={teamStateA.memberById}
          providers={[teamAntigravity]}
          singleAccountMode={true}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(settingsScreen.getByText("Not installed on Team Server")).toBeVisible();
    await expect
      .element(settingsScreen.getByTestId(`team-provider-install-${envA}-${virtualAntigravityId}`))
      .toHaveTextContent("Install on Team Server");
  });
});
