// oxlint-disable effecttsgo/node-builtin-import -- Local HTTP mock server for GitHub API verification tests.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { Project } from "@t3tools/contracts/project";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamPseudo,
} from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { describe, expect, it } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamGitHubRepository from "./TeamGitHubRepository.ts";
import { collectTeamInferredGitHubRepositories } from "./teamGitHubRepositories.ts";
import * as TeamRepository from "./TeamRepository.ts";

interface MockGitHubServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

function startMockGitHubApi(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
): Promise<MockGitHubServer> {
  return new Promise((resolve, reject) => {
    const server = NodeHttp.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

const testPersistenceLayer = (teamHubOnly = true) => {
  const base = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-team-gh-repo-test-",
    teamHubOnly,
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
  );
  const sqliteLayer = SqlitePersistence.layerMemory.pipe(Layer.provide(base));
  return Layer.mergeAll(
    base,
    sqliteLayer,
    TeamRepository.layer.pipe(Layer.provide(sqliteLayer)),
    TeamGitHubRepository.layer.pipe(Layer.provide(sqliteLayer), Layer.provide(base)),
    ServerSecretStore.layer.pipe(Layer.provide(base)),
  );
};

describe("TeamGitHubRepository", () => {
  it.effect(
    "keeps independent connection shares in RAM, ignores stale disk rows, and evicts on the last socket",
    () =>
      Effect.gen(function* () {
        const repo = yield* TeamGitHubRepository.TeamGitHubRepository;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const sql = yield* SqlClient.SqlClient;
        const teamId = TeamId.make("trusted-team");
        const memberId = TeamMemberId.make("alice");
        const sessionA = AuthSessionId.make("desktop");
        const sessionB = AuthSessionId.make("mobile");
        const now = "2026-12-03T00:00:00.000Z";
        const keyA = TeamGitHubRepository.teamMemberGitHubSecretKey(teamId, memberId) + "-A";
        const keyB = keyA + "-B";
        const payload = {
          authMethod: "github_app" as const,
          accessToken: "access",
          refreshToken: "refresh",
          apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
          githubLogin: "alice",
          githubName: null,
          githubEmail: null,
        };
        const record = {
          memberId,
          teamId,
          authMethod: "github_app" as const,
          githubLogin: "alice",
          githubName: null,
          githubEmail: null,
          apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
          secretKey: keyA,
          connectedAt: now,
          updatedAt: now,
        };
        yield* repo.sessionConnected(sessionA);
        yield* repo.sessionConnected(sessionA);
        yield* repo.sessionConnected(sessionB);
        yield* TeamGitHubRepository.writeTeamGitHubSecret(secrets, keyA, payload, repo, sessionA);
        yield* repo.upsertMemberCredential(record, sessionA);
        yield* TeamGitHubRepository.writeTeamGitHubSecret(
          secrets,
          keyB,
          { ...payload, accessToken: "mobile" },
          repo,
          sessionB,
        );
        yield* repo.upsertMemberCredential({ ...record, secretKey: keyB }, sessionB);
        expect((yield* sql`SELECT * FROM team_github_member_credentials`).length).toBe(0);
        expect(Option.isNone(yield* secrets.get(keyA))).toBe(true);
        expect(Option.isNone(yield* secrets.get("team-github-encryption-key-v1"))).toBe(true);
        expect(yield* repo.sessionDisconnected(sessionA)).toEqual([]);
        expect((yield* repo.readEphemeralSecret(keyA))?.accessToken).toBe("access");
        expect((yield* repo.sessionDisconnected(sessionA)).length).toBe(1);
        expect(yield* repo.readEphemeralSecret(keyA)).toBeNull();
        expect((yield* repo.readEphemeralSecret(keyB))?.accessToken).toBe("mobile");
        expect(Option.isSome(yield* repo.getMemberCredential(memberId))).toBe(true);
        yield* repo.sessionDisconnected(sessionB);
        expect(Option.isNone(yield* repo.getMemberCredential(memberId))).toBe(true);
        expect(yield* repo.readEphemeralSecret(keyB)).toBeNull();
        expect(
          (yield* Effect.result(
            TeamGitHubRepository.writeTeamGitHubSecret(secrets, keyA, payload, repo, sessionA),
          ))._tag,
        ).toBe("Failure");
        expect(yield* repo.readEphemeralSecret(keyA)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(testPersistenceLayer(false))),
  );

  it.effect("normalizes GitHub API base URLs and enforces SSRF/destination policy", () =>
    Effect.gen(function* () {
      const defaultUrl = yield* TeamGitHubRepository.normalizeGitHubApiBaseUrl();
      expect(defaultUrl).toBe(DEFAULT_GITHUB_API_BASE_URL);

      const gheUrl = yield* TeamGitHubRepository.normalizeGitHubApiBaseUrl(
        "https://ghe.acme.example/api/v3///",
      );
      expect(gheUrl).toBe("https://ghe.acme.example/api/v3");

      const withCreds = yield* Effect.result(
        TeamGitHubRepository.normalizeGitHubApiBaseUrl("https://user:pass@api.github.com"),
      );
      expect(withCreds._tag).toBe("Failure");

      const nonHttp = yield* Effect.result(
        TeamGitHubRepository.normalizeGitHubApiBaseUrl("file:///etc/passwd"),
      );
      expect(nonHttp._tag).toBe("Failure");

      // Block plain HTTP, loopback, link-local metadata, and private RFC1918/ULA unless explicitly allowlisted
      for (const blocked of [
        "http://api.github.com",
        "http://127.0.0.1:41234",
        "https://127.0.0.1:41234/api/v3",
        "https://localhost/api/v3",
        "https://sub.localhost/api/v3",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/api/v3",
        "https://172.16.0.1/api/v3",
        "https://192.168.1.1/api/v3",
        "https://[::1]/api/v3",
        "https://[::ffff:127.0.0.1]/api/v3",
        "https://[fe80::1]/api/v3",
        "https://[fc00::1]/api/v3",
      ]) {
        const res = yield* Effect.result(TeamGitHubRepository.normalizeGitHubApiBaseUrl(blocked));
        expect(res._tag, `expected ${blocked} to be rejected`).toBe("Failure");
      }

      // Explicit server-side allowlist permits internal GHE or local test origins
      const allowlisted = yield* TeamGitHubRepository.normalizeGitHubApiBaseUrl(
        "http://127.0.0.1:41234/api/v3/",
        { allowedApiOrigins: ["http://127.0.0.1:41234"] },
      );
      expect(allowlisted).toBe("http://127.0.0.1:41234/api/v3");
    }),
  );

  it.live(
    "verifies PATs against the GitHub API, resolves private primary email, and refuses redirects/401",
    () =>
      Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockGitHubApi((req, res) => {
              const auth = req.headers.authorization;
              if (req.url === "/redirect/user") {
                res.writeHead(302, { location: "http://127.0.0.1:9/steal" });
                res.end();
                return;
              }
              if (auth === "Bearer PAT_ALICE") {
                if (req.url === "/user") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({ id: 42, login: "alice-gh", name: "Alice Dev", email: null }),
                  );
                  return;
                }
                if (req.url === "/user/emails") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify([
                      { email: "secondary@acme.dev", primary: false, verified: true },
                      { email: "alice@acme.dev", primary: true, verified: true },
                    ]),
                  );
                  return;
                }
              }
              if (auth === "Bearer PAT_NO_EMAIL") {
                if (req.url === "/user") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ id: 99, login: "bot-user", name: null, email: null }));
                  return;
                }
                if (req.url === "/user/emails") {
                  res.writeHead(403, { "content-type": "application/json" });
                  res.end(JSON.stringify({ message: "Forbidden" }));
                  return;
                }
              }
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ message: "Bad credentials" }));
            }),
          ),
          (m) => Effect.promise(() => m.close()),
        );
        const httpClient = yield* HttpClient.HttpClient;

        const verifiedAlice = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: "PAT_ALICE",
          apiBaseUrl: mock.baseUrl,
          allowedApiOrigins: [mock.baseUrl],
        });
        expect(verifiedAlice.githubLogin).toBe("alice-gh");
        expect(verifiedAlice.githubName).toBe("Alice Dev");
        expect(verifiedAlice.githubEmail).toBe("alice@acme.dev");

        // Without allowlist, loopback HTTP is refused before issuing any outbound request
        const ssrfBlocked = yield* Effect.result(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "PAT_ALICE",
            apiBaseUrl: mock.baseUrl,
          }),
        );
        expect(ssrfBlocked._tag).toBe("Failure");

        // DNS rebinding / custom hostname resolving to private/metadata IP is blocked
        const dnsBlocked = yield* Effect.result(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "PAT_ALICE",
            apiBaseUrl: "https://rebind.evil.example/api/v3",
            resolveHostAddresses: async () => ["169.254.169.254"],
          }),
        );
        expect(dnsBlocked._tag).toBe("Failure");

        const verifiedNoEmail = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: "PAT_NO_EMAIL",
          apiBaseUrl: mock.baseUrl,
          allowedApiOrigins: [mock.baseUrl],
        });
        expect(verifiedNoEmail.githubLogin).toBe("bot-user");
        expect(verifiedNoEmail.githubName).toBe("bot-user");
        expect(verifiedNoEmail.githubEmail).toBe("99+bot-user@users.noreply.github.com");

        const rejected = yield* Effect.result(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "BAD_PAT",
            apiBaseUrl: mock.baseUrl,
            allowedApiOrigins: [mock.baseUrl],
          }),
        );
        expect(rejected._tag).toBe("Failure");
        if (rejected._tag === "Failure") {
          expect(rejected.failure.code).toBe("github_verification_failed");
        }

        const redirected = yield* Effect.result(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "PAT_ALICE",
            apiBaseUrl: `${mock.baseUrl}/redirect`,
            allowedApiOrigins: [mock.baseUrl],
          }),
        );
        expect(redirected._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  );

  it.effect(
    "persists member & automation credentials, syncs team_members columns, and stores secrets encrypted",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const teamRepo = yield* TeamRepository.TeamRepository;
        const githubRepo = yield* TeamGitHubRepository.TeamGitHubRepository;
        const secrets = yield* ServerSecretStore.ServerSecretStore;

        const now = "2026-11-26T12:00:00.000Z";
        const teamId = TeamId.make("team-gh-1");
        const memberId = TeamMemberId.make("member-alice");
        const defaultViewId = TeamViewId.make("view-default");
        yield* teamRepo.initializeWorkspace({
          team: {
            creatorMemberId: memberId,
            teamType: "professional" as const,
            id: teamId,
            name: "Acme",
            defaultViewId,
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: memberId,
            teamId,
            pseudo: "alice" as TeamPseudo,
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: "sess-1" as never,
        });

        const secretKey = TeamGitHubRepository.teamMemberGitHubSecretKey(teamId, memberId);
        yield* TeamGitHubRepository.writeTeamGitHubSecret(secrets, secretKey, {
          authMethod: "pat",
          accessToken: "PAT_SECRET_ALICE",
          apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
        });
        yield* githubRepo.upsertMemberCredential({
          memberId,
          teamId,
          authMethod: "pat",
          githubLogin: "alice-gh",
          githubName: "Alice",
          githubEmail: "alice@acme.dev",
          apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
          secretKey,
          connectedAt: now,
          updatedAt: now,
        });

        const stored = yield* githubRepo.getMemberCredential(memberId);
        expect(Option.isSome(stored)).toBe(true);
        if (Option.isSome(stored)) {
          expect(stored.value.githubLogin).toBe("alice-gh");
          expect(stored.value.authMethod).toBe("pat");
        }

        const memberRows = yield* sql<{
          readonly github_login: string | null;
          readonly github_name: string | null;
          readonly github_email: string | null;
        }>`SELECT github_login, github_name, github_email FROM team_members WHERE id = ${memberId}`;
        expect(memberRows[0]).toEqual({
          github_login: "alice-gh",
          github_name: "Alice",
          github_email: "alice@acme.dev",
        });

        // Verify persisted raw bytes in ServerSecretStore are AES-256-GCM ciphertext (never plaintext PAT)
        const rawStoredBytes = yield* secrets.get(secretKey);
        expect(Option.isSome(rawStoredBytes)).toBe(true);
        if (Option.isSome(rawStoredBytes)) {
          const rawText = new TextDecoder().decode(rawStoredBytes.value);
          expect(rawText).not.toContain("PAT_SECRET_ALICE");
          expect(rawText).not.toContain("alice-gh");
          const envelope = JSON.parse(rawText) as {
            readonly v: number;
            readonly alg: string;
            readonly iv: string;
            readonly tag: string;
            readonly ciphertext: string;
          };
          expect(envelope.v).toBe(1);
          expect(envelope.alg).toBe("aes-256-gcm");
          expect(envelope.ciphertext.length).toBeGreaterThan(0);

          // Transplanting the ciphertext under a different secretKey fails AAD verification
          const transplantedKey = `${secretKey}-other`;
          yield* secrets.set(transplantedKey, rawStoredBytes.value);
          expect(
            yield* TeamGitHubRepository.readTeamGitHubSecret(secrets, transplantedKey),
          ).toBeNull();
        }

        const secretRead = yield* TeamGitHubRepository.readTeamGitHubSecret(secrets, secretKey);
        expect(secretRead?.accessToken).toBe("PAT_SECRET_ALICE");

        // Delete clears both sidecar table and team_members columns AND updates team_members.updated_at
        const disconnectTimestamp = "2026-11-26T13:00:00.000Z";
        const removedKey = yield* githubRepo.deleteMemberCredential(memberId, disconnectTimestamp);
        expect(Option.getOrNull(removedKey)).toBe(secretKey);
        yield* TeamGitHubRepository.removeTeamGitHubSecret(secrets, secretKey);
        expect(yield* TeamGitHubRepository.readTeamGitHubSecret(secrets, secretKey)).toBeNull();

        const clearedRows = yield* sql<{
          readonly github_login: string | null;
          readonly updated_at: string;
        }>`SELECT github_login, updated_at FROM team_members WHERE id = ${memberId}`;
        expect(clearedRows[0]?.github_login).toBeNull();
        expect(clearedRows[0]?.updated_at).toBe(disconnectTimestamp);

        // Automation credential CRUD
        const autoKey = TeamGitHubRepository.teamAutomationGitHubSecretKey(teamId);
        yield* githubRepo.upsertAutomationCredential({
          teamId,
          authMethod: "github_app",
          githubLogin: "acme-bot",
          githubName: "Acme Bot",
          githubEmail: "bot@acme.dev",
          apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
          secretKey: autoKey,
          updatedByMemberId: memberId,
          connectedAt: now,
          updatedAt: now,
        });
        const autoOpt = yield* githubRepo.getAutomationCredential(teamId);
        expect(Option.isSome(autoOpt)).toBe(true);
        if (Option.isSome(autoOpt)) {
          expect(autoOpt.value.githubLogin).toBe("acme-bot");
          expect(autoOpt.value.authMethod).toBe("github_app");
        }
        const removedAutoKey = yield* githubRepo.deleteAutomationCredential(teamId);
        expect(Option.getOrNull(removedAutoKey)).toBe(autoKey);
        expect(Option.isNone(yield* githubRepo.getAutomationCredential(teamId))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(testPersistenceLayer())),
  );

  it.effect(
    "atomically initializes the encryption key across concurrent first writes and rejects malformed keys",
    () =>
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const teamId = TeamId.make("team-concurrent-init");
        const memberKeys = Array.from({ length: 6 }, (_, index) => ({
          key: TeamGitHubRepository.teamMemberGitHubSecretKey(
            teamId,
            TeamMemberId.make(`member-c-${index}`),
          ),
          token: `PAT_CONCURRENT_${index}`,
          login: `user-${index}`,
        }));

        yield* Effect.forEach(
          memberKeys,
          (entry) =>
            TeamGitHubRepository.writeTeamGitHubSecret(secrets, entry.key, {
              authMethod: "pat",
              accessToken: entry.token,
              apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
              githubLogin: entry.login,
              githubName: entry.login,
              githubEmail: `${entry.login}@acme.dev`,
            }),
          { concurrency: "unbounded", discard: true },
        );

        // Every concurrently written secret must decrypt cleanly under the single shared key
        for (const entry of memberKeys) {
          const decrypted = yield* TeamGitHubRepository.readTeamGitHubSecret(secrets, entry.key);
          expect(decrypted?.accessToken).toBe(entry.token);
          expect(decrypted?.githubLogin).toBe(entry.login);
        }

        // Malformed encryption key must be rejected instead of silently overwritten
        yield* secrets.set("team-github-encryption-key-v1", new Uint8Array([1, 2, 3]));
        const writeWithMalformed = yield* Effect.result(
          TeamGitHubRepository.writeTeamGitHubSecret(secrets, memberKeys[0]!.key, {
            authMethod: "pat",
            accessToken: "PAT_SHOULD_FAIL",
            apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
            githubLogin: "user-0",
            githubName: "user-0",
            githubEmail: "user-0@acme.dev",
          }),
        );
        expect(writeWithMalformed._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.provide(testPersistenceLayer())),
  );

  it.live(
    "classifies fine-grained, classic ghp_, and legacy 40-hex tokens, parses x-oauth-scopes, and surfaces SAML SSO 403 errors",
    () =>
      Effect.gen(function* () {
        const legacyHexToken = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockGitHubApi((req, res) => {
              const auth = req.headers.authorization;
              if (req.url === "/user" && auth === "Bearer github_pat_fine_alice") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    id: 101,
                    login: "alice",
                    name: "Alice",
                    email: "alice@acme.dev",
                  }),
                );
                return;
              }
              if (req.url === "/user" && auth === "Bearer ghp_classic_bob") {
                res.writeHead(200, {
                  "content-type": "application/json",
                  "x-oauth-scopes": "repo, read:org, user:email",
                });
                res.end(
                  JSON.stringify({ id: 102, login: "bob", name: "Bob", email: "bob@acme.dev" }),
                );
                return;
              }
              if (req.url === "/user" && auth === `Bearer ${legacyHexToken}`) {
                res.writeHead(200, {
                  "content-type": "application/json",
                  "x-oauth-scopes": "read:user",
                });
                res.end(
                  JSON.stringify({
                    id: 103,
                    login: "carol",
                    name: "Carol",
                    email: "carol@acme.dev",
                  }),
                );
                return;
              }
              if (req.url === "/user" && auth === "Bearer ghp_empty_scopes") {
                res.writeHead(200, {
                  "content-type": "application/json",
                  "x-oauth-scopes": "",
                });
                res.end(
                  JSON.stringify({ id: 104, login: "dave", name: "Dave", email: "dave@acme.dev" }),
                );
                return;
              }
              if (req.url === "/user" && auth === "Bearer ghp_sso_blocked") {
                res.writeHead(403, {
                  "content-type": "application/json",
                  "x-github-sso": "required; url=https://github.com/orgs/acme/sso",
                });
                res.end(
                  JSON.stringify({
                    message: "Resource protected by organization SAML enforcement.",
                  }),
                );
                return;
              }
              if (req.url === "/user" && auth === "Bearer ghp_forbidden_generic") {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ message: "Forbidden" }));
                return;
              }
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ message: "Bad credentials" }));
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const httpClient = yield* HttpClient.HttpClient;
        const fineGrained = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: "github_pat_fine_alice",
          apiBaseUrl: server.baseUrl,
          allowedApiOrigins: [server.baseUrl],
        });
        expect(fineGrained.patKind).toBe("fine_grained");
        expect(fineGrained.tokenScopes).toBeNull();

        const classic = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: "ghp_classic_bob",
          apiBaseUrl: server.baseUrl,
          allowedApiOrigins: [server.baseUrl],
        });
        expect(classic.patKind).toBe("classic");
        expect(classic.tokenScopes).toEqual(["repo", "read:org", "user:email"]);

        const legacyHex = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: legacyHexToken,
          apiBaseUrl: server.baseUrl,
          allowedApiOrigins: [server.baseUrl],
        });
        expect(legacyHex.patKind).toBe("classic");
        expect(legacyHex.tokenScopes).toEqual(["read:user"]);

        const emptyScopes = yield* TeamGitHubRepository.verifyGitHubToken({
          httpClient,
          token: "ghp_empty_scopes",
          apiBaseUrl: server.baseUrl,
          allowedApiOrigins: [server.baseUrl],
        });
        expect(emptyScopes.patKind).toBe("classic");
        expect(emptyScopes.tokenScopes).toEqual([]);

        const ssoFailure = yield* Effect.flip(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "ghp_sso_blocked",
            apiBaseUrl: server.baseUrl,
            allowedApiOrigins: [server.baseUrl],
          }),
        );
        expect(ssoFailure.message).toContain("SAML SSO");

        const genericForbidden = yield* Effect.flip(
          TeamGitHubRepository.verifyGitHubToken({
            httpClient,
            token: "ghp_forbidden_generic",
            apiBaseUrl: server.baseUrl,
            allowedApiOrigins: [server.baseUrl],
          }),
        );
        expect(genericForbidden.message).toContain("HTTP 403");
        expect(genericForbidden.message).not.toContain("requires SAML SSO authorization");

        // Verify patKind and tokenScopes persist through SQLite round-trip and clear on rotation.
        const teamRepo = yield* TeamRepository.TeamRepository;
        const githubRepo = yield* TeamGitHubRepository.TeamGitHubRepository;
        const now = "2026-12-09T10:00:00.000Z";
        const teamId = TeamId.make("team-pat-meta");
        const memberId = TeamMemberId.make("member-pat-bob");
        yield* teamRepo.initializeWorkspace({
          team: {
            creatorMemberId: memberId,
            teamType: "professional" as const,
            id: teamId,
            name: "Acme",
            defaultViewId: TeamViewId.make("view-pat-meta"),
            createdAt: now,
            updatedAt: now,
          },
          owner: {
            id: memberId,
            teamId,
            pseudo: "bob" as TeamPseudo,
            role: "owner",
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ownerSessionId: AuthSessionId.make("sess-pat-meta"),
        });
        yield* githubRepo.upsertMemberCredential({
          memberId,
          teamId,
          authMethod: "pat",
          patKind: classic.patKind,
          tokenScopes: classic.tokenScopes,
          githubLogin: classic.githubLogin,
          githubName: classic.githubName,
          githubEmail: classic.githubEmail,
          apiBaseUrl: classic.apiBaseUrl,
          secretKey: "secret-bob-classic",
          connectedAt: now,
          updatedAt: now,
        });
        const reloaded = yield* githubRepo.getMemberCredential(memberId);
        expect(Option.isSome(reloaded)).toBe(true);
        if (Option.isSome(reloaded)) {
          expect(reloaded.value.patKind).toBe("classic");
          expect(reloaded.value.tokenScopes).toEqual(["repo", "read:org", "user:email"]);
        }

        // Rotating from classic PAT to fine-grained PAT clears tokenScopes; rotating to OAuth clears patKind too.
        yield* githubRepo.upsertMemberCredential({
          memberId,
          teamId,
          authMethod: "pat",
          patKind: fineGrained.patKind,
          tokenScopes: fineGrained.tokenScopes,
          githubLogin: fineGrained.githubLogin,
          githubName: fineGrained.githubName,
          githubEmail: fineGrained.githubEmail,
          apiBaseUrl: fineGrained.apiBaseUrl,
          secretKey: "secret-bob-fine",
          connectedAt: now,
          updatedAt: now,
        });
        const rotatedFine = yield* githubRepo.getMemberCredential(memberId);
        expect(Option.isSome(rotatedFine)).toBe(true);
        if (Option.isSome(rotatedFine)) {
          expect(rotatedFine.value.patKind).toBe("fine_grained");
          expect(rotatedFine.value.tokenScopes).toBeUndefined();
        }

        yield* githubRepo.upsertMemberCredential({
          memberId,
          teamId,
          authMethod: "oauth",
          githubLogin: fineGrained.githubLogin,
          githubName: fineGrained.githubName,
          githubEmail: fineGrained.githubEmail,
          apiBaseUrl: fineGrained.apiBaseUrl,
          secretKey: "secret-bob-oauth",
          connectedAt: now,
          updatedAt: now,
        });
        const rotatedOAuth = yield* githubRepo.getMemberCredential(memberId);
        expect(Option.isSome(rotatedOAuth)).toBe(true);
        if (Option.isSome(rotatedOAuth)) {
          expect(rotatedOAuth.value.patKind).toBeUndefined();
          expect(rotatedOAuth.value.tokenScopes).toBeUndefined();
        }

        // Automation credential persists and clears patKind/tokenScopes too.
        yield* githubRepo.upsertAutomationCredential({
          teamId,
          authMethod: "pat",
          patKind: classic.patKind,
          tokenScopes: classic.tokenScopes,
          githubLogin: classic.githubLogin,
          githubName: classic.githubName,
          githubEmail: classic.githubEmail,
          apiBaseUrl: classic.apiBaseUrl,
          secretKey: "secret-auto-classic",
          updatedByMemberId: memberId,
          connectedAt: now,
          updatedAt: now,
        });
        const autoClassic = yield* githubRepo.getAutomationCredential(teamId);
        expect(Option.isSome(autoClassic)).toBe(true);
        if (Option.isSome(autoClassic)) {
          expect(autoClassic.value.patKind).toBe("classic");
          expect(autoClassic.value.tokenScopes).toEqual(["repo", "read:org", "user:email"]);
        }

        yield* githubRepo.upsertAutomationCredential({
          teamId,
          authMethod: "pat",
          patKind: fineGrained.patKind,
          tokenScopes: fineGrained.tokenScopes,
          githubLogin: fineGrained.githubLogin,
          githubName: fineGrained.githubName,
          githubEmail: fineGrained.githubEmail,
          apiBaseUrl: fineGrained.apiBaseUrl,
          secretKey: "secret-auto-fine",
          updatedByMemberId: memberId,
          connectedAt: now,
          updatedAt: now,
        });
        const autoFine = yield* githubRepo.getAutomationCredential(teamId);
        expect(Option.isSome(autoFine)).toBe(true);
        if (Option.isSome(autoFine)) {
          expect(autoFine.value.patKind).toBe("fine_grained");
          expect(autoFine.value.tokenScopes).toBeUndefined();
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(testPersistenceLayer(), FetchHttpClient.layer)),
      ),
  );

  it.effect(
    "infers GitHub organizations and repositories across multi-repo trackedFolders, single-repo roots, and team project assignments",
    () =>
      Effect.gen(function* () {
        const now = "2026-12-09T10:00:00.000Z";
        const teamId = TeamId.make("team-infer");
        const memberId = TeamMemberId.make("member-infer");
        const multiRepoProject: Project = {
          id: ProjectId.make("proj-multi"),
          title: "Platform",
          workspaceRoot: "/workspaces/platform",
          repositoryIdentity: null,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [
            { path: "/workspaces/platform/web", name: "web", discovered: true },
            { path: "/workspaces/platform/api", name: "api", discovered: true },
            { path: "/workspaces/platform/forked-core", name: "forked-core", discovered: true },
            { path: "/workspaces/platform/gitlab-mirror", name: "gitlab-mirror", discovered: true },
          ],
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        const singleRepoProject: Project = {
          id: ProjectId.make("proj-single"),
          title: "Docs",
          workspaceRoot: "/workspaces/docs",
          repositoryIdentity: {
            canonicalKey: "github.com/moonsong-labs/docs",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/Moonsong-Labs/docs.git",
            },
            webUrl: "javascript:alert(1)",
            provider: SourceControlProviderKind.make("github"),
            owner: "Moonsong-Labs",
            name: "docs",
          },
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };

        const identitiesByPath = new Map<string, RepositoryIdentity | null>([
          ["/workspaces/platform", null],
          [
            "/workspaces/platform/web",
            {
              canonicalKey: "github.com/moonsong-labs/platform-web",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:Moonsong-Labs/platform-web.git",
              },
              webUrl: "https://github.com/Moonsong-Labs/platform-web",
              provider: SourceControlProviderKind.make("github"),
              owner: "Moonsong-Labs",
              name: "platform-web",
            },
          ],
          [
            "/workspaces/platform/api",
            {
              canonicalKey: "github.com/partner-org/platform-api",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/Partner-Org/platform-api.git",
              },
              webUrl: "https://github.com/Partner-Org/platform-api",
              provider: SourceControlProviderKind.make("github"),
              owner: "Partner-Org",
              name: "platform-api",
            },
          ],
          [
            "/workspaces/platform/forked-core",
            {
              canonicalKey: "github.com/pingdotgg/t3code",
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
              },
              webUrl: "https://github.com/pingdotgg/t3code",
              provider: SourceControlProviderKind.make("github"),
              owner: "pingdotgg",
              name: "t3code",
              origin: {
                canonicalKey: "github.com/moonsong-labs/t3code-team",
                remoteUrl: "git@github.com:Moonsong-Labs/t3code-team.git",
                displayName: "Moonsong-Labs/t3code-team",
              },
            },
          ],
          [
            "/workspaces/platform/gitlab-mirror",
            {
              canonicalKey: "gitlab.com/acme/mirror",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://gitlab.com/acme/mirror.git",
              },
              webUrl: "https://gitlab.com/acme/mirror",
              provider: SourceControlProviderKind.make("gitlab"),
              owner: "acme",
              name: "mirror",
            },
          ],
        ]);

        const repos = yield* collectTeamInferredGitHubRepositories({
          projects: [multiRepoProject, singleRepoProject],
          assignments: [
            {
              projectId: ProjectId.make("proj-remote"),
              teamId,
              defaultViewId: null,
              repoIdentityKey: "github.com/moonsong-labs/mobile-app",
              assignedByMemberId: memberId,
              createdAt: now,
              updatedAt: now,
            },
            {
              projectId: ProjectId.make("proj-ghe"),
              teamId,
              defaultViewId: null,
              repoIdentityKey: "ghe.acme.corp/infra/deploy",
              assignedByMemberId: memberId,
              createdAt: now,
              updatedAt: now,
            },
            {
              projectId: ProjectId.make("proj-ghe-cloud"),
              teamId,
              defaultViewId: null,
              repoIdentityKey: "acme.ghe.com/platform/billing",
              assignedByMemberId: memberId,
              createdAt: now,
              updatedAt: now,
            },
            {
              projectId: ProjectId.make("proj-gitlab"),
              teamId,
              defaultViewId: null,
              repoIdentityKey: "gitlab.com/other/ignored",
              assignedByMemberId: memberId,
              createdAt: now,
              updatedAt: now,
            },
          ],
          repositoryIdentityResolver: {
            resolve: (cwd) => Effect.succeed(identitiesByPath.get(cwd) ?? null),
          },
          gitHubBaseUrls: ["https://ghe.acme.corp/api/v3", "https://api.acme.ghe.com"],
        });

        expect(repos).toEqual([
          {
            host: "acme.ghe.com",
            owner: "platform",
            name: "billing",
            fullName: "platform/billing",
            webUrl: "https://acme.ghe.com/platform/billing",
            projectTitles: [],
          },
          {
            host: "ghe.acme.corp",
            owner: "infra",
            name: "deploy",
            fullName: "infra/deploy",
            webUrl: "https://ghe.acme.corp/infra/deploy",
            projectTitles: [],
          },
          {
            host: "github.com",
            owner: "Moonsong-Labs",
            name: "docs",
            fullName: "Moonsong-Labs/docs",
            webUrl: "https://github.com/Moonsong-Labs/docs",
            projectTitles: ["Docs"],
          },
          {
            host: "github.com",
            owner: "moonsong-labs",
            name: "mobile-app",
            fullName: "moonsong-labs/mobile-app",
            webUrl: "https://github.com/moonsong-labs/mobile-app",
            projectTitles: [],
          },
          {
            host: "github.com",
            owner: "Moonsong-Labs",
            name: "platform-web",
            fullName: "Moonsong-Labs/platform-web",
            webUrl: "https://github.com/Moonsong-Labs/platform-web",
            projectTitles: ["Platform"],
          },
          {
            host: "github.com",
            owner: "Moonsong-Labs",
            name: "t3code-team",
            fullName: "Moonsong-Labs/t3code-team",
            webUrl: "https://github.com/Moonsong-Labs/t3code-team",
            projectTitles: ["Platform"],
          },
          {
            host: "github.com",
            owner: "Partner-Org",
            name: "platform-api",
            fullName: "Partner-Org/platform-api",
            webUrl: "https://github.com/Partner-Org/platform-api",
            projectTitles: ["Platform"],
          },
        ]);
      }),
  );
});
