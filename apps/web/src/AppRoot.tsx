import { RouterProvider } from "@tanstack/react-router";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { DeferredElectronManagedAuthShell } from "./components/clerk/deferredElectronClerk";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({
  router,
  deferredClerkPublishableKey,
}: {
  readonly router: AppRouter;
  readonly deferredClerkPublishableKey?: string;
}) {
  const content = (
    <>
      <RouterProvider router={router} />
      <ElectronBrowserHost />
      <QuitHoldOverlay />
    </>
  );
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        {deferredClerkPublishableKey ? (
          <DeferredElectronManagedAuthShell publishableKey={deferredClerkPublishableKey}>
            {content}
          </DeferredElectronManagedAuthShell>
        ) : (
          content
        )}
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
