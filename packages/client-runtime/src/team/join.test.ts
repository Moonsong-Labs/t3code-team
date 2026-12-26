import { it, expect } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { SshConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type NetworkStatus,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { ClientPresentation, SshEnvironmentGateway } from "../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { previewTeamInviteEffect, redeemTeamInviteAndConnectEffect } from "./state.ts";

const cases = [
  { surface: "desktop", deviceType: "desktop", signInWithPassword: false, dpop: true },
  { surface: "web", deviceType: "unknown", signInWithPassword: true, dpop: false },
  { surface: "web", deviceType: "unknown", signInWithPassword: true, dpop: true },
] as const;

it.effect.each(cases)(
  "$surface registers direct wss: password login $signInWithPassword, DPoP $dpop",
  ({ deviceType, signInWithPassword, dpop }) =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; init: RequestInit }> = [];
      const proofs: string[] = [];
      const registrations: Array<Parameters<EnvironmentRegistry["Service"]["register"]>[0]> = [];
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map());
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const endpoint = signInWithPassword
        ? "/api/team/auth/password-login"
        : "/api/team/invites/redeem";
      const timestamp = "2026-01-01T00:00:00.000Z";
      const http = layerRemoteHttpClient((input, init = {}) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.endsWith("/.well-known/t3/environment"))
          return Promise.resolve(
            Response.json({
              environmentId: "personal-host",
              label: "Host",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              capabilities: { repositoryIdentity: true, accessTokenRenewal: dpop },
            }),
          );
        if (url.endsWith(endpoint))
          return Promise.resolve(
            Response.json({
              team: {
                id: "team-1",
                name: "Personal host",
                teamType: "personal",
                creatorMemberId: "creator",
                defaultViewId: "view-default",
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              member: {
                id: "bob",
                teamId: "team-1",
                pseudo: "bob",
                role: "regular",
                status: "active",
                hasPassword: true,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              accessToken: "member-session",
              tokenType: dpop ? "DPoP" : "Bearer",
              expiresIn: 3600,
              scopes: [],
            }),
          );
        return Promise.reject(new Error(`Unexpected request: ${url}`));
      });
      const result = yield* redeemTeamInviteAndConnectEffect({
        serverUrl: "https://personal.example.com",
        token: "invite-token",
        pseudo: "bob",
        password: "dedicated-member-password",
        signInWithPassword,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            http,
            Layer.succeed(ClientPresentation, {
              metadata: { deviceType, label: "T3 Code Team" },
            }),
            Layer.succeed(ManagedRelayDpopSigner, {
              thumbprint: Effect.succeed("proof-key"),
              createProof: ({ url }) =>
                Effect.sync(() => {
                  proofs.push(url);
                  return "signed-proof";
                }),
            }),
            Layer.mock(EnvironmentRegistry)({
              entries,
              networkStatus,
              assertKnownAddress: () => Effect.void,
              register: (registration) =>
                Effect.sync(() => {
                  registrations.push(registration);
                  return true;
                }),
              setCompatibility: () => Effect.void,
              setEnabled: () => Effect.void,
            }),
          ),
        ),
      );
      expect(result.environmentId).toBe("personal-host");
      expect(registrations).toHaveLength(1);
      expect(registrations[0]).toMatchObject({
        _tag: "BearerConnectionRegistration",
        profile: {
          _tag: "BearerConnectionProfile",
          teamMember: true,
          httpBaseUrl: "https://personal.example.com/",
          wsBaseUrl: "wss://personal.example.com/",
        },
        credential: {
          _tag: dpop ? "DpopConnectionCredential" : "BearerConnectionCredential",
        },
      });
      const request = requests.find(({ url }) => url.endsWith(endpoint))!;
      const body =
        request.init.body instanceof Uint8Array
          ? new TextDecoder().decode(request.init.body)
          : String(request.init.body);
      expect(JSON.parse(body)).toMatchObject({
        pseudo: "bob",
        password: "dedicated-member-password",
        clientDeviceType: deviceType,
      });
      expect(request.url).not.toContain("dedicated-member-password");
      expect(new Headers(request.init.headers).get("dpop")).toBe(dpop ? "signed-proof" : null);
      expect(proofs).toEqual(dpop ? [`https://personal.example.com${endpoint}`] : []);
    }),
);

it.effect("previews and joins a team server over a desktop SSH tunnel without DPoP", () =>
  Effect.gen(function* () {
    const sshTarget: DesktopSshEnvironmentTarget = {
      alias: "msl",
      hostname: "45.143.198.196",
      username: "user",
      port: 22,
    };
    const claimOutcomes: boolean[] = [];
    const registrations: Array<{
      registration: Parameters<EnvironmentRegistry["Service"]["register"]>[0];
      options: Parameters<EnvironmentRegistry["Service"]["register"]>[1];
    }> = [];
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map(),
    );
    const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
    const timestamp = "2026-01-01T00:00:00.000Z";
    const http = layerRemoteHttpClient((input, init = {}) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("/api/team/invites/preview")) {
        return Promise.resolve(
          Response.json({
            teamId: "team-ssh",
            teamName: "MSL Test Team",
            teamType: "professional",
            role: "owner",
            prefilledPseudo: "elois",
            expiresAt: timestamp,
            requiresPassword: false,
          }),
        );
      }
      if (url.endsWith("/.well-known/t3/environment")) {
        return Promise.resolve(
          Response.json({
            environmentId: "env-msl",
            label: "msl-host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true, accessTokenRenewal: true },
          }),
        );
      }
      if (url.endsWith("/api/team/invites/redeem")) {
        return Promise.resolve(
          Response.json({
            team: {
              id: "team-ssh",
              name: "MSL Test Team",
              teamType: "professional",
              creatorMemberId: "owner-1",
              defaultViewId: "view-default",
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            member: {
              id: "owner-1",
              teamId: "team-ssh",
              pseudo: "elois",
              role: "owner",
              status: "active",
              hasPassword: false,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            accessToken: "ssh-team-bearer",
            tokenType: "Bearer",
            expiresIn: 3600,
            scopes: ["orchestration:read"],
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${url}`));
    });

    const layer = Layer.mergeAll(
      http,
      Layer.succeed(ClientPresentation, {
        metadata: { deviceType: "desktop", label: "T3 Code Team" },
      }),
      Layer.succeed(ManagedRelayDpopSigner, {
        thumbprint: Effect.succeed("proof-key"),
        createProof: () => Effect.die("SSH team invites must not request DPoP proofs"),
      }),
      Layer.mock(SshEnvironmentGateway)({
        openTunnel: (target) =>
          Effect.succeed({
            bootstrap: {
              target,
              httpBaseUrl: "http://127.0.0.1:41234/",
              wsBaseUrl: "ws://127.0.0.1:41234/",
              pairingToken: null,
              tunnelClaim: "ssh-claim-1",
            },
            finishTunnelClaim: (retain) =>
              Effect.sync(() => {
                claimOutcomes.push(retain);
              }),
          }),
      }),
      Layer.mock(EnvironmentRegistry)({
        entries,
        networkStatus,
        assertKnownAddress: () => Effect.void,
        register: (registration, options) =>
          Effect.sync(() => {
            registrations.push({ registration, options });
            return true;
          }),
        setCompatibility: () => Effect.void,
        setEnabled: () => Effect.void,
      }),
    );

    const preview = yield* previewTeamInviteEffect({
      serverUrl: "",
      sshTarget,
      token: "t3team_invite",
    }).pipe(Effect.provide(layer));
    expect(preview.teamName).toBe("MSL Test Team");
    expect(claimOutcomes).toEqual([false]);

    const joined = yield* redeemTeamInviteAndConnectEffect({
      serverUrl: "",
      sshTarget,
      token: "t3team_invite",
      pseudo: "elois",
    }).pipe(Effect.provide(layer));
    expect(joined.environmentId).toBe("env-msl");
    expect(claimOutcomes).toEqual([false, true]);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({
      registration: {
        _tag: "SshConnectionRegistration",
        profile: {
          _tag: "SshConnectionProfile",
          target: sshTarget,
          teamMember: true,
        },
        credential: {
          _tag: "BearerConnectionCredential",
          token: "ssh-team-bearer",
        },
      },
      options: {
        replaceSshRoutes: true,
        sshTunnelClaim: "ssh-claim-1",
      },
    });
    const redeemRequest = requests.find(({ url }) => url.endsWith("/api/team/invites/redeem"))!;
    expect(new Headers(redeemRequest.init.headers).get("dpop")).toBeNull();
  }),
);

it.effect("releases the SSH tunnel claim when preview or redeem fails", () =>
  Effect.gen(function* () {
    const sshTarget: DesktopSshEnvironmentTarget = {
      alias: "msl",
      hostname: "45.143.198.196",
      username: "user",
      port: 22,
    };
    const claimOutcomes: boolean[] = [];
    const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map(),
    );
    const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
    const http = layerRemoteHttpClient((input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/t3/environment")) {
        return Promise.resolve(
          Response.json({
            environmentId: "env-msl",
            label: "msl-host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          }),
        );
      }
      return Promise.resolve(new Response("Unauthorized", { status: 401 }));
    });

    const layer = Layer.mergeAll(
      http,
      Layer.succeed(ClientPresentation, {
        metadata: { deviceType: "desktop", label: "T3 Code Team" },
      }),
      Layer.mock(SshEnvironmentGateway)({
        openTunnel: (target) =>
          Effect.succeed({
            bootstrap: {
              target,
              httpBaseUrl: "http://127.0.0.1:41234/",
              wsBaseUrl: "ws://127.0.0.1:41234/",
              pairingToken: null,
              tunnelClaim: "ssh-claim-fail",
            },
            finishTunnelClaim: (retain) =>
              Effect.sync(() => {
                claimOutcomes.push(retain);
              }),
          }),
      }),
      Layer.mock(EnvironmentRegistry)({
        entries,
        networkStatus,
        assertKnownAddress: () => Effect.fail({ _tag: "ConnectionBlockedError" } as never),
        register: () => Effect.succeed(true),
        setCompatibility: () => Effect.void,
        setEnabled: () => Effect.void,
      }),
    );

    yield* previewTeamInviteEffect({
      serverUrl: "",
      sshTarget,
      token: "t3team_bad",
    }).pipe(Effect.flip, Effect.provide(layer));
    yield* redeemTeamInviteAndConnectEffect({
      serverUrl: "",
      sshTarget,
      token: "t3team_bad",
      pseudo: "elois",
    }).pipe(Effect.flip, Effect.provide(layer));

    expect(claimOutcomes).toEqual([false, false]);
  }),
);

it.effect(
  "upgrades an existing pre-migration SSH connection on reconnect link for both matching and renamed SSH aliases while protecting PrimaryConnectionTarget",
  () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-shared-prod");
      const canonicalTarget: DesktopSshEnvironmentTarget = {
        alias: "203.0.113.10",
        hostname: "203.0.113.10",
        username: "t3",
        port: 22,
      };
      const personalAliasTarget: DesktopSshEnvironmentTarget = {
        alias: "team-box",
        hostname: "203.0.113.10",
        username: "t3",
        port: 22,
      };
      const timestamp = "2026-01-01T00:00:00.000Z";

      for (const existingTarget of [canonicalTarget, personalAliasTarget]) {
        const existingConnectionId = `ssh:${envId}:${existingTarget.alias}`;
        const existingEntry: ConnectionCatalogEntry = {
          target: new SshConnectionTarget({
            environmentId: envId,
            label: "Shared Server",
            connectionId: existingConnectionId,
          }),
          profile: Option.some(
            new SshConnectionProfile({
              connectionId: existingConnectionId,
              environmentId: envId,
              label: "Shared Server",
              target: existingTarget,
            }),
          ),
          enabled: true,
        };
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[envId, existingEntry]]));
        const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
        const registrations: Array<{
          registration: Parameters<EnvironmentRegistry["Service"]["register"]>[0];
          options: Parameters<EnvironmentRegistry["Service"]["register"]>[1];
        }> = [];
        const http = layerRemoteHttpClient((input) => {
          const url = String(input);
          if (url.endsWith("/.well-known/t3/environment")) {
            return Promise.resolve(
              Response.json({
                environmentId: envId,
                label: "Shared Server",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.15-team.1",
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                teamConfigured: true,
                capabilities: { repositoryIdentity: true },
              }),
            );
          }
          if (url.endsWith("/api/team/reconnect/redeem")) {
            return Promise.resolve(
              Response.json({
                team: {
                  id: "team-msl",
                  name: "Moonsong Labs",
                  teamType: "professional",
                  creatorMemberId: "owner-1",
                  defaultViewId: "view-default",
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                member: {
                  id: "bob-1",
                  teamId: "team-msl",
                  pseudo: "bob",
                  role: "regular",
                  status: "active",
                  hasPassword: false,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                accessToken: "fresh-team-bearer",
                tokenType: "Bearer",
                expiresIn: 3600,
                scopes: ["orchestration:read"],
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected request: ${url}`));
        });

        const knownAddressCalls: Array<{
          readonly allowSshHostMatch?: boolean;
        }> = [];
        const joined = yield* redeemTeamInviteAndConnectEffect({
          serverUrl: "",
          sshTarget: canonicalTarget,
          token: "t3team_reconnect_bob123",
          pseudo: "",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              http,
              Layer.succeed(ClientPresentation, {
                metadata: { deviceType: "desktop", label: "T3 Code Team" },
              }),
              Layer.mock(SshEnvironmentGateway)({
                openTunnel: (target) =>
                  Effect.succeed({
                    bootstrap: {
                      target,
                      httpBaseUrl: "http://127.0.0.1:41234/",
                      wsBaseUrl: "ws://127.0.0.1:41234/",
                      pairingToken: null,
                      tunnelClaim: "upgrade-claim",
                    },
                  }),
              }),
              Layer.mock(EnvironmentRegistry)({
                entries,
                networkStatus,
                assertKnownAddress: (_route, options) =>
                  Effect.sync(() => {
                    knownAddressCalls.push(options ?? {});
                  }),
                register: (registration, options) =>
                  Effect.sync(() => {
                    registrations.push({ registration, options });
                    return true;
                  }),
                setCompatibility: () => Effect.void,
                setEnabled: () => Effect.void,
              }),
            ),
          ),
        );

        expect(joined.environmentId).toBe(envId);
        expect(joined.member.pseudo).toBe("bob");
        expect(knownAddressCalls).toEqual([{ allowSshHostMatch: true }]);
        expect(registrations).toHaveLength(1);
        expect(registrations[0]).toMatchObject({
          registration: {
            _tag: "SshConnectionRegistration",
            profile: {
              _tag: "SshConnectionProfile",
              target: canonicalTarget,
              teamMember: true,
            },
            credential: {
              _tag: "BearerConnectionCredential",
              token: "fresh-team-bearer",
            },
          },
          options: {
            knownAddressOnly: true,
            replaceSshRoutes: true,
            sshTunnelClaim: "upgrade-claim",
          },
        });
      }

      // PrimaryConnectionTarget must never be overwritten, and must reject before redeeming the token.
      let redeemCalled = false;
      const primaryEntries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [
            envId,
            {
              target: new PrimaryConnectionTarget({
                environmentId: envId,
                label: "Local Primary",
                httpBaseUrl: "http://127.0.0.1:3774/",
                wsBaseUrl: "ws://127.0.0.1:3774/",
              }),
              profile: Option.none(),
              enabled: true,
            },
          ],
        ]),
      );
      const primaryError = yield* redeemTeamInviteAndConnectEffect({
        serverUrl: "",
        sshTarget: canonicalTarget,
        token: "t3team_reconnect_bob123",
        pseudo: "",
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            layerRemoteHttpClient((input) => {
              const url = String(input);
              if (url.endsWith("/.well-known/t3/environment")) {
                return Promise.resolve(
                  Response.json({
                    environmentId: envId,
                    label: "Local Primary",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.1.15-team.1",
                    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                    capabilities: { repositoryIdentity: true },
                  }),
                );
              }
              redeemCalled = true;
              return Promise.reject(new Error(`Should not call ${url}`));
            }),
            Layer.succeed(ClientPresentation, {
              metadata: { deviceType: "desktop", label: "T3 Code Team" },
            }),
            Layer.mock(SshEnvironmentGateway)({
              openTunnel: (target) =>
                Effect.succeed({
                  bootstrap: {
                    target,
                    httpBaseUrl: "http://127.0.0.1:41234/",
                    wsBaseUrl: "ws://127.0.0.1:41234/",
                    pairingToken: null,
                  },
                }),
            }),
            Layer.mock(EnvironmentRegistry)({
              entries: primaryEntries,
              networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
              assertKnownAddress: () => Effect.void,
              register: () => Effect.succeed(false),
              setCompatibility: () => Effect.void,
              setEnabled: () => Effect.void,
            }),
          ),
        ),
      );
      expect(primaryError).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "configuration",
      });
      expect(redeemCalled).toBe(false);
    }),
);

it.effect(
  "establishes a browser session when requested and fails closed if session cookie is not active",
  () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map());
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const timestamp = "2026-01-01T00:00:00.000Z";
      const makeLayer = (authenticated: boolean) => {
        const requests: Array<{ url: string; init: RequestInit }> = [];
        return {
          requests,
          layer: Layer.mergeAll(
            layerRemoteHttpClient((input, init = {}) => {
              const url = String(input);
              requests.push({ url, init });
              if (url.endsWith("/.well-known/t3/environment")) {
                return Promise.resolve(
                  Response.json({
                    environmentId: "browser-host",
                    label: "Browser Host",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.1.15-team.1",
                    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                    capabilities: { repositoryIdentity: true },
                  }),
                );
              }
              if (url.endsWith("/api/team/invites/redeem")) {
                return Promise.resolve(
                  Response.json({
                    team: {
                      id: "team-web",
                      name: "Web Team",
                      teamType: "professional",
                      creatorMemberId: "owner-1",
                      defaultViewId: "view-default",
                      createdAt: timestamp,
                      updatedAt: timestamp,
                    },
                    member: {
                      id: "alice-1",
                      teamId: "team-web",
                      pseudo: "alice",
                      role: "regular",
                      status: "active",
                      hasPassword: false,
                      createdAt: timestamp,
                      updatedAt: timestamp,
                    },
                    accessToken: "browser-session",
                    tokenType: "Bearer",
                    expiresIn: 3600,
                    scopes: ["orchestration:read"],
                  }),
                );
              }
              if (url.endsWith("/api/auth/session")) {
                return Promise.resolve(
                  Response.json({
                    authenticated,
                    auth: {
                      policy: "desktop-managed-local",
                      bootstrapMethods: [],
                      sessionMethods: ["browser-session-cookie"],
                      sessionCookieName: "t3_session",
                    },
                  }),
                );
              }
              return Promise.reject(new Error(`Unexpected request: ${url}`));
            }),
            Layer.succeed(ClientPresentation, {
              metadata: { deviceType: "unknown", label: "T3 Code Team" },
            }),
            Layer.mock(EnvironmentRegistry)({ entries, networkStatus }),
          ),
        };
      };

      const ok = makeLayer(true);
      const joined = yield* redeemTeamInviteAndConnectEffect({
        serverUrl: "https://team.example.com",
        token: "t3team_invite_browser",
        pseudo: "alice",
        establishBrowserSession: true,
      }).pipe(Effect.provide(ok.layer));
      expect(joined.environmentId).toBe("browser-host");
      expect(joined.member.pseudo).toBe("alice");
      const redeemReq = ok.requests.find(({ url }) => url.endsWith("/api/team/invites/redeem"))!;
      const redeemBody =
        redeemReq.init.body instanceof Uint8Array
          ? new TextDecoder().decode(redeemReq.init.body)
          : String(redeemReq.init.body);
      expect(JSON.parse(redeemBody)).toMatchObject({ establishBrowserSession: true });

      const unauth = makeLayer(false);
      const error = yield* redeemTeamInviteAndConnectEffect({
        serverUrl: "https://team.example.com",
        token: "t3team_invite_browser",
        pseudo: "alice",
        establishBrowserSession: true,
      }).pipe(Effect.flip, Effect.provide(unauth.layer));
      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "configuration",
      });
    }),
);

it.effect("routes t3team_reconnect_ preview tokens to client.team.previewReconnect", () =>
  Effect.gen(function* () {
    const requestedUrls: string[] = [];
    const timestamp = "2026-01-01T00:00:00.000Z";
    const http = layerRemoteHttpClient((input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/team/reconnect/preview")) {
        return Promise.resolve(
          Response.json({
            teamName: "Reconnect Team",
            memberPseudo: "bob",
            role: "regular",
            expiresAt: timestamp,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${url}`));
    });
    const preview = yield* previewTeamInviteEffect({
      serverUrl: "https://team.example.com",
      token: "t3team_reconnect_abc123",
    }).pipe(Effect.provide(http));
    expect(requestedUrls).toEqual(["https://team.example.com/api/team/reconnect/preview"]);
    expect(preview).toMatchObject({
      teamName: "Reconnect Team",
      prefilledPseudo: "bob",
      reconnect: true,
      requiresPassword: false,
    });
  }),
);
