import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { useAuth, useClerk } from "@clerk/react";
import { useEffect, useEffectEvent, useRef } from "react";
import { createPortal } from "react-dom";
import { clerkUIScriptUrl } from "@clerk/react/internal";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { resolveClerkSignInProps } from "./authRedirect";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";
import { useClerkLoadFailed } from "./clerkLoadFailure";
import type {
  DeferredClerkAuthSnapshot,
  ElectronManagedAuthShellProps,
} from "./deferredElectronClerk";
import { ConfiguredT3ConnectSidebarAvatar } from "./T3ConnectSidebarSignIn";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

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

function ElectronClerkRuntimeBridge({
  onBridgeStateChange,
  avatarHost,
}: {
  readonly onBridgeStateChange: (state: DeferredClerkAuthSnapshot) => void;
  readonly avatarHost: HTMLDivElement | null;
}) {
  const clerk = useClerk();
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const { isSignedIn: treatPendingIsSignedIn, userId: treatPendingUserId } = useAuth({
    treatPendingAsSignedOut: false,
  });
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const publishState = useEffectEvent((state: DeferredClerkAuthSnapshot) => {
    onBridgeStateChange(state);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mirrors Clerk auth state from the sibling ElectronManagedAuthShell into DeferredElectronClerkContext without remounting AppRoot.
  useEffect(() => {
    publishState({
      isLoaded,
      isSignedIn,
      userId,
      treatPendingIsSignedIn,
      treatPendingUserId,
      loadFailed,
      getToken,
      openAuthPrompt: isLoaded || loadFailed ? openAuthPrompt : null,
      openUserProfile: (params) => clerk.openUserProfile(params),
    });
  }, [
    clerk,
    getToken,
    isLoaded,
    isSignedIn,
    loadFailed,
    openAuthPrompt,
    treatPendingIsSignedIn,
    treatPendingUserId,
    userId,
  ]);

  if (!avatarHost || !isLoaded || !isSignedIn) return null;
  return createPortal(<ConfiguredT3ConnectSidebarAvatar />, avatarHost);
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  openSignInOnReady = false,
  onSignInOpened,
  onBridgeStateChange,
  avatarHost = null,
  children,
}: ElectronManagedAuthShellProps) {
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} passkeys={passkeys}>
      <ManagedRelayAuthProvider>
        <ElectronPendingSignInOpener
          openSignInOnReady={openSignInOnReady}
          onSignInOpened={onSignInOpened}
        />
        {onBridgeStateChange ? (
          <ElectronClerkRuntimeBridge
            onBridgeStateChange={onBridgeStateChange}
            avatarHost={avatarHost}
          />
        ) : null}
        {children}
      </ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
