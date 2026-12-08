import { createContext, useContext, useState, type ComponentType, type ReactNode } from "react";

export interface ElectronManagedAuthShellProps {
  readonly publishableKey: string;
  readonly openSignInOnReady?: boolean;
  readonly onSignInOpened?: () => void;
  readonly children: ReactNode;
}

export interface DeferredElectronClerkState {
  /** True on desktop when T3 Connect is configured but Clerk has not been mounted yet. */
  readonly deferred: boolean;
  /** Loads ElectronManagedAuthShell on demand and opens Clerk sign-in once ready. */
  readonly requestSignIn: () => void;
}

const DEFAULT_STATE: DeferredElectronClerkState = {
  deferred: false,
  requestSignIn: () => undefined,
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

  const requestSignIn = () => {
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
      },
    );
  };

  if (Shell !== null) {
    return (
      <Shell
        publishableKey={publishableKey}
        openSignInOnReady={pendingOpenSignIn}
        onSignInOpened={() => setPendingOpenSignIn(false)}
      >
        {children}
      </Shell>
    );
  }

  return (
    <DeferredElectronClerkContext.Provider value={{ deferred: true, requestSignIn }}>
      {children}
    </DeferredElectronClerkContext.Provider>
  );
}
