import type { FirstRunDecision } from "../../onboarding/firstRun.logic";

export function deferTeamWebOnboarding(
  decision: { readonly decision: FirstRunDecision; readonly persistCompletion: boolean },
  primaryTeamPending: boolean,
) {
  return primaryTeamPending && decision.decision === "wizard"
    ? { decision: "pending" as const, persistCompletion: false }
    : decision;
}
