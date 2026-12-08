import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { PersistedSavedEnvironmentRecordSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { ElectronSafeStorage } from "../electron/ElectronSafeStorage.ts";
import { migrateSavedEnvironmentRecords } from "./DesktopConnectionCatalogStore.ts";

const catalogJson = Schema.fromJsonString(ConnectionCatalogDocument);
const encryptedJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), encryptedCatalog: Schema.String }),
);
const legacyJson = Schema.fromJsonString(
  Schema.Struct({
    records: Schema.Array(PersistedSavedEnvironmentRecordSchema).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
    ),
  }),
);

export class UpstreamConnectionCatalogError extends Schema.TaggedError<UpstreamConnectionCatalogError>()(
  "UpstreamConnectionCatalogError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "The upstream connection catalog cannot be decrypted or imported. Keep using the separate app until upstream remote connection details can be recovered. No personal data was imported.";
  }
}

export type PreparedMigrationConnections =
  | {
      readonly document: { readonly version: number; readonly encryptedCatalog: string };
      readonly remoteEnvironmentsNeedingReauth: number;
      readonly skippedEncryptedCatalog?: false;
    }
  | {
      readonly document?: undefined;
      readonly remoteEnvironmentsNeedingReauth: 0;
      readonly skippedEncryptedCatalog: true;
    };

export const prepareMigrationConnections = Effect.fn("desktop.upstreamConnections.prepare")(
  function* (upstreamPath: string, currentJson: string | null) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storage = yield* ElectronSafeStorage;
    const modernPath = path.join(upstreamPath, "connection-catalog.json");
    const legacyPath = path.join(upstreamPath, "saved-environments.json");
    const modern = yield* fs.exists(modernPath);
    if (!modern && !(yield* fs.exists(legacyPath))) return undefined;
    const current =
      currentJson === null
        ? EMPTY_CONNECTION_CATALOG_DOCUMENT
        : yield* Schema.decodeEffect(catalogJson)(currentJson).pipe(
            Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause })),
          );
    if (modern) {
      const decryptedModern = yield* Effect.gen(function* () {
        if (!(yield* storage.isEncryptionAvailable)) {
          return yield* Effect.fail("Secure storage unavailable");
        }
        const envelope = yield* Schema.decodeEffect(encryptedJson)(
          yield* fs.readFileString(modernPath),
        );
        const bytes = yield* Effect.fromResult(Base64.decode(envelope.encryptedCatalog));
        return yield* Schema.decodeEffect(catalogJson)(yield* storage.decryptString(bytes));
      }).pipe(Effect.result);
      if (decryptedModern._tag === "Failure") {
        // Upstream safeStorage uses a separate OS keychain entry on macOS; skip undecryptable remote targets without blocking local data import.
        yield* Effect.logWarning(
          "Skipping undecryptable upstream connection catalog during unified import; preserving existing Team connections.",
          { cause: String(decryptedModern.failure) },
        );
        return {
          remoteEnvironmentsNeedingReauth: 0,
          skippedEncryptedCatalog: true,
        } satisfies PreparedMigrationConnections;
      }
      const incoming = decryptedModern.success;
      if (!(yield* storage.isEncryptionAvailable)) {
        return {
          remoteEnvironmentsNeedingReauth: 0,
          skippedEncryptedCatalog: true,
        } satisfies PreparedMigrationConnections;
      }
      const existingEnvironments = new Set(current.targets.map((target) => target.environmentId));
      const existingConnections = new Set(current.profiles.map((profile) => profile.connectionId));
      const blockedEnvironments = new Set(
        incoming.profiles
          .filter((profile) => existingConnections.has(profile.connectionId))
          .map((profile) => profile.environmentId),
      );
      const targets = incoming.targets.filter(
        (target) =>
          !existingEnvironments.has(target.environmentId) &&
          !blockedEnvironments.has(target.environmentId),
      );
      const importedIds = new Set(targets.map((target) => target.environmentId));
      // Keep Team credentials and grants; upstream tokens and device-bound authorizations never cross installs.
      const merged: ConnectionCatalogDocument = {
        ...current,
        targets: [...current.targets, ...targets],
        profiles: [
          ...current.profiles,
          ...incoming.profiles.filter((profile) => importedIds.has(profile.environmentId)),
        ],
        disabledEnvironmentIds: [
          ...current.disabledEnvironmentIds,
          ...incoming.disabledEnvironmentIds.filter((id) => importedIds.has(id)),
        ],
      };
      const encoded = yield* Schema.encodeEffect(catalogJson)(merged).pipe(
        Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause })),
      );
      return {
        document: {
          version: 1,
          encryptedCatalog: Base64.encode(
            yield* storage
              .encryptString(encoded)
              .pipe(Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause }))),
          ),
        },
        remoteEnvironmentsNeedingReauth: importedIds.size,
      } satisfies PreparedMigrationConnections;
    }
    const incoming = yield* Effect.gen(function* () {
      const legacy = yield* Schema.decodeEffect(legacyJson)(yield* fs.readFileString(legacyPath));
      return yield* migrateSavedEnvironmentRecords(
        legacy.records,
        { getSecret: () => Effect.succeedNone },
        modernPath,
      );
    }).pipe(Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause })));
    if (incoming.targets.length === 0) return undefined;
    if (!(yield* storage.isEncryptionAvailable))
      return yield* new UpstreamConnectionCatalogError({ cause: "Secure storage unavailable" });
    const existingEnvironments = new Set(current.targets.map((target) => target.environmentId));
    const existingConnections = new Set(current.profiles.map((profile) => profile.connectionId));
    const blockedEnvironments = new Set(
      incoming.profiles
        .filter((profile) => existingConnections.has(profile.connectionId))
        .map((profile) => profile.environmentId),
    );
    const targets = incoming.targets.filter(
      (target) =>
        !existingEnvironments.has(target.environmentId) &&
        !blockedEnvironments.has(target.environmentId),
    );
    const importedIds = new Set(targets.map((target) => target.environmentId));
    // Keep Team credentials and grants; upstream tokens and device-bound authorizations never cross installs.
    const merged: ConnectionCatalogDocument = {
      ...current,
      targets: [...current.targets, ...targets],
      profiles: [
        ...current.profiles,
        ...incoming.profiles.filter((profile) => importedIds.has(profile.environmentId)),
      ],
      disabledEnvironmentIds: [
        ...current.disabledEnvironmentIds,
        ...incoming.disabledEnvironmentIds.filter((id) => importedIds.has(id)),
      ],
    };
    const encoded = yield* Schema.encodeEffect(catalogJson)(merged).pipe(
      Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause })),
    );
    return {
      document: {
        version: 1,
        encryptedCatalog: Base64.encode(
          yield* storage
            .encryptString(encoded)
            .pipe(Effect.mapError((cause) => new UpstreamConnectionCatalogError({ cause }))),
        ),
      },
      remoteEnvironmentsNeedingReauth: importedIds.size,
    };
  },
);
