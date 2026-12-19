import { formatForkVersionLabel, UPSTREAM_T3CODE_VERSION } from "@t3tools/shared/forkVersion";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";

import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  const displayVersion = formatForkVersionLabel(APP_VERSION);
  const messages = useMessages();
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });

  return (
    <span className="inline-flex flex-wrap items-baseline gap-2">
      <span>
        <T>Version</T>
      </span>
      <code className="text-2xs font-medium">
        <SharedTooltipTrigger
          render={
            <InlineButton
              tone="muted"
              aria-label={gt`Copy version ${{ version: displayVersion }}`}
              onClick={() => copyToClipboard(displayVersion, undefined)}
            >
              <span className="inline-flex flex-wrap items-baseline gap-1.5">
                <span>{APP_VERSION}</span>
                <span className="text-muted-foreground font-normal">
                  {`(upstream v${UPSTREAM_T3CODE_VERSION})`}
                </span>
              </span>
            </InlineButton>
          }
          label={
            <>
              <T>Copy version</T>
            </>
          }
        />
      </code>
    </span>
  );
}
