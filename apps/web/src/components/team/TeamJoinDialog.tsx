import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useClientSettings } from "~/hooks/useSettings";
import { T, useGT } from "gt-react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { TeamJoinForm } from "./TeamJoinForm";
import { useWorkspaceTeams } from "./TeamWorkspaceBar";
import { closeTeamJoinDialog, teamJoinDialogRequestAtom } from "./teamJoinDialogState";

export function TeamJoinDialogHost() {
  const navigate = useNavigate();
  const request = useAtomValue(teamJoinDialogRequestAtom);
  const gt = useGT();
  const usage = useClientSettings();
  const teams = useWorkspaceTeams();
  if (
    request === null ||
    usage.usageModeConfiguredAt === null ||
    (!usage.personalWorkspaceEnabled && teams.length === 0)
  )
    return null;

  const isReconnect = request.token.trim().startsWith("t3team_reconnect_");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeTeamJoinDialog();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{isReconnect ? <T>Sign in to team</T> : <T>Join team</T>}</DialogTitle>
          <DialogDescription>
            {isReconnect ? (
              <T>Confirm sign-in to reconnect to this shared team server.</T>
            ) : (
              <T>Confirm your pseudo to connect to this shared team server.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <TeamJoinForm
            key={`${request.serverUrl}:${request.sshHost ?? ""}:${request.token}`}
            initialServerUrl={request.serverUrl}
            initialSshHost={request.sshHost ?? null}
            initialToken={request.token}
            initialPseudo={request.prefilledPseudo}
            onCancel={closeTeamJoinDialog}
            onJoined={(result) => {
              closeTeamJoinDialog();
              if (window.location.pathname === "/team/join")
                void navigate({ to: "/", replace: true });
              toastManager.add({
                type: "success",
                title:
                  result.isReconnect || isReconnect
                    ? gt`Signed in to ${{ teamName: result.team.name }}`
                    : gt`Joined ${{ teamName: result.team.name }}`,
                description: gt`Connected as ${{ pseudo: result.member.pseudo }}.`,
              });
            }}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
