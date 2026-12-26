import { TEAM_SCHEDULED_THREADS_AUTHOR_KEY } from "@t3tools/client-runtime/team";
import type { TeamId, TeamMemberId } from "@t3tools/contracts/team";
import { T, useGT } from "gt-react";
import { CalendarClockIcon, EyeIcon, EyeOffIcon, ListFilterIcon } from "lucide-react";

import {
  resetAllThreadsAuthorFilter,
  toggleAllThreadsAuthorExcluded,
  toggleShowFollowedThreads,
  useExcludedAllThreadsAuthors,
  useShowFollowedThreads,
  useTeamSidebarFilterMode,
  useTeamStatesByEnvironment,
} from "~/state/team";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function TeamSidebarFilterBar({ activeTeamId }: { readonly activeTeamId: TeamId }) {
  const gt = useGT();
  const teamStates = useTeamStatesByEnvironment();
  const filterMode = useTeamSidebarFilterMode();
  const showFollowedThreads = useShowFollowedThreads();
  const excludedAuthors = useExcludedAllThreadsAuthors();

  const activeTeamState = [...teamStates.values()].find((state) => state.team?.id === activeTeamId);
  if (!activeTeamState || activeTeamState.team === null) return null;

  if (filterMode === "all") {
    const threadCreatorIds = new Set<TeamMemberId>();
    for (const attribution of activeTeamState.threadAttributions) {
      if (attribution.creatorMemberId !== null) {
        threadCreatorIds.add(attribution.creatorMemberId);
      }
    }
    const members = activeTeamState.members
      .filter((member) => member.status !== "removed" || threadCreatorIds.has(member.id))
      .toSorted((left, right) =>
        left.pseudo.localeCompare(right.pseudo, undefined, { sensitivity: "base" }),
      );
    const selectableKeys = [
      ...members.map((member) => member.id as string),
      TEAM_SCHEDULED_THREADS_AUTHOR_KEY,
    ];
    const excludedCount = selectableKeys.filter((key) => excludedAuthors.has(key)).length;
    const isFiltered = excludedCount > 0;
    const filterTooltip = isFiltered
      ? gt`Filter by author (${{ selected: selectableKeys.length - excludedCount }}/${{ total: selectableKeys.length }})`
      : gt`Filter by author`;

    return (
      <div
        data-testid="team-sidebar-filter-bar"
        className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5 text-xs text-sidebar-muted-foreground"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">
            <T>All threads</T>
          </span>
          {isFiltered ? (
            <Button
              type="button"
              size="micro"
              variant="ghost-muted"
              data-testid="team-author-filter-clear"
              onClick={() => resetAllThreadsAuthorFilter()}
            >
              <T>Reset</T>
            </Button>
          ) : null}
        </div>
        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant={isFiltered ? "secondary" : "ghost-muted"}
                    aria-label={gt`Filter by author`}
                    data-testid="team-all-threads-author-filter-trigger"
                  />
                }
              />
            }
            label={filterTooltip}
          >
            <ListFilterIcon />
            {isFiltered ? (
              <span
                aria-hidden
                data-testid="team-author-filter-active-dot"
                className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
              />
            ) : null}
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            {members.map((member) => (
              <MenuCheckboxItem
                key={member.id}
                closeOnClick={false}
                checked={!excludedAuthors.has(member.id)}
                data-testid={`team-author-filter-member-${member.id}`}
                onCheckedChange={() => toggleAllThreadsAuthorExcluded(member.id)}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{member.pseudo}</span>
                  {activeTeamState.currentMember?.id === member.id ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <T>(you)</T>
                    </span>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ))}
            {members.length > 0 ? <MenuSeparator /> : null}
            <MenuCheckboxItem
              closeOnClick={false}
              checked={!excludedAuthors.has(TEAM_SCHEDULED_THREADS_AUTHOR_KEY)}
              data-testid="team-author-filter-scheduled"
              onCheckedChange={() =>
                toggleAllThreadsAuthorExcluded(TEAM_SCHEDULED_THREADS_AUTHOR_KEY)
              }
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <CalendarClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  <T>Scheduled threads</T>
                </span>
              </span>
            </MenuCheckboxItem>
            {isFiltered ? (
              <>
                <MenuSeparator />
                <MenuItem
                  data-testid="team-author-filter-reset"
                  onClick={() => resetAllThreadsAuthorFilter()}
                >
                  <MenuItemLabel>
                    <T>Show all</T>
                  </MenuItemLabel>
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    );
  }

  return (
    <div
      data-testid="team-sidebar-filter-bar"
      className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5 text-xs text-sidebar-muted-foreground"
    >
      <span className="truncate font-medium">
        {filterMode === "unread" ? <T>Unread</T> : <T>My threads</T>}
      </span>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="micro"
            variant={showFollowedThreads ? "secondary" : "ghost-muted"}
            aria-pressed={showFollowedThreads}
            data-testid="team-followed-threads-filter-toggle"
            onClick={() => toggleShowFollowedThreads()}
          />
        }
        label={
          showFollowedThreads
            ? gt`Showing followed colleagues' threads`
            : gt`Hiding followed colleagues' threads`
        }
      >
        {showFollowedThreads ? <EyeIcon /> : <EyeOffIcon />}
        <T>Followed</T>
      </SharedTooltipTrigger>
    </div>
  );
}
