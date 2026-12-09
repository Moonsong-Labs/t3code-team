import { useAtomValue } from "@effect/atom-react";
import { hasActiveTeamEnvironment } from "@t3tools/client-runtime/team";
import { useGT } from "gt-react";
import { BellIcon, UsersIcon } from "lucide-react";

import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  toggleShowColleaguesThreads,
  toggleShowUnreadThreadsOnly,
  useTeamSidebarFilterMode,
  useTeamStatesByEnvironment,
} from "~/state/team";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";

export function TeamColleaguesToggle({ unreadCount = 0 }: { readonly unreadCount?: number }) {
  const gt = useGT();
  const teamStates = useTeamStatesByEnvironment();
  const filterMode = useTeamSidebarFilterMode();
  const showColleagues = filterMode === "all";
  const showUnreadOnly = filterMode === "unread";
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  if (!hasActiveTeamEnvironment(teamStates)) return null;

  const shortcut = shortcutLabelForCommand(keybindings, "team.toggleColleagues");
  const allTeamLabel = showColleagues
    ? gt`Show my threads only (currently: All team)`
    : gt`Show all team threads`;
  const allTeamTooltip = shortcut ? `${allTeamLabel} (${shortcut})` : allTeamLabel;

  const unreadLabel = showUnreadOnly
    ? gt`Show my threads only (currently: Unread)`
    : unreadCount > 0
      ? gt`Show unread threads only (${{ count: unreadCount }})`
      : gt`Show unread threads only`;

  return (
    <>
      <SidebarHeaderIconButton
        data-testid="team-followed-filter-toggle"
        aria-pressed={showUnreadOnly}
        variant={showUnreadOnly ? "outline" : "default"}
        label={unreadLabel}
        tooltip={unreadLabel}
        onClick={() => {
          toggleShowUnreadThreadsOnly();
        }}
      >
        <BellIcon />
        {unreadCount > 0 ? (
          <span
            aria-hidden
            data-testid="team-followed-count-badge"
            className="pointer-events-none absolute -top-0.5 -right-0.5 inline-flex min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-4xs leading-3.5 font-semibold text-primary-foreground tabular-nums"
          >
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        ) : null}
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        data-testid="team-colleagues-toggle"
        aria-pressed={showColleagues}
        variant={showColleagues ? "outline" : "default"}
        label={allTeamLabel}
        tooltip={allTeamTooltip}
        onClick={() => {
          toggleShowColleaguesThreads();
        }}
      >
        <UsersIcon />
      </SidebarHeaderIconButton>
    </>
  );
}
