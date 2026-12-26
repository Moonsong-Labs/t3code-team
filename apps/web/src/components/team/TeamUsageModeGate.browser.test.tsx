import { RegistryContext } from "@effect/atom-react";
import {
  SshConnectionProfile,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { TeamId, TeamViewId } from "@t3tools/contracts/team";
import * as Option from "effect/Option";
import { useEffect } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render, stubGlobal } from "../../../test/render";
import {
  DeferredElectronManagedAuthShell,
  useDeferredElectronClerk,
  type ElectronManagedAuthShellProps,
} from "../clerk/deferredElectronClerk";
import { DesktopSignInStep } from "../onboarding/DesktopSignInStep";
import { toastManager } from "../ui/toast";
import { TeamUsageModeGate } from "./TeamUsageModeGate";
import { UpstreamMigrationSettings } from "./UpstreamSetup";
import { closeTeamJoinDialog, openTeamJoinDialog } from "./teamJoinDialogState";

const mocks = vi.hoisted(() => ({
  settings: null as unknown as typeof DEFAULT_CLIENT_SETTINGS,
  teamStates: new Map<EnvironmentId, TeamEnvironmentState>(),
  environments: [] as Array<{
    environmentId: EnvironmentId;
    label?: string;
    entry?: ConnectionCatalogEntry;
    connection: {
      phase: "connected" | "connecting" | "reconnecting" | "error";
      error?: string | null;
    };
  }>,
  save: vi.fn(),
  retry: vi.fn(),
}));

vi.mock(import("~/env"), () => ({ isElectron: true }));
vi.mock(import("../settings/settingsLayout"), () => ({
  SettingsRow: (({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) => (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  )) as never,
}));
vi.mock(import("~/hooks/useSettings"), () => ({
  useClientSettings: ((selector?: (s: typeof DEFAULT_CLIENT_SETTINGS) => unknown) => {
    const current = mocks.settings ?? DEFAULT_CLIENT_SETTINGS;
    return selector ? selector(current) : current;
  }) as never,
  useClientSettingsHydrated: () => true,
  useClientSettingsHydrationStatus: () => "ready",
  updateClientSettings: (patch: unknown) => mocks.save(patch),
}));
vi.mock(import("~/state/team"), () => ({
  useTeamStatesByEnvironment: () => mocks.teamStates,
}));
vi.mock(import("./TeamWorkspaceBar"), () => ({
  useWorkspaceTeams: () =>
    [...mocks.teamStates.values()].flatMap((state) => (state.team ? [state.team] : [])),
}));
vi.mock(import("~/state/environments"), () => ({
  usePrimaryEnvironmentId: () => null,
  useEnvironments: (() => ({
    environments: mocks.environments.map((environment) => ({
      entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" }, profile: Option.none() },
      ...environment,
    })),
    isReady: true,
  })) as never,
}));
vi.mock(import("~/connection/catalog"), () => ({
  environmentCatalog: { retryNow: "retry" } as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => mocks.retry) as never,
}));
vi.mock(import("./useDirectTeamWeb"), () => ({
  useDirectTeamWeb: () => false,
  usePrimaryTeamWebPending: () => false,
}));
vi.mock(import("./TeamsSettings"), () => ({
  TeamsSettings: (props: {
    onInitializingChange?: (initializing: boolean) => void;
    onInitialized?: () => void;
  }) => (
    <div>
      <span>Create form</span>
      <button data-testid="begin-create" onClick={() => props.onInitializingChange?.(true)}>
        Begin create
      </button>
      <button
        data-testid="finish-create"
        onClick={() => {
          props.onInitializingChange?.(false);
          props.onInitialized?.();
        }}
      >
        Finish create
      </button>
    </div>
  ),
}));
vi.mock(import("../settings/AddEnvironmentDialog"), () => ({
  AddEnvironmentDialog: (() => null) as never,
}));
vi.mock(import("./TeamJoinForm"), () => ({
  TeamJoinForm: ((props: {
    initialServerUrl: string;
    initialToken: string;
    initialPseudo: string | null;
    onSubmittingChange?: (submitting: boolean) => void;
    onJoined: () => void;
  }) => (
    <div>
      <span data-testid="invite">
        {props.initialServerUrl} {props.initialToken} {props.initialPseudo}
      </span>
      <button data-testid="begin-join" onClick={() => props.onSubmittingChange?.(true)}>
        Begin join
      </button>
      <button
        data-testid="finish-join"
        onClick={() => {
          props.onSubmittingChange?.(false);
          props.onJoined();
        }}
      >
        Finish join
      </button>
    </div>
  )) as never,
}));

const fixture = (requireConnectedEnvironment = false) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <style>{`[data-slot="dialog-viewport"]{position:fixed;inset:0;z-index:50}`}</style>
    <TeamUsageModeGate requireConnectedEnvironment={requireConnectedEnvironment} />
  </RegistryContext.Provider>
);

function setup() {
  mocks.settings = { ...DEFAULT_CLIENT_SETTINGS };
  mocks.teamStates = new Map();
  mocks.environments = [];
  mocks.retry.mockReset();
  mocks.save
    .mockReset()
    .mockImplementation(async (patch: Partial<typeof DEFAULT_CLIENT_SETTINGS>) => {
      mocks.settings = { ...mocks.settings, ...patch };
    });
  closeTeamJoinDialog();
  onTestFinished(() => closeTeamJoinDialog());
}

function makeHydratedTeamMap(env: EnvironmentId) {
  return new Map<EnvironmentId, TeamEnvironmentState>([
    [
      env,
      {
        ...EMPTY_TEAM_ENVIRONMENT_STATE,
        team: {
          creatorMemberId: null,
          teamType: "professional",
          id: TeamId.make("acme"),
          name: "Acme",
          defaultViewId: TeamViewId.make("default"),
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ],
  ]);
}

function makeUpstreamBridge(running = false) {
  const status = {
    detected: true,
    upstreamPath: "/isolated/upstream/userdata",
    dataFiles: ["statev2.sqlite"],
    electronProfiles: [],
    running,
    setupRequired: true,
    mode: null,
    completedAt: null,
    imported: false,
    hasLocalPersonalData: false,
    importAvailable: true,
  };
  const complete = vi.fn(async () => ({
    mode: "unified",
    imported: true,
    remoteEnvironmentsNeedingReauth: 2,
    restarted: true,
  }));
  const get = vi.fn(async () => ({ ...status }));
  const bridge = stubGlobal("desktopBridge", {
    getUpstreamMigrationStatus: get,
    completeUpstreamSetup: complete,
  });
  return { status, complete, get, [Symbol.dispose]: () => bridge[Symbol.dispose]() };
}

describe("TeamUsageModeGate interactive flows", () => {
  it("keeps a saved SSH team recoverable through retry, switch, invite, and back", async () => {
    setup();
    const environmentId = EnvironmentId.make("saved-team");
    const route = { environmentId, label: "build-server", connectionId: "ssh:team" };
    const server = {
      ...route,
      entry: {
        enabled: true,
        target: new SshConnectionTarget(route),
        profile: Option.some(
          new SshConnectionProfile({
            ...route,
            teamMember: true,
            target: { alias: route.label, hostname: "203.0.113.10", username: null, port: null },
          }),
        ),
      },
    };
    mocks.environments = [{ ...server, connection: { phase: "connecting", error: null } }];

    await using screen = await render(fixture(true));
    const gate = page.getByTestId("team-connection-gate");
    await gate.getByRole("button", { name: "Choose how to use T3 Code Team" }).click();
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await gate.getByRole("button", { name: "Choose how to use T3 Code Team" }).click();
    await page.getByTestId("team-usage-company").click();
    await screen.rerender(fixture(true));
    await expect.element(gate.getByText(route.label)).toBeVisible();

    mocks.environments = [{ ...server, connection: { phase: "error", error: "Transport error" } }];
    await screen.rerender(fixture(true));
    await expect.element(gate.getByRole("alert")).toHaveTextContent("Transport error");

    openTeamJoinDialog({
      serverUrl: "https://expired.example",
      token: "expired",
      prefilledPseudo: null,
    });
    await expect
      .element(page.getByTestId("invite"))
      .toHaveTextContent("https://expired.example expired");
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(gate.getByRole("alert")).toHaveTextContent("Transport error");

    await page.getByRole("button", { name: "Retry" }).click();
    expect(mocks.retry).toHaveBeenCalledWith(environmentId);

    await page.getByRole("button", { name: "Join another team" }).click();
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(gate).toBeVisible();
  });

  it("retains submitting Join and Create flows across team hydration until completion callbacks run", async () => {
    setup();
    mocks.settings = {
      ...mocks.settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const env = EnvironmentId.make("hub");

    // 1. Join submission stays mounted across hydration.
    await using joinScreen = await render(fixture());
    await page.getByTestId("begin-join").click();
    mocks.teamStates = makeHydratedTeamMap(env);
    await joinScreen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-join").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();

    // 2. Create submission stays mounted across hydration.
    mocks.teamStates = new Map();
    await joinScreen.rerender(fixture());
    await page.getByRole("tab", { name: "Create a new team" }).click();
    await page.getByTestId("begin-create").click();
    mocks.teamStates = makeHydratedTeamMap(env);
    await joinScreen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-create").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
  });

  it("re-enables choice buttons and displays an alert when saving usage mode fails, then recovers on retry", async () => {
    setup();
    const firstAttempt = Promise.withResolvers<void>();
    mocks.save.mockReturnValueOnce(firstAttempt.promise);

    await using screen = await render(fixture());
    const personalBtn = page.getByTestId("team-usage-personal");
    const companyBtn = page.getByTestId("team-usage-company");

    await personalBtn.click();
    await expect.element(personalBtn).toBeDisabled();
    await expect.element(companyBtn).toBeDisabled();

    firstAttempt.reject(new Error("Disk full"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not save your choice. Please try again.");
    await expect.element(personalBtn).toBeEnabled();
    await expect.element(companyBtn).toBeEnabled();

    await personalBtn.click();
    await screen.rerender(fixture());
    expect(page.getByTestId("team-usage-mode-gate").query()).toBeNull();
  });

  it("handles Electron UpstreamSetupGate running guard, IPC recovery, and late overwrite confirmation", async () => {
    setup();
    using bridge = makeUpstreamBridge(true);
    await using screen = await render(fixture());

    // Running upstream disables Unified import until "Check again" sees it stopped.
    await expect
      .element(page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }))
      .toBeDisabled();
    bridge.status.running = false;
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }))
      .toBeEnabled();

    // Unreadable upstream catalog keeps Separate option actionable.
    bridge.complete.mockRejectedValueOnce(
      new Error("The upstream connection catalog cannot be decrypted or imported."),
    );
    await page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }).click();
    await expect
      .element(
        page.getByRole("button", { name: "Separate app: Teams only (Recommended)", exact: true }),
      )
      .toBeEnabled();

    // Native status IPC failure offers non-blocking recovery to TeamUsageModeGate.
    bridge.get.mockRejectedValueOnce(new Error("unreadable preferences"));
    await screen.unmount();
    await using recoveryScreen = await render(fixture());
    await page.getByRole("button", { name: "Continue without importing", exact: true }).click();
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();

    // Late import in Settings confirms before overwriting local personal data.
    bridge.status.setupRequired = false;
    bridge.status.hasLocalPersonalData = true;
    bridge.get.mockResolvedValue({ ...bridge.status });
    bridge.complete.mockReset().mockResolvedValue({
      mode: "unified",
      imported: true,
      remoteEnvironmentsNeedingReauth: 0,
      restarted: true,
    });
    await recoveryScreen.rerender(<UpstreamMigrationSettings personalEnabled={false} />);
    await page
      .getByRole("button", { name: "Import data from upstream T3 Code", exact: true })
      .click();
    expect(bridge.complete).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Confirm import and restart", exact: true }).click();
    expect(bridge.complete).toHaveBeenCalledWith({ mode: "unified", allowOverwrite: true });
  });
});

describe("DeferredElectronManagedAuthShell & DesktopSignInStep", () => {
  it("opens DesktopSignInStep without a Clerk provider on a fresh desktop install", async () => {
    setup();
    using _bridge = stubGlobal("desktopBridge", {
      connectConfig: {
        clerkPublishableKey: "pk_test_example",
        clerkJwtTemplate: "t3",
        relayUrl: "https://relay.example.org",
      },
      getRelayTelemetryEnabled: () => false,
      getAppBranding: () => null,
      getLocalEnvironmentEnabled: () => true,
      getSystemLocale: () => null,
    });
    expect(isElectron && hasCloudPublicConfig()).toBe(true);
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <DeferredElectronManagedAuthShell publishableKey="unused">
          <DesktopSignInStep enabled>Set up agents</DesktopSignInStep>
        </DeferredElectronManagedAuthShell>
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("Set up agents")).toBeVisible();
  });

  it("recovers from a deferred Clerk shell chunk load failure and retries cleanly on the next click", async () => {
    setup();
    const openAuthPrompt = vi.fn();
    function MockShell({
      openSignInOnReady,
      onSignInOpened,
      onBridgeStateChange,
    }: ElectronManagedAuthShellProps) {
      useEffect(() => {
        onBridgeStateChange?.({
          isLoaded: true,
          isSignedIn: false,
          userId: null,
          treatPendingIsSignedIn: false,
          treatPendingUserId: null,
          loadFailed: false,
          getToken: async () => null,
          openAuthPrompt,
          openUserProfile: null,
        });
        if (openSignInOnReady) {
          openAuthPrompt();
          onSignInOpened?.();
        }
      }, [openSignInOnReady, onSignInOpened, onBridgeStateChange]);
      return <div data-testid="loaded-clerk-shell">Loaded Clerk shell</div>;
    }

    const loadShell = vi
      .fn<() => Promise<typeof MockShell>>()
      .mockRejectedValueOnce(new Error("ChunkLoadError"))
      .mockResolvedValueOnce(MockShell);

    function Trigger() {
      const { requestSignIn } = useDeferredElectronClerk();
      return (
        <button type="button" data-testid="sign-in-trigger" onClick={requestSignIn}>
          Sign in
        </button>
      );
    }

    await using screen = await render(
      <DeferredElectronManagedAuthShell publishableKey="pk_test" loadShell={loadShell}>
        <Trigger />
      </DeferredElectronManagedAuthShell>,
    );
    using toastSpy = vi.spyOn(toastManager, "add");

    // 1. First click fails chunk load -> shows error toast and does not mount shell.
    await screen.getByTestId("sign-in-trigger").click();
    await vi.waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(screen.getByTestId("loaded-clerk-shell").query()).toBeNull();

    // 2. Second click retries chunk load -> mounts shell and opens sign-in.
    await screen.getByTestId("sign-in-trigger").click();
    await expect.element(screen.getByTestId("loaded-clerk-shell")).toBeVisible();
    await vi.waitFor(() => expect(openAuthPrompt).toHaveBeenCalledTimes(1));
    expect(loadShell).toHaveBeenCalledTimes(2);

    // 3. Subsequent click invokes openAuthPrompt directly without re-loading the chunk.
    await screen.getByTestId("sign-in-trigger").click();
    expect(openAuthPrompt).toHaveBeenCalledTimes(2);
    expect(loadShell).toHaveBeenCalledTimes(2);
  });
});
