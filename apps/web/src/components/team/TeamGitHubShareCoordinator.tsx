import { canCurrentMemberExecuteOnTeamHost } from "@t3tools/client-runtime/team";
import { useEffect } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { isElectron } from "~/env";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { teamEnvironment, useTeamStatesByEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";

const SHARE_DISABLED_EVENT = "t3:team-github-share-disabled";
const SHARE_PREFERENCE_PREFIX = "t3:team-github-auto-share:";
const disabledShares = new Set<string>();
export function isTeamGitHubShareEnabled(teamId: string): boolean {
  if (disabledShares.has(teamId)) return false;
  try {
    return window.localStorage.getItem(`${SHARE_PREFERENCE_PREFIX}${teamId}`) !== "false";
  } catch {
    return true;
  }
}
export function setTeamGitHubShareEnabled(teamId: string, enabled: boolean) {
  if (enabled) disabledShares.delete(teamId);
  else disabledShares.add(teamId);
  try {
    window.localStorage.setItem(`${SHARE_PREFERENCE_PREFIX}${teamId}`, String(enabled));
  } catch {
    // Keep the in-memory preference when browser storage is unavailable.
  }
  if (!enabled) window.dispatchEvent(new CustomEvent(SHARE_DISABLED_EVENT, { detail: teamId }));
}
export function cancelPendingTeamGitHubShare(teamId: string) {
  setTeamGitHubShareEnabled(teamId, false);
}

function ConnectedShare({
  localEnvironmentId,
  environmentId,
  teamId,
}: {
  readonly localEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
}) {
  const read = useAtomCommand(teamEnvironment.readLocalGitHubShare, { reportFailure: false });
  const share = useAtomCommand(teamEnvironment.connectMyGitHub, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Share local credentials with the live remote connection while this component is mounted.
  useEffect(() => {
    let connected = true;
    const onDisable = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === teamId) connected = false;
    };
    window.addEventListener(SHARE_DISABLED_EVENT, onDisable);
    void read({ environmentId: localEnvironmentId, input: { teamId } }).then((result) => {
      if (
        connected &&
        isTeamGitHubShareEnabled(teamId) &&
        result._tag === "Success" &&
        result.value !== null
      ) {
        return share({ environmentId, input: result.value });
      }
    });
    return () => {
      window.removeEventListener(SHARE_DISABLED_EVENT, onDisable);
      connected = false;
    };
  }, [environmentId, localEnvironmentId, teamId, read, share]);
  return null;
}

export function TeamGitHubShareCoordinator() {
  const { environments } = useEnvironments();
  const localEnvironmentId = usePrimaryEnvironmentId();
  const states = useTeamStatesByEnvironment();
  const localEnvironment = environments.find(
    (environment) => environment.environmentId === localEnvironmentId,
  );
  if (
    !isElectron ||
    localEnvironmentId === null ||
    localEnvironment?.connection.phase !== "connected"
  )
    return null;
  return environments.map((environment) => {
    const state = states.get(environment.environmentId);
    if (
      environment.environmentId === localEnvironmentId ||
      environment.connection.phase !== "connected" ||
      !state?.singleAccountMode ||
      !isTeamGitHubShareEnabled(state.team?.id ?? "") ||
      !state.team ||
      !canCurrentMemberExecuteOnTeamHost(state) ||
      state.currentMember?.status !== "active"
    )
      return null;
    return (
      <ConnectedShare
        key={`${environment.environmentId}:${environment.connection.generation}:${localEnvironment.connection.generation}`}
        localEnvironmentId={localEnvironmentId}
        environmentId={environment.environmentId}
        teamId={state.team.id}
      />
    );
  });
}
