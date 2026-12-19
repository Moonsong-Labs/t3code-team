import { UpstreamMigrationSettings } from "./UpstreamSetup";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId, TeamId, TeamViewId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { TeamUsageModeGate } from "./TeamUsageModeGate";
import { closeTeamJoinDialog, openTeamJoinDialog } from "./teamJoinDialogState";
import "~/index.css";

let settings = { ...DEFAULT_CLIENT_SETTINGS };
let catalogReady = true;
let primaryTeamPending = false;
let teamStates = new Map<EnvironmentId, TeamEnvironmentState>();
let environments: Array<{
  environmentId: EnvironmentId;
  label?: string;
  entry?: ConnectionCatalogEntry;
  connection: {
    phase: "connected" | "connecting" | "reconnecting" | "error";
    error?: string | null;
  };
}> = [];
const save = vi.fn(async (patch) => {
  settings = { ...settings, ...patch };
});
vi.mock("../settings/settingsLayout", () => ({
  SettingsRow: ({ title, children }: { title: string; children?: React.ReactNode }) => (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  ),
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: () => settings,
  useClientSettingsHydrated: () => true,
  updateClientSettings: (patch: unknown) => save(patch),
}));
vi.mock("~/state/team", () => ({ useTeamStatesByEnvironment: () => teamStates }));
vi.mock("./TeamWorkspaceBar", () => ({
  useWorkspaceTeams: () =>
    [...teamStates.values()].flatMap((state) => (state.team ? [state.team] : [])),
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    environments: environments.map((environment) => ({
      entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" }, profile: Option.none() },
      ...environment,
    })),
    isReady: catalogReady,
  }),
}));
const retry = vi.fn();
vi.mock("~/connection/catalog", () => ({ environmentCatalog: { retryNow: "retry" } }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => retry }));
vi.mock("./TeamsSettings", () => ({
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
vi.mock("../settings/AddEnvironmentDialog", () => ({ AddEnvironmentDialog: () => null }));
vi.mock("./TeamJoinForm", () => ({
  TeamJoinForm: (props: {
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
  ),
}));
const fixture = (requireConnectedEnvironment = false) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <TeamUsageModeGate requireConnectedEnvironment={requireConnectedEnvironment} />
  </RegistryContext.Provider>
);
function resetSettings() {
  settings = { ...DEFAULT_CLIENT_SETTINGS };
  save.mockClear();
  teamStates = new Map();
  environments = [];
  catalogReady = true;
  closeTeamJoinDialog();
  return { [Symbol.dispose]: () => closeTeamJoinDialog() };
}
describe("TeamUsageModeGate", () => {
  it("waits for the primary team snapshot before offering a personal workspace", async () => {
    primaryTeamPending = true;
    try {
      await using _screen = await render(fixture());
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    } finally {
      primaryTeamPending = false;
    }
  });

  it("waits for authentication on a hosted static app, then requires the usage choice", async () => {
    using _settings = resetSettings();
    await using screen = await render(fixture(true));
    expect(page.getByTestId("team-usage-mode-gate").query()).toBeNull();
    environments = [
      { environmentId: EnvironmentId.make("remote"), connection: { phase: "connected" } },
    ];
    await screen.rerender(fixture(true));
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
  });

  it("waits for saved company connections and their initial team snapshot on cold reload", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const env = EnvironmentId.make("saved-team");
    catalogReady = false;
    await using screen = await render(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    catalogReady = true;
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    teamStates = new Map([[env, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
  });

  it("distinguishes a local desktop backend from a legacy saved URL", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const environmentId = EnvironmentId.make("secondary");
    const backend = (connectionId: string) => {
      const route = { environmentId, label: "Secondary", connectionId };
      return {
        ...route,
        entry: {
          enabled: true,
          target: new BearerConnectionTarget(route),
          profile: Option.some(
            new BearerConnectionProfile({
              ...route,
              httpBaseUrl: "http://127.0.0.1:1234/",
              wsBaseUrl: "ws://127.0.0.1:1234/",
            }),
          ),
        },
        connection: { phase: "error" as const, error: "Transport error" },
      };
    };
    environments = [backend("local:secondary")];
    await using screen = await render(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    const connected = EnvironmentId.make("loading-team");
    environments = [
      backend("bearer:secondary"),
      { environmentId: connected, connection: { phase: "connected" } },
    ];
    await screen.rerender(fixture());
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    teamStates = new Map([[connected, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-connection-gate")).toBeVisible();
  });

  it("only falls back to a saved relay for a configured company-only workspace", async () => {
    using _settings = resetSettings();
    const environmentId = EnvironmentId.make("relay");
    const label = "Saved relay";
    environments = [
      {
        environmentId,
        label,
        entry: {
          enabled: true,
          profile: Option.none(),
          target: new RelayConnectionTarget({ environmentId, label }),
        },
        connection: { phase: "error", error: "Transport error" },
      },
    ];
    await using screen = await render(fixture());
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
    settings = {
      ...settings,
      personalWorkspaceEnabled: true,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    await screen.rerender(fixture());
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    settings.personalWorkspaceEnabled = false;
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-connection-gate").getByText(label)).toBeVisible();
  });

  it("keeps a saved SSH team recoverable through cold startup, transport failure and retry", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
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
    environments = [{ ...server, connection: { phase: "connecting", error: null } }];
    settings.usageModeConfiguredAt = null;
    await using screen = await render(fixture(true));
    const gate = page.getByTestId("team-connection-gate");
    await gate.getByRole("button", { name: "Choose how to use T3 Code Team" }).click();
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await gate.getByRole("button", { name: "Choose how to use T3 Code Team" }).click();
    await page.getByTestId("team-usage-company").click();
    await screen.rerender(fixture(true));
    await expect.element(gate.getByText(route.label)).toBeVisible();
    for (const phase of ["reconnecting", "error"] as const) {
      environments = [{ ...server, connection: { phase, error: "Transport error" } }];
      await screen.rerender(fixture(true));
      await expect.element(gate.getByRole("alert")).toHaveTextContent("Transport error");
      expect(page.getByTestId("team-company-gate").query()).toBeNull();
    }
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
    expect(retry).toHaveBeenCalledWith(environmentId);
    await page.getByRole("button", { name: "Join another team" }).click();
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(gate).toBeVisible();
    environments = [{ ...server, connection: { phase: "connected" } }];
    await screen.rerender(fixture(true));
    await expect.element(gate).not.toBeInTheDocument();
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    teamStates = new Map([[environmentId, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture(true));
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
  });

  it("requires an explicit fork choice even after upstream onboarding", async () => {
    using _settings = resetSettings();
    settings.onboardingCompletedAt = "2026-01-01T00:00:00.000Z";
    await using screen = await render(fixture());
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
    await page.getByTestId("team-usage-personal").click();
    expect(save).toHaveBeenCalledWith({
      personalWorkspaceEnabled: true,
      usageModeConfiguredAt: expect.any(String),
    });
    await screen.rerender(fixture());
    expect(page.getByTestId("team-usage-mode-gate").query()).toBeNull();
  });
  it("forces company Join/Create with the pending invite and a reversible escape", async () => {
    using _settings = resetSettings();
    openTeamJoinDialog({
      serverUrl: "https://company.example",
      token: "invite",
      prefilledPseudo: "alice",
    });
    await using screen = await render(fixture());
    await page.getByTestId("team-usage-company").click();
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await expect
      .element(page.getByTestId("invite"))
      .toHaveTextContent("https://company.example invite alice");
    await page.getByRole("tab", { name: "Create a new team" }).click();
    await expect.element(page.getByText("Create form")).toBeVisible();
    await page.getByTestId("team-enable-personal").click();
    expect(settings.personalWorkspaceEnabled).toBe(true);
  });
  it("waits through a team reconnect but gates again after the team is removed", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const env = EnvironmentId.make("hub");
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await using screen = await render(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    const connected = teamStates;
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    teamStates = new Map();
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    await page.getByRole("button", { name: "Join another team" }).click();
    const link = page.getByLabelText("Team invite link");
    await link.fill("new invite");
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    teamStates = connected;
    await screen.rerender(fixture());
    await expect.element(link).toHaveValue("new invite");
    await page.getByRole("button", { name: "Back" }).click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    teamStates = new Map([[env, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    teamStates = new Map();
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
  });
  it("retains the submitting join form until its completion callback runs after team hydration", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    await using screen = await render(fixture());
    await page.getByTestId("begin-join").click();
    const env = EnvironmentId.make("hub");
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-join").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
  });
  it("retains company creation until initialization completes and leaves the hosted gate", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    await using screen = await render(fixture());
    await page.getByRole("tab", { name: "Create a new team" }).click();
    await page.getByTestId("begin-create").click();
    const env = EnvironmentId.make("hub");
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            creatorMemberId: null,
            teamType: "professional" as const,
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-create").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
  });
});

vi.mock("./useDirectTeamWeb", () => ({
  useDirectTeamWeb: () => false,
  usePrimaryTeamWebPending: () => primaryTeamPending,
}));

function upstreamBridge(running = false) {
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
  vi.stubGlobal("desktopBridge", {
    getUpstreamMigrationStatus: get,
    completeUpstreamSetup: complete,
  });
  return { status, complete, get, [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

it("blocks onboarding for detected upstream data and offers the separate default", async () => {
  using _settings = resetSettings();
  using bridge = upstreamBridge();
  await using _screen = await render(fixture());
  await expect
    .element(
      page.getByRole("button", { name: "Separate app: Teams only (Recommended)", exact: true }),
    )
    .toBeVisible();
  await expect.element(page.getByTestId("team-usage-personal")).not.toBeInTheDocument();
  await page
    .getByRole("button", { name: "Separate app: Teams only (Recommended)", exact: true })
    .click();
  expect(bridge.complete).toHaveBeenCalledWith({ mode: "separate", allowOverwrite: false });
});

it("refuses unified import while upstream is running and retries after checking again", async () => {
  using _settings = resetSettings();
  using bridge = upstreamBridge(true);
  await using _screen = await render(fixture());
  await expect
    .element(page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }))
    .toBeDisabled();
  await expect
    .element(
      page.getByText("Upstream T3 Code is running. Quit it before importing your data.", {
        exact: true,
      }),
    )
    .toBeVisible();
  bridge.status.running = false;
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }))
    .toBeEnabled();
  await page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }).click();
  expect(bridge.complete).toHaveBeenCalledWith({ mode: "unified", allowOverwrite: false });
  await expect
    .element(
      page.getByText("Import complete. 2 remote environments need re-authentication. Restarting…", {
        exact: true,
      }),
    )
    .toBeVisible();
});

it("shows the current mode in Settings and confirms a late import over local data", async () => {
  using bridge = upstreamBridge();
  bridge.status.setupRequired = false;
  bridge.status.hasLocalPersonalData = true;
  await using _screen = await render(<UpstreamMigrationSettings personalEnabled={false} />);
  await expect.element(page.getByText("Separate: Teams only", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "Import data from upstream T3 Code", exact: true })
    .click();
  expect(bridge.complete).not.toHaveBeenCalled();
  await expect
    .element(page.getByRole("button", { name: "Confirm import and restart", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Confirm import and restart", exact: true }).click();
  expect(bridge.complete).toHaveBeenCalledWith({ mode: "unified", allowOverwrite: true });
});

it("explains unreadable upstream catalogs without leaving the user stuck in import", async () => {
  using _settings = resetSettings();
  using bridge = upstreamBridge();
  bridge.complete.mockRejectedValue(
    new Error("The upstream connection catalog cannot be decrypted or imported."),
  );
  await using _screen = await render(fixture());
  await page.getByRole("button", { name: "Unified app: Personal + Teams", exact: true }).click();
  await expect
    .element(
      page.getByText(
        "The encrypted upstream connection catalog could not be imported. Your data and existing Team connections are unchanged. Use the separate app until your upstream remote connection details can be recovered.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect
    .element(
      page.getByRole("button", { name: "Separate app: Teams only (Recommended)", exact: true }),
    )
    .toBeEnabled();
});

it("offers recovery when native status fails and hides unavailable late imports", async () => {
  using _settings = resetSettings();
  using bridge = upstreamBridge();
  bridge.get.mockRejectedValue(new Error("unreadable preferences"));
  await using screen = await render(fixture());
  await page.getByRole("button", { name: "Continue without importing", exact: true }).click();
  await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
  bridge.get.mockResolvedValue({ ...bridge.status, setupRequired: false, importAvailable: false });
  await screen.rerender(<UpstreamMigrationSettings personalEnabled={false} />);
  await expect.element(page.getByText("Separate: Teams only", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Import data from upstream T3 Code", exact: true }))
    .not.toBeInTheDocument();
});

it("does not claim upstream was detected before its status resolves", async () => {
  using _settings = resetSettings();
  using bridge = upstreamBridge();
  const pending = Promise.withResolvers<typeof bridge.status>();
  bridge.get.mockReturnValue(pending.promise);
  await using _screen = await render(fixture());
  await expect
    .element(page.getByText("Your upstream T3 Code installation was detected.", { exact: true }))
    .not.toBeInTheDocument();
  pending.resolve({ ...bridge.status, setupRequired: false });
  await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
});
