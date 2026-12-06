import { it, expect } from "@effect/vitest";
import { ORCHESTRATION_PROTOCOL_VERSION, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { NetworkStatus } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { redeemTeamInviteAndConnectEffect } from "./state.ts";

const cases = (["desktop", "web"] as const).flatMap((surface) =>
  [false, true].flatMap((signInWithPassword) =>
    [false, true].map((dpop) => ({
      surface,
      deviceType: surface === "desktop" ? ("desktop" as const) : ("unknown" as const),
      signInWithPassword,
      dpop,
    })),
  ),
);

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
