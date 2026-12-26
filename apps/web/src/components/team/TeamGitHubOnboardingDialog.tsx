import { canCurrentMemberExecuteOnTeamHost } from "@t3tools/client-runtime/team";
import { resolveTeamCodexSeatMode } from "@t3tools/contracts/team";
import { useDirectTeamWeb } from "./useDirectTeamWeb";
import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { useWorkspaceTeams } from "./TeamWorkspaceBar";
import { teamJoinDialogRequestAtom } from "./teamJoinDialogState";
import { useGT } from "gt-react";
import { useTeamEnvironmentState } from "~/state/team";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { TeamGitHubSettingsSection } from "./TeamGitHubSettingsSection";
import { TeamMemberCodexCard } from "./TeamMemberCodexCard";
import { closeTeamGitHubOnboarding, teamGitHubOnboardingAtom } from "./teamGitHubOnboardingState";

export function TeamGitHubOnboardingDialog() {
  const directTeamWeb = useDirectTeamWeb();
  const environmentId = useAtomValue(teamGitHubOnboardingAtom);
  const state = useTeamEnvironmentState(environmentId);
  const serverBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const gt = useGT();
  const usage = useClientSettings();
  const workspaces = useWorkspaceTeams();
  const pendingJoin = useAtomValue(teamJoinDialogRequestAtom);
  const needsGitHub =
    state.myGitHubIdentity === null || state.myGitHubIdentity.needsReconnect === true;
  const codexOnboardingOptional =
    state.singleAccountMode === true &&
    state.team !== null &&
    resolveTeamCodexSeatMode(state.team) === "per_member" &&
    state.myCodexAuth?.connected !== true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending join request once GitHub and optional Codex onboarding are both complete
  useEffect(() => {
    if (!needsGitHub && !codexOnboardingOptional) closeTeamGitHubOnboarding();
  }, [needsGitHub, codexOnboardingOptional]);
  if (
    (!directTeamWeb && usage.usageModeConfiguredAt === null) ||
    (!usage.personalWorkspaceEnabled && workspaces.length === 0) ||
    pendingJoin !== null ||
    environmentId === null ||
    state.currentMember === null ||
    !canCurrentMemberExecuteOnTeamHost(state) ||
    (!needsGitHub && !codexOnboardingOptional)
  )
    return null;
  const dialogTitle =
    needsGitHub && codexOnboardingOptional
      ? gt`Finish team setup`
      : needsGitHub
        ? gt`Connect your GitHub account`
        : gt`Connect Codex (optional)`;
  const dialogDescription =
    needsGitHub && codexOnboardingOptional
      ? gt`Connect GitHub to push code and work with pull requests, issues, and CI. You can also optionally connect your ChatGPT Enterprise account for Codex.`
      : needsGitHub
        ? gt`Connect GitHub for this team to push code and work with pull requests, issues, and CI. You can also do this later in Settings.`
        : gt`Your team allows per-member ChatGPT Enterprise accounts for Codex. Connect yours now or skip to use the team's other configured providers.`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeTeamGitHubOnboarding();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="team-github-onboarding">
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>{dialogDescription}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {needsGitHub ? (
              <TeamGitHubSettingsSection
                memberOnly
                singleAccountMode={state.singleAccountMode ?? false}
                {...(state.team ? { teamId: state.team.id } : {})}
                environmentId={environmentId}
                serverBaseUrl={serverBaseUrl ?? ""}
                currentMember={state.currentMember}
                memberById={state.memberById}
                myGitHubIdentity={state.myGitHubIdentity}
                automationGitHubIdentity={state.automationGitHubIdentity}
                githubAppConfig={state.githubAppConfig}
              />
            ) : null}
            {codexOnboardingOptional ? (
              <div className="space-y-2" data-testid="team-onboarding-codex">
                <TeamMemberCodexCard
                  key={environmentId}
                  environmentId={environmentId}
                  {...(state.team ? { teamId: state.team.id } : {})}
                  singleAccountMode={state.singleAccountMode ?? false}
                  myCodexAuth={state.myCodexAuth ?? null}
                />
              </div>
            ) : null}
          </div>
          <div className="flex justify-end pt-4">
            <Button
              variant="outline"
              data-testid="team-github-skip"
              onClick={closeTeamGitHubOnboarding}
            >
              {gt`Skip for now`}
            </Button>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
