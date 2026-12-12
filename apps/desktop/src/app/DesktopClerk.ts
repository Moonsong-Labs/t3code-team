import { createClerkBridge } from "@clerk/electron";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pre-ready sync check reads clerk-tokens.json without invoking safeStorage.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pre-ready path resolution for clerk-tokens.json before Effect FS is ready.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { storage } from "@clerk/electron/storage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { parseTeamJoinLink } from "@t3tools/contracts";
import { codexAuthDeliveryUrl, readCodexAuthHandoff } from "@t3tools/shared/codexAuthHandoff";
import { receiveCodexAuthCallback, CodexAuthCallbackError } from "./CodexAuthCallback.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { clerkFrontendApiHostnameFromPublishableKey } from "@t3tools/shared/relayAuth";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;

export class DesktopClerkBridgeInitializationError extends Schema.TaggedError<DesktopClerkBridgeInitializationError>()(
  "DesktopClerkBridgeInitializationError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to initialize the desktop Clerk bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

export class DesktopClerkBridgeCleanupError extends Schema.TaggedError<DesktopClerkBridgeCleanupError>()(
  "DesktopClerkBridgeCleanupError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to clean up the desktop Clerk bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

export class DesktopClerk extends Context.Service<
  DesktopClerk,
  {
    readonly hasPersistedTokens: Effect.Effect<boolean>;
    readonly enableTokenPersistence: Effect.Effect<void>;
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | ElectronWindow.ElectronWindow
      | DesktopWebLinks.DesktopWebLinks
      | Scope.Scope
    >;
  }
>()("@t3tools/desktop/app/DesktopClerk") {}

function resolveDesktopClerkFrontendApiHostname(
  publishableKey: string | undefined,
): string | undefined {
  const normalizedKey = publishableKey?.trim();
  if (!normalizedKey) return undefined;

  try {
    return clerkFrontendApiHostnameFromPublishableKey(normalizedKey);
  } catch {
    return undefined;
  }
}

export const desktopClerkFrontendApiHostname = resolveDesktopClerkFrontendApiHostname(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);

export const CLERK_CLIENT_JWT_KEY = "__clerk_client_jwt";
export const CLERK_TOKENS_FILENAME = "clerk-tokens.json";

export interface ClerkTokenStorage {
  readonly getItem: (key: string) => Promise<string | null> | string | null;
  readonly setItem: (key: string, value: string) => Promise<void> | void;
  readonly removeItem: (key: string) => Promise<void> | void;
}

/** Plain filesystem check for persisted Clerk tokens; never invokes Electron safeStorage. */
function hasPersistedClerkTokens(tokenDirectory: string): boolean {
  const tokenFilePath = NodePath.join(tokenDirectory, CLERK_TOKENS_FILENAME);
  if (!NodeFS.existsSync(tokenFilePath)) return false;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(tokenFilePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    return Object.values(parsed as Record<string, unknown>).some(
      (value) => typeof value === "string" && value.length > 0,
    );
  } catch {
    return false;
  }
}

/**
 * Keeps anonymous `__clerk_client_jwt` values in memory until the user signs in (or a persisted
 * token file already exists on disk), avoiding macOS Keychain prompts on fresh first boot.
 */
export function createDeferredClerkStorage(
  tokenDirectory: string,
  createPersistent: (directory: string) => ClerkTokenStorage = (directory) =>
    storage({ path: directory }),
): {
  readonly storage: ClerkTokenStorage;
  readonly hasPersistedTokens: () => boolean;
  readonly enablePersistence: () => Promise<void>;
} {
  const memory = new Map<string, string>();
  let persistenceEnabled = hasPersistedClerkTokens(tokenDirectory);
  let persistent: ClerkTokenStorage | null = null;
  const ensurePersistent = () => (persistent ??= createPersistent(tokenDirectory));

  return {
    storage: {
      async getItem(key) {
        const inMemory = memory.get(key);
        if (inMemory !== undefined) return inMemory;
        if (!persistenceEnabled && !hasPersistedClerkTokens(tokenDirectory)) return null;
        persistenceEnabled = true;
        return await ensurePersistent().getItem(key);
      },
      async setItem(key, value) {
        if (
          key === CLERK_CLIENT_JWT_KEY &&
          !persistenceEnabled &&
          !hasPersistedClerkTokens(tokenDirectory)
        ) {
          memory.set(key, value);
          return;
        }
        persistenceEnabled = true;
        memory.delete(key);
        await ensurePersistent().setItem(key, value);
      },
      async removeItem(key) {
        memory.delete(key);
        if (persistent !== null || hasPersistedClerkTokens(tokenDirectory)) {
          await ensurePersistent().removeItem(key);
          if (!hasPersistedClerkTokens(tokenDirectory)) {
            persistenceEnabled = false;
          }
        }
      },
    },
    hasPersistedTokens: () => hasPersistedClerkTokens(tokenDirectory),
    enablePersistence: async () => {
      persistenceEnabled = true;
      if (memory.size === 0) return;
      const target = ensurePersistent();
      const entries = [...memory.entries()];
      for (const [key, value] of entries) {
        await target.setItem(key, value);
        if (memory.get(key) === value) {
          memory.delete(key);
        }
      }
    },
  };
}

function createDesktopClerkBridge(tokenStorage: ClerkTokenStorage, isDevelopment: boolean) {
  return createClerkBridge({
    storage: tokenStorage,
    manageSingleInstanceLock: false,
    passkeys: true,
    renderer: {
      scheme: ElectronProtocol.getDesktopScheme(isDevelopment),
      host: ElectronProtocol.DESKTOP_HOST,
    },
  });
}

// Matches devSupervisedLaunchFlag in apps/desktop/scripts/dev-electron.mjs.
const DEV_SUPERVISED_LAUNCH_FLAG = "--t3code-dev-supervised";

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;
  const path = yield* Path.Path;

  // Must not yield: the bridge registers a scheme Electron rejects once ready.
  const userDataPath = yield* DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  // Clerk skips the profile lock on macOS. Interrupt before runtime construction because quit is asynchronous.
  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }
  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: process.versions.electron,
  });

  const pendingSecondInstances: Array<readonly string[]> = [];
  let handleSecondInstance = (argv: readonly string[]) => {
    pendingSecondInstances.push(argv);
  };
  yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
    handleSecondInstance(argv);
  });
  // macOS hands a launch link to open-url, which can fire before configure runs.
  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  const tokenDirectory = path.resolve(environment.stateDir, "clerk");
  const deferredStorage = createDeferredClerkStorage(tokenDirectory);

  yield* Effect.acquireRelease(
    Effect.try({
      try: () => createDesktopClerkBridge(deferredStorage.storage, environment.isDevelopment),
      catch: (cause) =>
        new DesktopClerkBridgeInitializationError({
          stateDir: environment.stateDir,
          isDevelopment: environment.isDevelopment,
          cause,
        }),
    }),
    (bridge) =>
      Effect.try({
        try: () => bridge.cleanup(),
        catch: (cause) =>
          new DesktopClerkBridgeCleanupError({
            stateDir: environment.stateDir,
            isDevelopment: environment.isDevelopment,
            cause,
          }),
      }).pipe(Effect.orDie),
  );

  return DesktopClerk.of({
    hasPersistedTokens: Effect.sync(() => deferredStorage.hasPersistedTokens()),
    enableTokenPersistence: Effect.promise(() => deferredStorage.enablePersistence()).pipe(
      Effect.catchDefect(() => Effect.void),
    ),
    configure: Effect.gen(function* () {
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
      const runPromise = Effect.runPromiseWith(context);

      const startProviderAuthHandoff = (value: string | undefined) => {
        if (!value) return false;
        const request = readCodexAuthHandoff(value, environment.isDevelopment);
        if (!request) return false;
        void runPromise(
          Effect.gen(function* () {
            yield* electronApp.whenReady;
            yield* Effect.tryPromise({
              try: (signal) =>
                receiveCodexAuthCallback(
                  request.authorizationUrl,
                  (url) => runPromise(shell.openExternal(url)),
                  (callbackUrl) => codexAuthDeliveryUrl(request, callbackUrl),
                  signal,
                ),
              catch: () =>
                new CodexAuthCallbackError({
                  detail:
                    "Could not receive hosted web ChatGPT sign-in. Retry or use the redirect URL in the web app.",
                }),
            });
          }).pipe(
            Effect.catch(() => Effect.logWarning("Could not complete ChatGPT desktop handoff.")),
          ),
        );
        return true;
      };
      const resumeProviderAuth = (value: string | undefined) => {
        const destination = providerAuthReturnUrl(value);
        const expectedOrigin = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}://app`;
        if (!destination?.startsWith(`${expectedOrigin}/`)) return false;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isNone(mainWindow)) return;
            yield* Effect.promise(() => mainWindow.value.loadURL(destination));
            yield* electronWindow.reveal(mainWindow.value);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not return to provider setup", cause),
            ),
          ),
        );
        return true;
      };
      const openAppLink = (value: string | undefined) => {
        if (
          !value ||
          (promptLinkAppPath(value) === null &&
            readPairingAppLink(value) === null &&
            parseTeamJoinLink(value) === null)
        )
          return false;
        void runPromise(webLinks.receive(value));
        return true;
      };
      const args = yield* HostProcess.Arguments;
      args.some((value) => startProviderAuthHandoff(value) || openAppLink(value));
      const openWebLink = (url: string) => {
        if (!DesktopWebLinks.isWebLink(url)) return false;
        void runPromise(webLinks.receive(url));
        return true;
      };
      handleOpenUrl = (url) =>
        startProviderAuthHandoff(url) ||
        resumeProviderAuth(url) ||
        openWebLink(url) ||
        openAppLink(url);
      for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);
      yield* electronApp.on("open-file", (event: { preventDefault: () => void }, path: string) => {
        if (!DesktopWebLinks.isWebPageFile(path)) return;
        event.preventDefault();
        void runPromise(webLinks.receive(NodeURL.pathToFileURL(path).href));
      });
      handleSecondInstance = (argv) => {
        // dev-electron.mjs tags its launches. One that lost the single-instance lock to a
        // window still running must not pull that window forward.
        if (argv?.includes(DEV_SUPERVISED_LAUNCH_FLAG)) return;
        if (
          argv?.some(
            (value) =>
              startProviderAuthHandoff(value) || resumeProviderAuth(value) || openAppLink(value),
          )
        )
          return;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
          }),
        );
      };
      for (const argv of pendingSecondInstances.splice(0)) handleSecondInstance(argv);
    }).pipe(Effect.withSpan("desktop.clerk.configure")),
  });
});

export const layer = Layer.effect(DesktopClerk, make);
