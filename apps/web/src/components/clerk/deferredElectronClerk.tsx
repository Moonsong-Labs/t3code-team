import type { useClerk } from "@clerk/react";
import { msg } from "gt-react";
import { createContext, useContext, useState, type ComponentType, type ReactNode } from "react";

import { m } from "../../i18n/messages";
import { toastManager } from "../ui/toast";

export type DeferredClerkOpenUserProfile = ReturnType<typeof useClerk>["openUserProfile"];

export interface DeferredClerkAuthSnapshot {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly treatPendingIsSignedIn: boolean | undefined;
  readonly treatPendingUserId: string | null | undefined;
  readonly loadFailed: boolean;
  readonly getToken: (options?: { readonly template?: string }) => Promise<string | null>;
  readonly openAuthPrompt: (() => void) | null;
  readonly openUserProfile: DeferredClerkOpenUserProfile | null;
}

export interface ElectronManagedAuthShellProps {
  readonly publishableKey: string;
  readonly openSignInOnReady?: boolean;
  readonly onSignInOpened?: () => void;
  readonly onBridgeStateChange?: (state: DeferredClerkAuthSnapshot) => void;
  readonly avatarHost?: HTMLDivElement | null;
  readonly children?: ReactNode;
}

export interface DeferredElectronClerkState {
  /** True on desktop when Clerk is managed via the deferred sibling shell rather than wrapping AppRoot. */
  readonly deferred: boolean;
  /** Live auth snapshot synced from the sibling ElectronManagedAuthShell once loaded. */
  readonly auth: DeferredClerkAuthSnapshot;
  /** Loads ElectronManagedAuthShell on demand and opens Clerk sign-in once ready. */
  readonly requestSignIn: () => void;
  /** Registers the sidebar DOM slot where the sibling shell portals Clerk's UserButton once signed in. */
  readonly setAvatarHost: (element: HTMLDivElement | null) => void;
}

const INITIAL_AUTH_SNAPSHOT: DeferredClerkAuthSnapshot = {
  isLoaded: false,
  isSignedIn: false,
  userId: null,
  treatPendingIsSignedIn: false,
  treatPendingUserId: null,
  loadFailed: false,
  getToken: async () => null,
  openAuthPrompt: null,
  openUserProfile: null,
};

const DEFAULT_STATE: DeferredElectronClerkState = {
  deferred: false,
  auth: INITIAL_AUTH_SNAPSHOT,
  requestSignIn: () => undefined,
  setAvatarHost: () => undefined,
};

const DeferredElectronClerkContext = createContext<DeferredElectronClerkState>(DEFAULT_STATE);

export function useDeferredElectronClerk(): DeferredElectronClerkState {
  return useContext(DeferredElectronClerkContext);
}

export function shouldDeferElectronClerkMount(input: {
  readonly isElectron: boolean;
  readonly hasPersistedClerkTokens?: (() => boolean) | undefined;
}): boolean {
  return (
    input.isElectron &&
    typeof input.hasPersistedClerkTokens === "function" &&
    !input.hasPersistedClerkTokens()
  );
}

function loadElectronManagedAuthShell(): Promise<ComponentType<ElectronManagedAuthShellProps>> {
  return import("./ElectronManagedAuthShell").then((module) => module.default);
}

export function DeferredElectronManagedAuthShell({
  publishableKey,
  initialShell = null,
  loadShell = loadElectronManagedAuthShell,
  children,
}: {
  readonly publishableKey: string;
  readonly initialShell?: ComponentType<ElectronManagedAuthShellProps> | null;
  readonly loadShell?: () => Promise<ComponentType<ElectronManagedAuthShellProps>>;
  readonly children: ReactNode;
}) {
  const [Shell, setShell] = useState<ComponentType<ElectronManagedAuthShellProps> | null>(
    () => initialShell,
  );
  const [pendingOpenSignIn, setPendingOpenSignIn] = useState(false);
  const [loading, setLoading] = useState(false);
  const [bridgeAuth, setBridgeAuth] = useState<DeferredClerkAuthSnapshot>(INITIAL_AUTH_SNAPSHOT);
  const [avatarHost, setAvatarHost] = useState<HTMLDivElement | null>(null);

  const requestSignIn = () => {
    if (Shell !== null && bridgeAuth.openAuthPrompt !== null) {
      bridgeAuth.openAuthPrompt();
      return;
    }
    setPendingOpenSignIn(true);
    if (Shell !== null || loading) return;
    setLoading(true);
    void loadShell().then(
      (LoadedShell) => {
        setShell(() => LoadedShell);
        setLoading(false);
      },
      () => {
        setLoading(false);
        setPendingOpenSignIn(false);
        toastManager.add({
          type: "error",
          title: m(msg("T3 Connect is unavailable. Try again.")),
        });
      },
    );
  };

  return (
    <>
      <DeferredElectronClerkContext.Provider
        value={{ deferred: true, auth: bridgeAuth, requestSignIn, setAvatarHost }}
      >
        {children}
      </DeferredElectronClerkContext.Provider>
      {Shell !== null ? (
        <Shell
          publishableKey={publishableKey}
          openSignInOnReady={pendingOpenSignIn}
          onSignInOpened={() => setPendingOpenSignIn(false)}
          onBridgeStateChange={setBridgeAuth}
          avatarHost={avatarHost}
        />
      ) : null}
    </>
  );
}
