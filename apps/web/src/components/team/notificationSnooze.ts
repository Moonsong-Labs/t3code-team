import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { resolveSnoozePresets } from "../Sidebar.snooze";
import { readTeamThreadSnoozeAccess, updateTeamThreadSnooze } from "./threadSnooze";

export function teamNotificationSnoozeAction(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  timestampFormat: ClientSettings["timestampFormat"],
  dismiss: () => void,
  thread?: Parameters<typeof canSnooze>[0],
  deps?: {
    readonly resolvePresets?: typeof resolveSnoozePresets;
    readonly updateSnooze?: typeof updateTeamThreadSnooze;
  },
) {
  const access = readTeamThreadSnoozeAccess(scopeThreadRef(environmentId, threadId), registry);
  if (
    !access?.canSnooze ||
    (!access.follows && thread && !canSnooze(thread, { now: new Date().toISOString() }))
  )
    return {};
  const resolvePresets = deps?.resolvePresets ?? resolveSnoozePresets;
  const updateSnooze = deps?.updateSnooze ?? updateTeamThreadSnooze;
  return {
    secondaryActionProps: {
      children: m(msg({ context: "verb, snooze the thread" })`Snooze`),
      onClick: () => {
        const now = new Date();
        const [preset] = resolvePresets(now, timestampFormat, access.teamEnvironmentId);
        dismiss();
        void updateSnooze(
          registry,
          access.teamEnvironmentId,
          threadId,
          preset?.snoozedUntil ?? new Date(now.getTime() + 3_600_000).toISOString(),
        );
      },
    },
  };
}
