// oxlint-disable effecttsgo/node-builtin-import -- Isolated, synchronous filesystem transaction and read-only SQLite probes.
import * as DateTime from "effect/DateTime";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type { UpstreamMigrationStatus, CompleteUpstreamSetupResult } from "@t3tools/contracts/ipc";
import type { PreparedMigrationConnections } from "./DesktopUpstreamConnections.ts";

export interface MigrationPaths {
  readonly upstreamPath: string;
  readonly targetPath: string;
  readonly appDataDirectory: string;
  readonly homeOverridden: boolean;
}

const dataNames = [
  "connection-catalog.json",
  "statev2.sqlite",
  "settings.json",
  "client-settings.json",
  "saved-environments.json",
  "secrets",
  "attachments",
  "providers",
];
const readDocument = (file: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("Expected a JSON object");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
};
const readSettingsDocument = (file: string): Record<string, unknown> => {
  try {
    return readDocument(file);
  } catch {
    return {};
  }
};
const copyable = (file: string): boolean => {
  const info = NodeFS.lstatSync(file);
  return info.isFile() || info.isDirectory() || info.isSymbolicLink();
};
const writeDocument = (file: string, value: Record<string, unknown>) => {
  NodeFS.rmSync(file, { force: true });
  NodeFS.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
};

function upstreamIsRunning(upstreamPath: string): boolean {
  const lock = NodePath.join(upstreamPath, "server-owner.sqlite");
  if (NodeFS.existsSync(`${lock}-wal`) || NodeFS.existsSync(`${lock}-shm`)) return true;
  if (NodeFS.existsSync(lock)) {
    try {
      const db = new NodeSqlite.DatabaseSync(lock, { readOnly: true });
      try {
        db.prepare("SELECT count(*) FROM sqlite_master").get();
        return false;
      } finally {
        db.close();
      }
    } catch {
      return true;
    }
  }
  for (const name of ["server-runtime.json", "runtime.json"]) {
    let runtime: Record<string, unknown>;
    try {
      runtime = readDocument(NodePath.join(upstreamPath, name));
    } catch {
      return true;
    }
    if (typeof runtime.pid !== "number" || !Number.isInteger(runtime.pid) || runtime.pid <= 0)
      continue;
    try {
      process.kill(runtime.pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
    }
  }
  return false;
}

const canonical = (file: string): string => {
  if (NodeFS.existsSync(file)) return NodeFS.realpathSync(file);
  const parent = NodePath.dirname(file);
  return parent === file ? file : NodePath.join(canonical(parent), NodePath.basename(file));
};
function isTargetSafe(paths: MigrationPaths): boolean {
  if (paths.homeOverridden) return false;
  const destinations = [canonical(paths.targetPath), canonical(NodePath.dirname(paths.targetPath))];
  return [
    paths.upstreamPath,
    NodePath.dirname(paths.upstreamPath),
    ...["t3code", "T3 Code (Alpha)", "T3 Code"].map((name) =>
      NodePath.join(paths.appDataDirectory, name),
    ),
  ].every((source) => {
    const upstream = canonical(source);
    return destinations.every(
      (target) =>
        target !== upstream &&
        !target.startsWith(upstream + NodePath.sep) &&
        !upstream.startsWith(target + NodePath.sep),
    );
  });
}

function hasLocalData(targetPath: string): boolean {
  const database = NodePath.join(targetPath, "statev2.sqlite");
  if (!NodeFS.existsSync(database)) return false;
  try {
    const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
    try {
      for (const table of [
        "projection_projects",
        "projection_threads",
        "orchestration_v2_projection_projects",
        "orchestration_v2_projection_threads",
        "team_workspaces",
        "team_local_bindings",
      ]) {
        if (
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) &&
          db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
        )
          return true;
      }
      return false;
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
}

export function getUpstreamMigrationStatus(paths: MigrationPaths): UpstreamMigrationStatus {
  const desktop = readSettingsDocument(NodePath.join(paths.targetPath, "desktop-settings.json"));
  const rawClient = readSettingsDocument(NodePath.join(paths.targetPath, "client-settings.json"));
  const client =
    typeof rawClient.settings === "object" &&
    rawClient.settings !== null &&
    !Array.isArray(rawClient.settings)
      ? (rawClient.settings as Record<string, unknown>)
      : rawClient;
  const dataFiles = dataNames.filter((name) =>
    NodeFS.existsSync(NodePath.join(paths.upstreamPath, name)),
  );
  const electronProfiles = ["t3code", "T3 Code (Alpha)", "T3 Code"]
    .map((name) => NodePath.join(paths.appDataDirectory, name))
    .filter(NodeFS.existsSync);
  const detected = dataFiles.length > 0 || electronProfiles.length > 0;
  return {
    detected,
    upstreamPath: paths.upstreamPath,
    dataFiles,
    electronProfiles,
    running: detected && upstreamIsRunning(paths.upstreamPath),
    setupRequired:
      detected &&
      isTargetSafe(paths) &&
      !desktop.upstreamSetupCompletedAt &&
      !client.usageModeConfiguredAt,
    mode:
      desktop.upstreamInstallMode === "separate" || desktop.upstreamInstallMode === "unified"
        ? desktop.upstreamInstallMode
        : null,
    completedAt:
      typeof desktop.upstreamSetupCompletedAt === "string"
        ? desktop.upstreamSetupCompletedAt
        : null,
    imported: typeof desktop.upstreamImportedAt === "string",
    remoteEnvironmentsNeedingReauth:
      typeof desktop.upstreamRemoteEnvironmentsNeedingReauth === "number"
        ? desktop.upstreamRemoteEnvironmentsNeedingReauth
        : 0,
    hasLocalPersonalData:
      isTargetSafe(paths) &&
      (Boolean(client.usageModeConfiguredAt) || hasLocalData(paths.targetPath)),
    importAvailable: isTargetSafe(paths),
  };
}

export function assertMigrationAllowed(
  paths: MigrationPaths,
  mode: "separate" | "unified",
  allowOverwrite = false,
) {
  if (!isTargetSafe(paths))
    throw new Error(
      "Import is unavailable with a custom T3CODE_HOME or an upstream directory alias.",
    );
  if (mode === "unified") {
    const status = getUpstreamMigrationStatus(paths);
    if (!status.detected) throw new Error("No upstream T3 Code data was found.");
    if (status.running)
      throw new Error("Quit upstream T3 Code before importing, then check again.");
    if (status.hasLocalPersonalData && !allowOverwrite)
      throw new Error("Confirm replacement of existing local personal data before importing.");
  }
}

/** Caller stops the Team backend first and relaunches after this transaction commits. */
export async function completeUpstreamSetup(
  paths: MigrationPaths,
  mode: "separate" | "unified",
  allowOverwrite = false,
  connections?: PreparedMigrationConnections,
): Promise<CompleteUpstreamSetupResult> {
  assertMigrationAllowed(paths, mode, allowOverwrite);
  NodeFS.mkdirSync(NodePath.dirname(paths.targetPath), { recursive: true });
  const stage = NodeFS.mkdtempSync(
    NodePath.join(NodePath.dirname(paths.targetPath), ".upstream-import-"),
  );
  const previous = `${stage}-previous`;
  let moved = false;
  let remoteEnvironmentsNeedingReauth = 0;
  try {
    if (NodeFS.existsSync(paths.targetPath))
      NodeFS.cpSync(paths.targetPath, stage, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        filter: copyable,
      });
    if (mode === "unified") {
      const upstreamHasModernCatalog = NodeFS.existsSync(
        NodePath.join(paths.upstreamPath, "connection-catalog.json"),
      );
      if (upstreamHasModernCatalog && !connections)
        throw new Error("The upstream connection catalog must be decrypted before importing.");
      const skipLegacySavedEnvironments =
        upstreamHasModernCatalog || connections?.skippedEncryptedCatalog === true;
      for (const name of dataNames.filter(
        (name) =>
          name !== "statev2.sqlite" &&
          name !== "connection-catalog.json" &&
          (!skipLegacySavedEnvironments || name !== "saved-environments.json"),
      )) {
        const source = NodePath.join(paths.upstreamPath, name);
        if (!NodeFS.existsSync(source)) continue;
        NodeFS.rmSync(NodePath.join(stage, name), { recursive: true, force: true });
        if (name.endsWith(".json")) NodeFS.copyFileSync(source, NodePath.join(stage, name));
        else
          NodeFS.cpSync(source, NodePath.join(stage, name), {
            recursive: true,
            dereference: false,
            verbatimSymlinks: true,
            filter: (file) => copyable(file) && !/(?:\.pid|\.lock)$/.test(file),
          });
      }
      const database = NodePath.join(paths.upstreamPath, "statev2.sqlite");
      if (NodeFS.existsSync(database)) {
        for (const suffix of ["", "-wal", "-shm"])
          NodeFS.rmSync(NodePath.join(stage, `statev2.sqlite${suffix}`), { force: true });
        const snapshot = NodeFS.mkdtempSync(NodePath.join(stage, ".sqlite-snapshot-"));
        for (const suffix of ["", "-wal", "-shm"]) {
          if (NodeFS.existsSync(`${database}${suffix}`))
            NodeFS.copyFileSync(
              `${database}${suffix}`,
              NodePath.join(snapshot, `statev2.sqlite${suffix}`),
            );
        }
        const source = new NodeSqlite.DatabaseSync(NodePath.join(snapshot, "statev2.sqlite"));
        try {
          if (source.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
            throw new Error(
              "Database copy failed its integrity check. Retry with upstream closed.",
            );
          await NodeSqlite.backup(source, NodePath.join(stage, "statev2.sqlite"));
        } finally {
          source.close();
          NodeFS.rmSync(snapshot, { recursive: true, force: true });
        }
      }

      if (!skipLegacySavedEnvironments) {
        const registry = NodePath.join(stage, "saved-environments.json");
        const document = NodeFS.existsSync(
          NodePath.join(paths.upstreamPath, "saved-environments.json"),
        )
          ? readDocument(registry)
          : {};
        if (Array.isArray(document.records)) {
          document.records = document.records.map((record: unknown) => {
            if (typeof record !== "object" || record === null) return record;
            const clean = { ...record } as Record<string, unknown>;
            if (clean.encryptedBearerToken || clean.bearerToken) remoteEnvironmentsNeedingReauth++;
            delete clean.encryptedBearerToken;
            delete clean.bearerToken;
            return clean;
          });
          writeDocument(registry, document);
        }
      }
    }
    if (mode === "unified" && connections?.document) {
      writeDocument(NodePath.join(stage, "connection-catalog.json"), connections.document);
      remoteEnvironmentsNeedingReauth = connections.remoteEnvironmentsNeedingReauth;
    }
    for (const name of NodeFS.readdirSync(stage)) {
      if (
        /^(?:runtime\.json|server-runtime\.json|server-owner\.sqlite(?:-wal|-shm)?|logs|browser-artifacts|desktop-update-install\.json|update-in-progress\.json)$|\.(?:pid|lock)$/.test(
          name,
        )
      )
        NodeFS.rmSync(NodePath.join(stage, name), { recursive: true, force: true });
    }
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const clientFile = NodePath.join(stage, "client-settings.json");
    const rawClient =
      mode === "separate" ||
      !NodeFS.existsSync(NodePath.join(paths.upstreamPath, "client-settings.json"))
        ? readSettingsDocument(clientFile)
        : readDocument(clientFile);
    const client =
      typeof rawClient.settings === "object" &&
      rawClient.settings !== null &&
      !Array.isArray(rawClient.settings)
        ? (rawClient.settings as Record<string, unknown>)
        : rawClient;
    writeDocument(clientFile, {
      ...client,
      personalWorkspaceEnabled: mode === "unified",
      usageModeConfiguredAt: now,
    });
    const desktopFile = NodePath.join(stage, "desktop-settings.json");
    writeDocument(desktopFile, {
      ...readSettingsDocument(desktopFile),
      localEnvironmentEnabled: true,
      upstreamInstallMode: mode,
      upstreamSetupCompletedAt: now,
      ...(mode === "unified"
        ? {
            upstreamImportedAt: now,
            upstreamRemoteEnvironmentsNeedingReauth: remoteEnvironmentsNeedingReauth,
          }
        : {}),
    });
    if (mode === "unified" && upstreamIsRunning(paths.upstreamPath))
      throw new Error("Upstream T3 Code started during import. Quit it and check again.");
    if (NodeFS.existsSync(paths.targetPath)) {
      NodeFS.renameSync(paths.targetPath, previous);
      moved = true;
    }
    try {
      NodeFS.renameSync(stage, paths.targetPath);
    } catch (error) {
      if (moved) NodeFS.renameSync(previous, paths.targetPath);
      throw error;
    }
    if (moved && mode === "separate") NodeFS.rmSync(previous, { recursive: true, force: true });
    // Keep the previous Team state as a recovery backup for imports.
    return {
      mode,
      imported: mode === "unified",
      remoteEnvironmentsNeedingReauth,
      ...(connections?.skippedEncryptedCatalog === true
        ? { skippedEncryptedConnectionCatalog: true }
        : {}),
      restarted: true,
    };
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}
