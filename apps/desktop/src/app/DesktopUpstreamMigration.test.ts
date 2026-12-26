// oxlint-disable effecttsgo/node-builtin-import -- Isolated filesystem fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { completeUpstreamSetup as completeUpstreamSetupIpc } from "../ipc/methods/upstreamMigration.ts";
import { DesktopConnectionCatalogStore } from "./DesktopConnectionCatalogStore.ts";
import { DesktopEnvironment } from "./DesktopEnvironment.ts";
import { DesktopLifecycle } from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import {
  completeUpstreamSetup,
  getUpstreamMigrationStatus,
  type MigrationPaths,
} from "./DesktopUpstreamMigration.ts";

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upstream-migration-"));
  const paths: MigrationPaths = {
    upstreamPath: NodePath.join(root, "upstream", "userdata"),
    targetPath: NodePath.join(root, "team", "userdata"),
    appDataDirectory: NodePath.join(root, "appdata"),
    homeOverridden: false,
  };
  NodeFS.mkdirSync(paths.upstreamPath, { recursive: true });
  NodeFS.mkdirSync(paths.targetPath, { recursive: true });
  const write = (name: string, value: unknown, target = paths.upstreamPath) =>
    NodeFS.writeFileSync(NodePath.join(target, name), JSON.stringify(value));
  return {
    paths,
    write,
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string) => {
    for (const name of NodeFS.readdirSync(dir).sort()) {
      const file = NodePath.join(dir, name);
      const info = NodeFS.lstatSync(file);
      result[NodePath.relative(root, file)] = info.isSymbolicLink()
        ? `link:${NodeFS.readlinkSync(file)}`
        : info.isDirectory()
          ? "directory"
          : NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
      if (info.isDirectory()) visit(file);
    }
  };
  visit(root);
  return result;
}

describe("DesktopUpstreamMigration", () => {
  it("detects profiles and skips configured installs and custom homes", () => {
    using f = fixture();
    expect(getUpstreamMigrationStatus(f.paths).detected).toBe(false);
    NodeFS.mkdirSync(NodePath.join(f.paths.appDataDirectory, "T3 Code"), { recursive: true });
    expect(getUpstreamMigrationStatus(f.paths).setupRequired).toBe(true);
    expect(getUpstreamMigrationStatus({ ...f.paths, homeOverridden: true }).setupRequired).toBe(
      false,
    );
    f.write("client-settings.json", { usageModeConfiguredAt: "already" }, f.paths.targetPath);
    expect(getUpstreamMigrationStatus(f.paths).setupRequired).toBe(false);
    NodeFS.rmSync(NodePath.join(f.paths.targetPath, "client-settings.json"));
    f.write("desktop-settings.json", { upstreamSetupCompletedAt: "already" }, f.paths.targetPath);
    expect(getUpstreamMigrationStatus(f.paths).setupRequired).toBe(false);
  });
  it("refuses a live upstream process and preserves both installs on failure", async () => {
    using f = fixture();
    f.write("runtime.json", { pid: process.pid });
    f.write("settings.json", {});
    f.write("client-settings.json", { sentinel: true }, f.paths.targetPath);
    expect(getUpstreamMigrationStatus(f.paths).running).toBe(true);
    await expect(completeUpstreamSetup(f.paths, "unified")).rejects.toThrow("Quit upstream");
    expect(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "client-settings.json"), "utf8"),
      ),
    ).toEqual({ sentinel: true });
  });
  it("copies a consistent database and assets, preserves symlinks and permissions, strips foreign tokens and runtime files", async () => {
    using f = fixture();
    const db = new NodeSqlite.DatabaseSync(NodePath.join(f.paths.upstreamPath, "statev2.sqlite"));
    db.exec(
      "CREATE TABLE threads (worktreePath TEXT); INSERT INTO threads VALUES ('/upstream/worktrees/existing')",
    );
    db.close();
    f.write("settings.json", { theme: "dark" });
    f.write("client-settings.json", { personalWorkspaceEnabled: false });
    f.write("saved-environments.json", {
      version: 1,
      records: [
        {
          environmentId: "remote",
          encryptedBearerToken: "foreign-keychain",
          desktopSsh: { hostname: "host" },
        },
      ],
    });
    NodeFS.mkdirSync(NodePath.join(f.paths.upstreamPath, "secrets"), { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(f.paths.upstreamPath, "secrets", "key"), "secret", {
      mode: 0o600,
    });
    NodeFS.mkdirSync(NodePath.join(f.paths.upstreamPath, "attachments"));
    NodeFS.symlinkSync(
      "/existing/asset",
      NodePath.join(f.paths.upstreamPath, "attachments", "link"),
    );
    for (const name of [
      "runtime.json",
      "desktop-update-install.json",
      "update-in-progress.json",
      "test.lock",
    ])
      f.write(name, {});
    const profile = NodePath.join(f.paths.appDataDirectory, "t3code");
    NodeFS.mkdirSync(profile, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(profile, "Preferences"), "upstream-profile");
    const beforeHome = snapshot(NodePath.dirname(f.paths.upstreamPath));
    const beforeProfile = snapshot(profile);
    const result = await completeUpstreamSetup(f.paths, "unified");
    expect(snapshot(NodePath.dirname(f.paths.upstreamPath))).toEqual(beforeHome);
    expect(snapshot(profile)).toEqual(beforeProfile);
    expect(result.remoteEnvironmentsNeedingReauth).toBe(1);
    const imported = new NodeSqlite.DatabaseSync(
      NodePath.join(f.paths.targetPath, "statev2.sqlite"),
      { readOnly: true },
    );
    expect(imported.prepare("SELECT worktreePath FROM threads").get()?.worktreePath).toBe(
      "/upstream/worktrees/existing",
    );
    imported.close();
    expect(NodeFS.readlinkSync(NodePath.join(f.paths.targetPath, "attachments", "link"))).toBe(
      "/existing/asset",
    );
    expect(NodeFS.statSync(NodePath.join(f.paths.targetPath, "secrets", "key")).mode & 0o777).toBe(
      0o600,
    );
    expect(NodeFS.statSync(NodePath.join(f.paths.targetPath, "secrets")).mode & 0o777).toBe(0o700);
    const registry = JSON.parse(
      NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "saved-environments.json"), "utf8"),
    );
    expect(registry.records[0].encryptedBearerToken).toBeUndefined();
    expect(registry.records[0].desktopSsh.hostname).toBe("host");
    expect(
      NodeFS.readFileSync(NodePath.join(f.paths.upstreamPath, "saved-environments.json"), "utf8"),
    ).toContain("foreign-keychain");
    for (const name of [
      "runtime.json",
      "desktop-update-install.json",
      "update-in-progress.json",
      "test.lock",
    ])
      expect(NodeFS.existsSync(NodePath.join(f.paths.targetPath, name))).toBe(false);
    expect(getUpstreamMigrationStatus(f.paths).imported).toBe(true);
  });
  it("separate mode keeps local backend enabled and never imports upstream data", async () => {
    using f = fixture();
    f.write("settings.json", { upstream: true });
    f.write("desktop-settings.json", { updateChannel: "nightly" }, f.paths.targetPath);
    await completeUpstreamSetup(f.paths, "separate");
    const desktop = JSON.parse(
      NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "desktop-settings.json"), "utf8"),
    );
    const client = JSON.parse(
      NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "client-settings.json"), "utf8"),
    );
    expect(desktop).toMatchObject({
      upstreamInstallMode: "separate",
      updateChannel: "nightly",
      localEnvironmentEnabled: true,
    });
    expect(client.personalWorkspaceEnabled).toBe(false);
    expect(client.usageModeConfiguredAt).toBeTruthy();
    expect(NodeFS.existsSync(NodePath.join(f.paths.targetPath, "settings.json"))).toBe(false);
  });
  it("requires confirmation before replacing configured Team data", async () => {
    using f = fixture();
    f.write("settings.json", {});
    f.write("client-settings.json", { usageModeConfiguredAt: "already" }, f.paths.targetPath);
    NodeFS.writeFileSync(NodePath.join(f.paths.targetPath, "statev2.sqlite"), "existing");
    await expect(completeUpstreamSetup(f.paths, "unified")).rejects.toThrow("Confirm replacement");
    expect(NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "statev2.sqlite"), "utf8")).toBe(
      "existing",
    );
  });
});

it("refuses a locked upstream home even without runtime metadata", async () => {
  using f = fixture();
  f.write("settings.json", {});
  const owner = new NodeSqlite.DatabaseSync(
    NodePath.join(f.paths.upstreamPath, "server-owner.sqlite"),
  );
  try {
    owner.exec("CREATE TABLE owner (id INTEGER); BEGIN EXCLUSIVE");
    expect(getUpstreamMigrationStatus(f.paths).running).toBe(true);
    await expect(completeUpstreamSetup(f.paths, "unified")).rejects.toThrow("Quit upstream");
  } finally {
    owner.close();
  }
});

it("rejects target aliases into upstream and preserves Team data after a corrupt source copy", async () => {
  using f = fixture();
  f.write("settings.json", {});
  NodeFS.writeFileSync(NodePath.join(f.paths.upstreamPath, "statev2.sqlite"), "corrupt");
  f.write("settings.json", { team: true }, f.paths.targetPath);
  await expect(completeUpstreamSetup(f.paths, "unified")).rejects.toThrow();
  expect(
    JSON.parse(NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "settings.json"), "utf8")),
  ).toEqual({ team: true });
  const alias = NodePath.join(NodePath.dirname(f.paths.targetPath), "alias");
  NodeFS.symlinkSync(f.paths.upstreamPath, alias);
  await expect(
    completeUpstreamSetup({ ...f.paths, targetPath: alias }, "separate"),
  ).rejects.toThrow("custom T3CODE_HOME");
});

it("recovers committed WAL rows entirely on the copied database without modifying the source", async () => {
  using f = fixture();
  const db = new NodeSqlite.DatabaseSync(NodePath.join(f.paths.upstreamPath, "statev2.sqlite"));
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE threads (id INTEGER); INSERT INTO threads VALUES (42)",
    );
    const before = snapshot(NodePath.dirname(f.paths.upstreamPath));
    await completeUpstreamSetup(f.paths, "unified");
    expect(snapshot(NodePath.dirname(f.paths.upstreamPath))).toEqual(before);
    const imported = new NodeSqlite.DatabaseSync(
      NodePath.join(f.paths.targetPath, "statev2.sqlite"),
    );
    try {
      expect(imported.prepare("SELECT id FROM threads").get()?.id).toBe(42);
    } finally {
      imported.close();
    }
  } finally {
    db.close();
  }
});

it("refuses a source userdata symlink into Team for both setup modes without changing either home", async () => {
  using f = fixture();
  f.write("client-settings.json", { personalWorkspaceEnabled: true }, f.paths.targetPath);
  NodeFS.rmdirSync(f.paths.upstreamPath);
  NodeFS.symlinkSync(f.paths.targetPath, f.paths.upstreamPath);
  const beforeUpstream = snapshot(NodePath.dirname(f.paths.upstreamPath));
  const beforeTeam = snapshot(f.paths.targetPath);
  for (const mode of ["separate", "unified"] as const)
    await expect(completeUpstreamSetup(f.paths, mode)).rejects.toThrow("upstream directory alias");
  expect(snapshot(NodePath.dirname(f.paths.upstreamPath))).toEqual(beforeUpstream);
  expect(snapshot(f.paths.targetPath)).toEqual(beforeTeam);
});

it("keeps existing Team catalogs and refuses modern upstream catalogs unless prepared", async () => {
  using f = fixture();
  f.write("settings.json", {});
  f.write("connection-catalog.json", { version: 1, encryptedCatalog: "team" }, f.paths.targetPath);
  await completeUpstreamSetup(f.paths, "unified");
  expect(
    NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "connection-catalog.json"), "utf8"),
  ).toContain("team");
  f.write("connection-catalog.json", { version: 1, encryptedCatalog: "foreign" });
  await expect(completeUpstreamSetup(f.paths, "unified", true)).rejects.toThrow(
    "must be decrypted",
  );
  const skipped = await completeUpstreamSetup(f.paths, "unified", true, {
    remoteEnvironmentsNeedingReauth: 0,
    skippedEncryptedCatalog: true,
  });
  expect(skipped.imported).toBe(true);
  expect(skipped.skippedEncryptedConnectionCatalog).toBe(true);
  expect(
    NodeFS.readFileSync(NodePath.join(f.paths.targetPath, "connection-catalog.json"), "utf8"),
  ).toContain("team");
});

it("does not copy stale upstream saved-environments.json when skipping an undecryptable modern catalog on a fresh install", async () => {
  using f = fixture();
  f.write("settings.json", { theme: "dark" });
  f.write("connection-catalog.json", { version: 1, encryptedCatalog: "foreign" });
  f.write("saved-environments.json", {
    records: [
      {
        environmentId: "stale-remote",
        encryptedBearerToken: "stale-token",
        desktopSsh: { alias: "old-box", hostname: "old-box", username: null, port: null },
      },
    ],
  });
  const result = await completeUpstreamSetup(f.paths, "unified", false, {
    remoteEnvironmentsNeedingReauth: 0,
    skippedEncryptedCatalog: true,
  });
  expect(result.imported).toBe(true);
  expect(result.skippedEncryptedConnectionCatalog).toBe(true);
  expect(result.remoteEnvironmentsNeedingReauth).toBe(0);
  expect(NodeFS.existsSync(NodePath.join(f.paths.targetPath, "saved-environments.json"))).toBe(
    false,
  );
  expect(NodeFS.existsSync(NodePath.join(f.paths.targetPath, "connection-catalog.json"))).toBe(
    false,
  );
});

it("requires confirmation for v2 threads and local Team state and reports imports unavailable for custom homes", async () => {
  using f = fixture();
  f.write("settings.json", {});
  const db = new NodeSqlite.DatabaseSync(NodePath.join(f.paths.targetPath, "statev2.sqlite"));
  db.exec(
    "CREATE TABLE orchestration_v2_projection_threads (id TEXT); INSERT INTO orchestration_v2_projection_threads VALUES ('thread'); CREATE TABLE team_workspaces (id TEXT); INSERT INTO team_workspaces VALUES ('team')",
  );
  db.close();
  expect(getUpstreamMigrationStatus(f.paths).hasLocalPersonalData).toBe(true);
  await expect(completeUpstreamSetup(f.paths, "unified")).rejects.toThrow("Confirm replacement");
  expect(getUpstreamMigrationStatus({ ...f.paths, homeOverridden: true }).importAvailable).toBe(
    false,
  );
});

it("recovers malformed Team preference files through separate setup without modifying upstream", async () => {
  using f = fixture();
  f.write("settings.json", {});
  NodeFS.writeFileSync(NodePath.join(f.paths.targetPath, "desktop-settings.json"), "{");
  NodeFS.writeFileSync(NodePath.join(f.paths.targetPath, "client-settings.json"), "{");
  expect(getUpstreamMigrationStatus(f.paths).setupRequired).toBe(true);
  const before = snapshot(f.paths.upstreamPath);
  await completeUpstreamSetup(f.paths, "separate");
  expect(getUpstreamMigrationStatus(f.paths).setupRequired).toBe(false);
  expect(snapshot(f.paths.upstreamPath)).toEqual(before);
  expect(
    NodeFS.readdirSync(NodePath.dirname(f.paths.targetPath)).filter((name) =>
      name.endsWith("-previous"),
    ),
  ).toEqual([]);
});

it("ignores a reused runtime PID once the upstream ownership lock is free", () => {
  using f = fixture();
  f.write("settings.json", {});
  f.write("server-runtime.json", { pid: process.pid });
  const db = new NodeSqlite.DatabaseSync(
    NodePath.join(f.paths.upstreamPath, "server-owner.sqlite"),
  );
  db.exec("CREATE TABLE owner (id INTEGER)");
  db.close();
  expect(getUpstreamMigrationStatus(f.paths).running).toBe(false);
});

it("preserves Team legacy tokens and ignores malformed Team legacy preferences when upstream has no matching files", async () => {
  for (const content of ['{"version":1,"records":[{"encryptedBearerToken":"team-secret"}]}', "{"]) {
    using f = fixture();
    f.write("settings.json", {});
    const registry = NodePath.join(f.paths.targetPath, "saved-environments.json");
    NodeFS.writeFileSync(registry, content);
    NodeFS.writeFileSync(NodePath.join(f.paths.targetPath, "client-settings.json"), "{");
    const result = await completeUpstreamSetup(f.paths, "unified");
    expect(result.remoteEnvironmentsNeedingReauth).toBe(0);
    expect(NodeFS.readFileSync(registry, "utf8")).toBe(content);
  }
});

describe("completeUpstreamSetup IPC orchestration", () => {
  const makeIpcLayer = (input: {
    readonly homeDirectory: string;
    readonly stateDir: string;
    readonly appDataDirectory: string;
    readonly desiredRunning: boolean;
    readonly events: Array<string>;
  }) =>
    Layer.mergeAll(
      NodeServices.layer,
      DesktopShutdown.layer,
      DesktopState.layer,
      Layer.succeed(
        DesktopWindow.DesktopWindow,
        {} as unknown as DesktopWindow.DesktopWindow["Service"],
      ),
      Layer.succeed(ElectronApp.ElectronApp, {} as unknown as ElectronApp.ElectronApp["Service"]),
      Layer.succeed(
        ElectronTheme.ElectronTheme,
        {} as unknown as ElectronTheme.ElectronTheme["Service"],
      ),
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
      Layer.effect(
        DesktopEnvironment,
        Effect.map(
          Path.Path,
          (path) =>
            ({
              path,
              homeDirectory: input.homeDirectory,
              stateDir: input.stateDir,
              appDataDirectory: input.appDataDirectory,
            }) as unknown as DesktopEnvironment["Service"],
        ),
      ).pipe(Layer.provide(Path.layer)),
      Layer.succeed(DesktopConnectionCatalogStore, {
        get: Effect.succeedNone,
      } as unknown as DesktopConnectionCatalogStore["Service"]),
      Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
        isEncryptionAvailable: Effect.succeed(false),
        selectedStorageBackend: Effect.succeedNone,
      } as unknown as ElectronSafeStorage.ElectronSafeStorage["Service"]),
      Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
        load: Effect.sync(() => {
          input.events.push("settings.load");
        }),
      } as unknown as DesktopAppSettings.DesktopAppSettings["Service"]),
      Layer.succeed(DesktopLifecycle, {
        register: () => Effect.void,
        relaunch: (reason: string) =>
          Effect.sync(() => {
            input.events.push(`relaunch:${reason}`);
          }),
      }),
      Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
        primary: Effect.succeed({
          snapshot: Effect.succeed({ desiredRunning: input.desiredRunning }),
          stop: () =>
            Effect.sync(() => {
              input.events.push("backend.stop");
            }),
          start: Effect.sync(() => {
            input.events.push("backend.start");
          }),
        }),
      } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
    );

  it.effect("restarts the stopped local backend when migration fails", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upstream-ipc-fail-"));
      try {
        const homeDirectory = NodePath.join(root, "home");
        const upstreamPath = NodePath.join(homeDirectory, ".t3", "userdata");
        const stateDir = NodePath.join(root, "team", "userdata");
        const appDataDirectory = NodePath.join(root, "appdata");
        NodeFS.mkdirSync(upstreamPath, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(upstreamPath, "settings.json"), "{}");
        // Corrupt SQLite database fails Migration.completeUpstreamSetup after backend.stop().
        NodeFS.writeFileSync(NodePath.join(upstreamPath, "statev2.sqlite"), "corrupt");

        const events: Array<string> = [];
        const exit = yield* Effect.exit(
          completeUpstreamSetupIpc.handler({ mode: "unified", allowOverwrite: false }),
        ).pipe(
          Effect.provide(
            makeIpcLayer({
              homeDirectory,
              stateDir,
              appDataDirectory,
              desiredRunning: true,
              events,
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          expect(Option.isSome(failure)).toBe(true);
          if (Option.isSome(failure)) {
            expect(failure.value._tag).toBe("UpstreamMigrationError");
          }
        }
        expect(events).toEqual(["backend.stop", "backend.start"]);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("stops backend, reloads settings, and relaunches on success", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upstream-ipc-ok-"));
      try {
        const homeDirectory = NodePath.join(root, "home");
        const upstreamPath = NodePath.join(homeDirectory, ".t3", "userdata");
        const stateDir = NodePath.join(root, "team", "userdata");
        const appDataDirectory = NodePath.join(root, "appdata");
        NodeFS.mkdirSync(upstreamPath, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(upstreamPath, "settings.json"), "{}");

        const events: Array<string> = [];
        const result = yield* completeUpstreamSetupIpc
          .handler({ mode: "separate", allowOverwrite: false })
          .pipe(
            Effect.provide(
              makeIpcLayer({
                homeDirectory,
                stateDir,
                appDataDirectory,
                desiredRunning: true,
                events,
              }),
            ),
          );
        expect(result).toMatchObject({ mode: "separate" });
        expect(events).toEqual([
          "backend.stop",
          "settings.load",
          "relaunch:upstream-setup-completed",
        ]);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
