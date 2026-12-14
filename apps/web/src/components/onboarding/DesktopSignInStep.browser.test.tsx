import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";

it("opens agent setup without a Clerk provider on a fresh desktop install", async () => {
  // Electron installs its bridge before the app detects the platform at module load.
  using _bridge = stubGlobal("desktopBridge", {
    connectConfig: {
      clerkPublishableKey: "pk_test_example",
      clerkJwtTemplate: "t3",
      relayUrl: "https://relay.example.org",
    },
    getRelayTelemetryEnabled: () => false,
    getAppBranding: () => null,
    getLocalEnvironmentEnabled: () => true,
    getSystemLocale: () => null,
  });
  const { isElectron } = await import("../../env");
  const { hasCloudPublicConfig } = await import("../../cloud/publicConfig");
  expect(isElectron && hasCloudPublicConfig()).toBe(true);
  const { __setClientSettingsForTests } = await import("../../hooks/useSettings");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const { DeferredElectronManagedAuthShell } = await import("../clerk/deferredElectronClerk");
  const { DesktopSignInStep } = await import("./DesktopSignInStep");
  await using screen = await render(
    <DeferredElectronManagedAuthShell publishableKey="unused">
      <DesktopSignInStep enabled>Set up agents</DesktopSignInStep>
    </DeferredElectronManagedAuthShell>,
  );
  await expect.element(screen.getByText("Set up agents")).toBeVisible();
});
