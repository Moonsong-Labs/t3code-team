import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentation } from "~/state/environments";
import { resolveTeamUsageModeGateDecision } from "./TeamUsageModeGate.logic";

type GateInput = Parameters<typeof resolveTeamUsageModeGateDecision>[0];

function makeBaseInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    directTeamWeb: false,
    primaryTeamPending: false,
    hydrated: true,
    isReady: true,
    usageModeConfiguredAt: null,
    personalWorkspaceEnabled: true,
    hasTeams: false,
    joining: false,
    switching: false,
    hasPendingInvite: false,
    requireConnectedEnvironment: false,
    environments: [],
    teamStates: new Map<EnvironmentId, TeamEnvironmentState>(),
    knownTeams: {
      environmentIds: new Set<EnvironmentId>(),
      resolvedEnvironmentIds: new Set<EnvironmentId>(),
    },
    ...overrides,
  };
}

function makeEnv(
  environmentId: EnvironmentId,
  phase: "connected" | "connecting" | "reconnecting" | "error",
  options?: {
    readonly entry?: EnvironmentPresentation["entry"];
    readonly error?: string | null;
    readonly awaitingApproval?: boolean;
    readonly teamSignInRequired?: boolean;
  },
): EnvironmentPresentation {
  return {
    environmentId,
    label: environmentId,
    entry:
      options?.entry ??
      ({
        enabled: true,
        target: { _tag: "PrimaryConnectionTarget" },
        profile: Option.none(),
      } as unknown as EnvironmentPresentation["entry"]),
    connection: {
      phase,
      error: options?.error ?? null,
      awaitingApproval: options?.awaitingApproval ?? false,
      teamSignInRequired: options?.teamSignInRequired ?? false,
    },
    serverConfig: null,
  } as unknown as EnvironmentPresentation;
}

describe("resolveTeamUsageModeGateDecision", () => {
  it("hides while directTeamWeb, primaryTeamPending, settings hydration, or catalog readiness is incomplete", () => {
    expect(resolveTeamUsageModeGateDecision(makeBaseInput({ directTeamWeb: true }))).toEqual({
      kind: "hidden",
    });
    expect(resolveTeamUsageModeGateDecision(makeBaseInput({ primaryTeamPending: true }))).toEqual({
      kind: "hidden",
    });
    expect(resolveTeamUsageModeGateDecision(makeBaseInput({ hydrated: false }))).toEqual({
      kind: "hidden",
    });
    expect(resolveTeamUsageModeGateDecision(makeBaseInput({ isReady: false }))).toEqual({
      kind: "hidden",
    });
  });

  it("hides when configured with personal workspace or an active team unless switching/joining", () => {
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
          personalWorkspaceEnabled: true,
        }),
      ),
    ).toEqual({ kind: "hidden" });
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
          personalWorkspaceEnabled: false,
          hasTeams: true,
        }),
      ),
    ).toEqual({ kind: "hidden" });
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
          personalWorkspaceEnabled: false,
          hasTeams: true,
          joining: true,
        }),
      ),
    ).toMatchObject({ kind: "setup", unconfigured: false });
  });

  it("waits for a connected environment when requireConnectedEnvironment is set", () => {
    expect(
      resolveTeamUsageModeGateDecision(makeBaseInput({ requireConnectedEnvironment: true })),
    ).toEqual({ kind: "hidden" });
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          requireConnectedEnvironment: true,
          environments: [makeEnv(EnvironmentId.make("remote"), "connected")],
        }),
      ),
    ).toMatchObject({ kind: "setup", unconfigured: true });
  });

  it("waits for connecting/connected company environments to resolve their initial team snapshot", () => {
    const envId = EnvironmentId.make("saved-team");
    const configured = {
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
      personalWorkspaceEnabled: false,
    };

    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({ ...configured, environments: [makeEnv(envId, "connecting")] }),
      ),
    ).toEqual({ kind: "hidden" });

    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({ ...configured, environments: [makeEnv(envId, "connected")] }),
      ),
    ).toEqual({ kind: "hidden" });

    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          ...configured,
          environments: [makeEnv(envId, "connected")],
          teamStates: new Map([[envId, EMPTY_TEAM_ENVIRONMENT_STATE]]),
        }),
      ),
    ).toMatchObject({ kind: "setup", unconfigured: false });
  });

  it("distinguishes a local desktop backend from a legacy saved URL and waits for another loading connected env", () => {
    const secondaryId = EnvironmentId.make("secondary");
    const connectedId = EnvironmentId.make("loading-team");
    const makeBearerEnv = (connectionId: string) => {
      const route = { environmentId: secondaryId, label: "Secondary", connectionId };
      return makeEnv(secondaryId, "error", {
        error: "Transport error",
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
        } as unknown as EnvironmentPresentation["entry"],
      });
    };
    const configured = {
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
      personalWorkspaceEnabled: false,
    };

    // Desktop local backend (`local:*`) is NOT treated as a saved company team -> shows setup.
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({ ...configured, environments: [makeBearerEnv("local:secondary")] }),
      ),
    ).toMatchObject({ kind: "setup", unconfigured: false });

    // Legacy saved URL (`bearer:*`) with another connected unresolved env waits hidden first.
    const legacyBearer = makeBearerEnv("bearer:secondary");
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          ...configured,
          environments: [legacyBearer, makeEnv(connectedId, "connected")],
        }),
      ),
    ).toEqual({ kind: "hidden" });

    // Once the other connected env resolves with no team, falls back to connection dialog for the saved team.
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          ...configured,
          environments: [legacyBearer, makeEnv(connectedId, "connected")],
          teamStates: new Map([[connectedId, EMPTY_TEAM_ENVIRONMENT_STATE]]),
        }),
      ),
    ).toEqual({ kind: "connection", environment: legacyBearer, unconfigured: false });
  });

  it("only falls back to a saved relay for a configured company-only workspace", () => {
    const relayId = EnvironmentId.make("relay");
    const relayEnv = makeEnv(relayId, "error", {
      error: "Transport error",
      entry: {
        enabled: true,
        profile: Option.none(),
        target: new RelayConnectionTarget({ environmentId: relayId, label: "Saved relay" }),
      } as unknown as EnvironmentPresentation["entry"],
    });

    // Unconfigured: offers usage mode choice instead of relay connection gate.
    expect(
      resolveTeamUsageModeGateDecision(makeBaseInput({ environments: [relayEnv] })),
    ).toMatchObject({ kind: "setup", unconfigured: true });

    // Configured company-only: shows connection gate for saved relay.
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
          personalWorkspaceEnabled: false,
          environments: [relayEnv],
        }),
      ),
    ).toEqual({ kind: "connection", environment: relayEnv, unconfigured: false });
  });

  it("shows connection gate for a bound SSH teamMember even while unconfigured, unless setup is requested", () => {
    const sshId = EnvironmentId.make("ssh-team");
    const route = { environmentId: sshId, label: "build-server", connectionId: "ssh:team" };
    const sshEnv = makeEnv(sshId, "connecting", {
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
      } as unknown as EnvironmentPresentation["entry"],
    });

    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({ requireConnectedEnvironment: true, environments: [sshEnv] }),
      ),
    ).toEqual({ kind: "connection", environment: sshEnv, unconfigured: true });

    // Clicking "Choose how to use T3 Code Team" (switching=true) or having a pending invite opens setup.
    expect(
      resolveTeamUsageModeGateDecision(makeBaseInput({ switching: true, environments: [sshEnv] })),
    ).toEqual({ kind: "setup", unconfigured: true, savedTeam: sshEnv });
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({ hasPendingInvite: true, environments: [sshEnv] }),
      ),
    ).toEqual({ kind: "setup", unconfigured: true, savedTeam: sshEnv });
  });

  it("waits on reconnect for previously known teams but gates again after the team is removed", () => {
    const hubId = EnvironmentId.make("hub");
    const configured = {
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
      personalWorkspaceEnabled: false,
    };

    // Previously known team reconnecting -> connection gate (never drops straight to Join/Create).
    const reconnecting = makeEnv(hubId, "connecting");
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          ...configured,
          environments: [reconnecting],
          knownTeams: {
            environmentIds: new Set([hubId]),
            resolvedEnvironmentIds: new Set([hubId]),
          },
        }),
      ),
    ).toEqual({ kind: "connection", environment: reconnecting, unconfigured: false });

    // Resolved as no-longer-a-team -> even while reconnecting, drops back to company setup gate.
    expect(
      resolveTeamUsageModeGateDecision(
        makeBaseInput({
          ...configured,
          environments: [reconnecting],
          knownTeams: {
            environmentIds: new Set(),
            resolvedEnvironmentIds: new Set([hubId]),
          },
        }),
      ),
    ).toMatchObject({ kind: "setup", unconfigured: false });
  });
});
