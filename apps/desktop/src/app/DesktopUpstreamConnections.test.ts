// oxlint-disable effecttsgo/node-builtin-import -- Isolated migration fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import {
  ElectronSafeStorage,
  ElectronSafeStorageDecryptError,
} from "../electron/ElectronSafeStorage.ts";
import { prepareMigrationConnections } from "./DesktopUpstreamConnections.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const storage = ElectronSafeStorage.of({
  isEncryptionAvailable: Effect.succeed(true),
  encryptString: (value) => Effect.succeed(encoder.encode(`team:${value}`)),
  decryptString: (value) =>
    decoder.decode(value).startsWith("team:")
      ? Effect.succeed(decoder.decode(value).slice(5))
      : Effect.fail(new ElectronSafeStorageDecryptError({ cause: "foreign key" })),
  selectedStorageBackend: Effect.succeedNone,
});
function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upstream-connections-"));
  return { root, [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }) };
}
function catalog(id: string) {
  return {
    schemaVersion: 1,
    targets: [{ _tag: "BearerConnectionTarget", environmentId: id, connectionId: id, label: id }],
    profiles: [
      {
        _tag: "BearerConnectionProfile",
        environmentId: id,
        connectionId: id,
        label: id,
        httpBaseUrl: "https://example.com",
        wsBaseUrl: "wss://example.com",
      },
    ],
    credentials: [
      {
        connectionId: id,
        credential: { _tag: "BearerConnectionCredential", token: `${id}-secret` },
      },
    ],
    remoteDpopTokens: [],
    disabledEnvironmentIds: [],
  };
}
const decodeCatalog = Schema.decodeSync(Schema.fromJsonString(ConnectionCatalogDocument));
const prepare = (root: string, current: string | null, platform: NodeJS.Platform = "linux") =>
  prepareMigrationConnections(root, current).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(ElectronSafeStorage, storage),
    Effect.provideService(HostProcess.Platform, platform),
  );

it.effect(
  "merges readable modern targets while preserving Team credentials and stripping upstream secrets",
  () =>
    Effect.gen(function* () {
      using f = fixture();
      const document = {
        version: 1,
        encryptedCatalog: Base64.encode(
          encoder.encode(`team:${JSON.stringify(catalog("upstream"))}`),
        ),
      };
      const file = NodePath.join(f.root, "connection-catalog.json");
      NodeFS.writeFileSync(file, JSON.stringify(document));
      const before = NodeFS.readFileSync(file, "utf8");
      const result = yield* prepare(f.root, JSON.stringify(catalog("team")));
      expect(result?.remoteEnvironmentsNeedingReauth).toBe(1);
      if (!result || !("document" in result) || !result.document) {
        throw new Error("Expected encrypted catalog document");
      }
      const decrypted = decoder
        .decode(Buffer.from(result.document.encryptedCatalog, "base64"))
        .slice(5);
      const merged = decodeCatalog(decrypted);
      expect(merged.targets.map((target) => target.environmentId)).toEqual(["team", "upstream"]);
      expect(merged.credentials).toHaveLength(1);
      expect(merged.credentials[0]?.connectionId).toBe("team");
      expect(decrypted).not.toContain("upstream-secret");
      expect(NodeFS.readFileSync(file, "utf8")).toBe(before);
    }),
);

it.effect(
  "skips an unreadable modern catalog without falling back to stale legacy targets or failing import",
  () =>
    Effect.gen(function* () {
      using f = fixture();
      const file = NodePath.join(f.root, "connection-catalog.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          encryptedCatalog: Base64.encode(encoder.encode("foreign-key:secret")),
        }),
      );
      NodeFS.writeFileSync(NodePath.join(f.root, "saved-environments.json"), '{"records":[]}');
      const before = NodeFS.readFileSync(file, "utf8");
      const result = yield* prepare(f.root, JSON.stringify(catalog("team")));
      expect(result).toEqual({
        remoteEnvironmentsNeedingReauth: 0,
        skippedEncryptedCatalog: true,
      });
      expect(NodeFS.readFileSync(file, "utf8")).toBe(before);
    }),
);

it.effect("merges legacy SSH targets and leaves colliding Team connections authoritative", () =>
  Effect.gen(function* () {
    using f = fixture();
    NodeFS.writeFileSync(
      NodePath.join(f.root, "saved-environments.json"),
      JSON.stringify({
        version: 1,
        records: ["ssh", "team"].map((id) => ({
          environmentId: id,
          label: id,
          httpBaseUrl: "https://example.com",
          wsBaseUrl: "wss://example.com",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastConnectedAt: null,
          encryptedBearerToken: "unreadable",
          desktopSsh: { alias: "ssh-host", hostname: "host", username: null, port: null },
        })),
      }),
    );
    const result = yield* prepare(f.root, JSON.stringify(catalog("team")));
    if (!result || !("document" in result) || !result.document) {
      throw new Error("Expected encrypted catalog document");
    }
    const json = decoder.decode(Buffer.from(result.document.encryptedCatalog, "base64")).slice(5);
    const merged = decodeCatalog(json);
    expect(merged.targets.map((target) => target.environmentId)).toEqual(["team", "ssh"]);
    expect(merged.profiles.find((profile) => profile._tag === "SshConnectionProfile")?.label).toBe(
      "ssh",
    );
    expect(merged.credentials).toHaveLength(1);
    expect(result?.remoteEnvironmentsNeedingReauth).toBe(1);
  }),
);

it.effect("accepts legacy registry documents without records as empty", () =>
  Effect.gen(function* () {
    using f = fixture();
    NodeFS.writeFileSync(NodePath.join(f.root, "saved-environments.json"), '{"version":1}');
    expect(yield* prepare(f.root, null)).toBeUndefined();
  }),
);

it.effect(
  "skips macOS cross-app encrypted catalog decryption without touching Electron safeStorage",
  () =>
    Effect.gen(function* () {
      using f = fixture();
      const file = NodePath.join(f.root, "connection-catalog.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          encryptedCatalog: Base64.encode(encoder.encode("upstream-keychain:secret")),
        }),
      );
      const safeStorageCalls: Array<string> = [];
      const spyStorage = ElectronSafeStorage.of({
        isEncryptionAvailable: Effect.sync(() => {
          safeStorageCalls.push("isEncryptionAvailable");
          return true;
        }),
        encryptString: () =>
          Effect.sync(() => {
            safeStorageCalls.push("encryptString");
            return encoder.encode("encrypted");
          }),
        decryptString: () =>
          Effect.sync(() => {
            safeStorageCalls.push("decryptString");
            return "{}";
          }),
        selectedStorageBackend: Effect.succeedNone,
      });
      const result = yield* prepareMigrationConnections(
        f.root,
        JSON.stringify(catalog("team")),
      ).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(ElectronSafeStorage, spyStorage),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(result).toEqual({
        remoteEnvironmentsNeedingReauth: 0,
        skippedEncryptedCatalog: true,
      });
      expect(safeStorageCalls).toEqual([]);
    }),
);
