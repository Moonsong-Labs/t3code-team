import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { useAuth, useClerk } from "@clerk/react";
import { useEffect, useEffectEvent, useRef } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { resolveClerkSignInProps } from "./authRedirect";
import { clerkAppearance } from "./clerkAppearance";
import type { ElectronManagedAuthShellProps } from "./deferredElectronClerk";

function ElectronPendingSignInOpener({
  openSignInOnReady,
  onSignInOpened,
}: {
  readonly openSignInOnReady: boolean;
  readonly onSignInOpened?: (() => void) | undefined;
}) {
  const clerk = useClerk();
  const { isLoaded } = useAuth();
  const openedRef = useRef(false);
  const handleOpened = useEffectEvent(() => {
    onSignInOpened?.();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opens Clerk's external sign-in modal once Clerk finishes initializing after a deferred user-initiated sign-in click.
  useEffect(() => {
    if (!openSignInOnReady) {
      openedRef.current = false;
      return;
    }
    if (!isLoaded || openedRef.current) return;
    openedRef.current = true;
    clerk.openSignIn(resolveClerkSignInProps(window.location.href, true));
    handleOpened();
  }, [clerk, isLoaded, openSignInOnReady]);

  return null;
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  openSignInOnReady = false,
  onSignInOpened,
  children,
}: ElectronManagedAuthShellProps) {
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} passkeys={passkeys}>
      <ManagedRelayAuthProvider>
        <ElectronPendingSignInOpener
          openSignInOnReady={openSignInOnReady}
          onSignInOpened={onSignInOpened}
        />
        {children}
      </ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
