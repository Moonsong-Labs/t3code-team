import { isElectron } from "~/env";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useTeamStatesByEnvironment } from "~/state/team";

export function useDirectTeamWeb() {
  const primaryId = usePrimaryEnvironmentId();
  const states = useTeamStatesByEnvironment();
  const state = primaryId === null ? undefined : states.get(primaryId);
  const personalCreator =
    state?.team?.teamType === "personal" && state.currentMember?.id === state.team.creatorMemberId;
  return !isElectron && state?.team != null && !personalCreator;
}

export function usePrimaryTeamWebPending() {
  const primaryId = usePrimaryEnvironmentId();
  const states = useTeamStatesByEnvironment();
  return !isElectron && primaryId !== null && !states.has(primaryId);
}
