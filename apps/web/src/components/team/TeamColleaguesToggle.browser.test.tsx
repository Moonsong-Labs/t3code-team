import { RegistryContext } from "@effect/atom-react";
import {
  ALL_TEAM_ROLES,
  EnvironmentId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  ThreadId,
  type TeamPseudo,
  type TeamView,
} from "@t3tools/contracts";
import type { TeamEnvironmentState } from "@t3tools/client-runtime/team";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { SidebarProvider } from "~/components/ui/sidebar";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  resetAllThreadsAuthorFilter,
  setShowFollowedThreads,
  setTeamSidebarFilterMode,
  useExcludedAllThreadsAuthors,
  useShowFollowedThreads,
} from "~/state/team";
import { render } from "../../../test/render";
import { TeamColleaguesToggle } from "./TeamColleaguesToggle";
import { TeamSidebarFilterBar } from "./TeamSidebarFilterBar";

const envA = EnvironmentId.make("env-toggle-a");
const teamId = TeamId.make("team-toggle-a");
const memberId = TeamMemberId.make("member-toggle-a");
const defaultViewId = TeamViewId.make("view-toggle-a");
const defaultView: TeamView = {
  id: defaultViewId,
  teamId,
  name: "Default",
  description: null,
  isDefault: true,
  readRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  postRule: { roles: [...ALL_TEAM_ROLES], memberIds: [] },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const member = {
  id: memberId,
  teamId,
  pseudo: "alice" as TeamPseudo,
  role: "owner" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const activeTeamState: TeamEnvironmentState = {
  team: {
    creatorMemberId: null,
    teamType: "professional" as const,
    id: teamId,
    name: "Toggle Team",
    defaultViewId,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  currentMember: member,
  members: [member],
  views: [defaultView],
  invites: [],
  threadAttributions: [],
  followedThreadIds: new Set([ThreadId.make("thread-followed-1")]),
  pinnedByThreadId: new Map(),
  snoozedByThreadId: new Map(),
  visitedByThreadId: new Map(),
  latestTurnByThreadId: new Map(),
  turnAuthorByTurnId: new Map(),
  memberById: new Map([[memberId, member]]),
  viewById: new Map([[defaultViewId, defaultView]]),
  attributionByThreadId: new Map(),
  teamProjects: [],
  projectAssignmentByProjectId: new Map(),
  projectAssignmentByRepoKey: new Map(),
  environments: [],
  environmentById: new Map(),
  threadNotesByThreadId: new Map(),
  providers: [],
  skills: [],
  preprompts: [],
  assetsRevision: 0,
  myGitHubIdentity: null,
  automationGitHubIdentity: null,
  githubAppConfig: null,
  scheduledTaskMetas: [],
  scheduledTaskMetaByTaskId: new Map(),
  queuedMessageNotifications: [],
};

vi.mock(import("../../state/team"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useTeamStatesByEnvironment: () => new Map([[envA, activeTeamState]]),
  };
});

describe("TeamColleaguesToggle", () => {
  it("renders Bell, Me, and Team as direct tabs and hides badge when unreadCount is 0", async () => {
    setTeamSidebarFilterMode("mine");
    using _reset = {
      [Symbol.dispose]() {
        setTeamSidebarFilterMode("mine");
      },
    };
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <TeamColleaguesToggle unreadCount={0} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const tablist = screen.getByTestId("team-sidebar-filter-tabs");
    const unreadTab = screen.getByTestId("team-followed-filter-toggle");
    const meTab = screen.getByTestId("team-me-filter-tab");
    const teamTab = screen.getByTestId("team-colleagues-toggle");

    await expect.element(tablist).toHaveAttribute("role", "tablist");
    await expect.element(screen.getByTestId("team-followed-count-badge")).not.toBeInTheDocument();

    // Default: "mine" selected
    await expect.element(unreadTab).toHaveAttribute("role", "tab");
    await expect.element(unreadTab).toHaveAttribute("aria-selected", "false");
    await expect.element(unreadTab).toHaveAttribute("aria-label", "Unread threads");
    await expect.element(meTab).toHaveAttribute("role", "tab");
    await expect.element(meTab).toHaveAttribute("aria-selected", "true");
    await expect.element(meTab).toHaveAttribute("aria-label", "My threads & followed");
    await expect.element(teamTab).toHaveAttribute("role", "tab");
    await expect.element(teamTab).toHaveAttribute("aria-selected", "false");
    await expect.element(teamTab).toHaveAttribute("aria-label", "All team threads");

    // Clicking Bell selects "unread"; clicking Bell again keeps it selected (tab, not toggle)
    await unreadTab.click();
    await expect.element(unreadTab).toHaveAttribute("aria-selected", "true");
    await expect.element(meTab).toHaveAttribute("aria-selected", "false");
    await expect.element(teamTab).toHaveAttribute("aria-selected", "false");

    await unreadTab.click();
    await expect.element(unreadTab).toHaveAttribute("aria-selected", "true");

    // Clicking Team selects "all"; clicking Team again keeps it selected (tab, not toggle)
    await teamTab.click();
    await expect.element(unreadTab).toHaveAttribute("aria-selected", "false");
    await expect.element(meTab).toHaveAttribute("aria-selected", "false");
    await expect.element(teamTab).toHaveAttribute("aria-selected", "true");

    await teamTab.click();
    await expect.element(teamTab).toHaveAttribute("aria-selected", "true");

    // Clicking Me selects "mine"
    await meTab.click();
    await expect.element(unreadTab).toHaveAttribute("aria-selected", "false");
    await expect.element(meTab).toHaveAttribute("aria-selected", "true");
    await expect.element(teamTab).toHaveAttribute("aria-selected", "false");
  });

  it("shows the unread count badge when unreadCount > 0 and caps at 9+", async () => {
    setTeamSidebarFilterMode("mine");
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <TeamColleaguesToggle unreadCount={3} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    const unreadTab = screen.getByTestId("team-followed-filter-toggle");
    const badge = screen.getByTestId("team-followed-count-badge");
    await expect.element(badge).toHaveTextContent("3");
    await expect.element(unreadTab).toHaveAttribute("aria-label", "Unread threads (3)");

    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <TeamColleaguesToggle unreadCount={12} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );
    await expect.element(badge).toHaveTextContent("9+");
  });

  it("renders author filter dropdown in all view and followed toggle in unread and mine views", async () => {
    setTeamSidebarFilterMode("all");
    setShowFollowedThreads(true);
    resetAllThreadsAuthorFilter();
    using _reset = {
      [Symbol.dispose]() {
        setTeamSidebarFilterMode("mine");
        setShowFollowedThreads(true);
        resetAllThreadsAuthorFilter();
      },
    };
    function FilterStateProbe() {
      const excluded = useExcludedAllThreadsAuthors();
      const showFollowed = useShowFollowedThreads();
      return (
        <span
          data-testid="filter-probe"
          data-excluded={[...excluded].join(",")}
          data-followed={String(showFollowed)}
        />
      );
    }
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <TeamColleaguesToggle unreadCount={1} />
          <TeamSidebarFilterBar activeTeamId={teamId} />
          <FilterStateProbe />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    // All threads view: author filter trigger opens dropdown with members + Scheduled threads.
    const trigger = screen.getByTestId("team-all-threads-author-filter-trigger");
    await expect.element(trigger).toBeVisible();
    await trigger.click();
    const aliceItem = screen.getByTestId(`team-author-filter-member-${memberId}`);
    const scheduledItem = screen.getByTestId("team-author-filter-scheduled");
    await expect.element(aliceItem).toBeVisible();
    await expect.element(scheduledItem).toBeVisible();
    await scheduledItem.click();
    await expect
      .element(screen.getByTestId("filter-probe"))
      .toHaveAttribute("data-excluded", "__scheduled__");
    await aliceItem.click();
    await expect
      .element(screen.getByTestId("filter-probe"))
      .toHaveAttribute("data-excluded", `__scheduled__,${memberId}`);
    await screen.getByTestId("team-author-filter-reset").click();
    await expect.element(screen.getByTestId("filter-probe")).toHaveAttribute("data-excluded", "");

    // Bell (unread) view: followed colleagues toggle appears and flips state.
    await screen.getByTestId("team-followed-filter-toggle").click();
    const followedToggle = screen.getByTestId("team-followed-threads-filter-toggle");
    await expect.element(followedToggle).toHaveAttribute("aria-pressed", "true");
    await followedToggle.click();
    await expect.element(followedToggle).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(screen.getByTestId("filter-probe"))
      .toHaveAttribute("data-followed", "false");

    // My threads (mine) view: followed colleagues toggle stays visible and reflects state.
    await screen.getByTestId("team-me-filter-tab").click();
    await expect
      .element(screen.getByTestId("team-followed-threads-filter-toggle"))
      .toHaveAttribute("aria-pressed", "false");
  });
});
