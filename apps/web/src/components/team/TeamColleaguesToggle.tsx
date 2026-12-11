import { useAtomValue } from "@effect/atom-react";
import { hasActiveTeamEnvironment } from "@t3tools/client-runtime/team";
import { useGT } from "gt-react";
import { BellIcon, UserIcon, UsersIcon } from "lucide-react";

import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  setTeamSidebarFilterMode,
  type TeamSidebarFilterMode,
  useTeamSidebarFilterMode,
  useTeamStatesByEnvironment,
} from "~/state/team";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";

const FILTER_TAB_ORDER: readonly TeamSidebarFilterMode[] = ["unread", "mine", "all"];

export function TeamColleaguesToggle({ unreadCount = 0 }: { readonly unreadCount?: number }) {
  const gt = useGT();
  const teamStates = useTeamStatesByEnvironment();
  const filterMode = useTeamSidebarFilterMode();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  if (!hasActiveTeamEnvironment(teamStates)) return null;

  const shortcut = shortcutLabelForCommand(keybindings, "team.toggleColleagues");
  const unreadLabel =
    unreadCount > 0 ? gt`Unread threads (${{ count: unreadCount }})` : gt`Unread threads`;
  const mineLabel = gt`My threads & followed`;
  const allTeamLabel = gt`All team threads`;
  const allTeamTooltip = shortcut ? `${allTeamLabel} (${shortcut})` : allTeamLabel;

  const tabs = [
    {
      mode: "unread" as const,
      testId: "team-followed-filter-toggle",
      label: unreadLabel,
      tooltip: unreadLabel,
      icon: (
        <>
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
        </>
      ),
    },
    {
      mode: "mine" as const,
      testId: "team-me-filter-tab",
      label: mineLabel,
      tooltip: mineLabel,
      icon: <UserIcon />,
    },
    {
      mode: "all" as const,
      testId: "team-colleagues-toggle",
      label: allTeamLabel,
      tooltip: allTeamTooltip,
      icon: <UsersIcon />,
    },
  ] as const;

  return (
    <div
      role="tablist"
      aria-label={gt`Thread filter`}
      data-testid="team-sidebar-filter-tabs"
      className="mr-0.5 inline-flex shrink-0 items-center rounded-md bg-muted/50 p-0.5"
    >
      {tabs.map((tab, index) => {
        const isActive = filterMode === tab.mode;
        return (
          <SidebarHeaderIconButton
            key={tab.mode}
            role="tab"
            data-testid={tab.testId}
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            variant={isActive ? "outline" : "default"}
            className="size-6"
            label={tab.label}
            tooltip={tab.tooltip}
            onClick={() => {
              setTeamSidebarFilterMode(tab.mode);
            }}
            onKeyDown={(event) => {
              const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
              if (!offset && event.key !== "Home" && event.key !== "End") return;
              event.preventDefault();
              const nextIndex =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? FILTER_TAB_ORDER.length - 1
                    : (index + offset + FILTER_TAB_ORDER.length) % FILTER_TAB_ORDER.length;
              setTeamSidebarFilterMode(FILTER_TAB_ORDER[nextIndex]!);
              const buttons = event.currentTarget
                .closest('[role="tablist"]')
                ?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              buttons?.item(nextIndex)?.focus();
            }}
          >
            {tab.icon}
          </SidebarHeaderIconButton>
        );
      })}
    </div>
  );
}
