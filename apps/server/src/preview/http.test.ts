import * as Context from "effect/Context";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamRepository from "../team/TeamRepository.ts";
import * as TeamService from "../team/TeamService.ts";
import * as PreviewHttp from "./http.ts";
import * as ThreadBrowser from "./ThreadBrowser.ts";

class PreviewTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.preview) {}

it.effect.each([false, true])(
  "opens http(s) pages only for authorized sessions (hub-only %s)",
  (teamHubOnly) =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        TeamService.layer.pipe(
          Layer.provideMerge(TeamRepository.layer),
          Layer.provideMerge(SessionStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("preview-host")),
            }),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "preview-open-", teamHubOnly }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      let sessionId = AuthSessionId.make("cli-session");
      let scopes: ReadonlyArray<AuthEnvironmentScope> = ["preview:operate"];
      const opened: Array<{ readonly threadId: string; readonly url: string }> = [];
      const routes = HttpApiBuilder.layer(PreviewTestApi).pipe(
        Layer.provide(PreviewHttp.layer),
        Layer.provide(
          Layer.succeed(ThreadBrowser.ThreadBrowser, {
            open: (input) =>
              Effect.sync(() => {
                opened.push(input);
                return "app" as const;
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            Effect.suspend(() =>
              effect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId,
                  subject: "cli",
                  method: "bearer-access-token",
                  scopes: new Set(scopes),
                }),
              ),
            ),
          ),
        ),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const open = (body: { readonly threadId: string; readonly url: string }) =>
        Effect.promise(() =>
          handler(
            new Request("http://localhost/api/preview/open", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          ),
        );
      const status = (body: { readonly threadId: string; readonly url: string }) =>
        open(body).pipe(Effect.map((response) => response.status));

      const url = "https://github.com/login/device?code=AB&next=/";
      for (const rejected of ["file:///etc/passwd", "javascript:alert(1)", "example.com", " "]) {
        expect(yield* status({ threadId: "thread-1", url: rejected }), rejected).toBe(400);
      }
      if (teamHubOnly) {
        expect(yield* status({ threadId: "thread-1", url })).toBe(403);
        expect(opened).toHaveLength(0);
        return;
      }
      const response = yield* open({ threadId: "thread-1", url });
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({ target: "app" });
      expect(opened).toEqual([{ threadId: "thread-1", url }]);

      scopes = ["orchestration:read"];
      expect(yield* status({ threadId: "thread-1", url })).toBe(403);
      expect(opened).toHaveLength(1);

      scopes = ["preview:operate"];
      const teams = Context.get(services, TeamService.TeamService);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const owner = yield* sessions.issue({ subject: "owner" });
      const initialized = yield* teams.initializeTeam({
        sessionId: owner.sessionId,
        payload: { teamType: "professional", name: "Team", ownerPseudo: "owner" },
      });
      const threadId = ThreadId.make("team-thread");
      yield* teams.recordThreadCreated({ sessionId: owner.sessionId, threadId });
      yield* teams.setThreadLocked({
        sessionId: owner.sessionId,
        payload: { threadId, locked: true },
      });
      const invite = yield* teams.createInvite({
        sessionId: owner.sessionId,
        payload: { role: "regular", prefilledPseudo: "peer" },
      });
      const member = yield* teams.redeemInvite({
        token: invite.token,
        pseudo: "peer",
        client: { deviceType: "desktop", label: "Peer" },
      });
      sessionId = (yield* sessions.verify(member.accessToken)).sessionId;
      yield* teams.assertCanExecuteOnThreadEnvironment(sessionId, threadId);
      const forbidden = yield* open({ threadId, url });
      expect(forbidden.status).toBe(403);
      expect(yield* Effect.promise(() => forbidden.json())).toMatchObject({
        reason: "team_thread_access_denied",
      });
      sessionId = owner.sessionId;
      expect(yield* status({ threadId, url })).toBe(200);

      const synced = ThreadId.make("local-synced");
      yield* Context.get(services, TeamRepository.TeamRepository).recordThreadAttribution({
        threadId: synced,
        creatorMemberId: initialized.owner.id,
        teamId: initialized.team.id,
        viewId: initialized.team.defaultViewId,
        isLocalSynced: true,
        createdAt: initialized.team.createdAt,
      });
      yield* teams.assertCanPostInThread(sessionId, synced);
      expect(yield* status({ threadId: synced, url })).toBe(403);
      expect(opened).toHaveLength(2);
    }).pipe(Effect.scoped),
);
