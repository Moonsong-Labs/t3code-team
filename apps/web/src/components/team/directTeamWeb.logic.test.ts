import { describe, expect, it } from "vite-plus/test";
import { transitionFirstRunGateState } from "../../onboarding/firstRun.logic";
import { deferTeamWebOnboarding } from "./directTeamWeb.logic";

describe("direct Team web onboarding", () => {
  it("defers local onboarding until the team snapshot, with connection recovery on timeout", () => {
    const wizard = { decision: "wizard", persistCompletion: false } as const;
    const deferred = deferTeamWebOnboarding(wizard, true);
    expect(deferred.decision).toBe("pending");
    const recovery = transitionFirstRunGateState(
      { decision: deferred.decision, stalled: false },
      { type: "timeout" },
    );
    expect(recovery).toEqual({ decision: "pending", stalled: true });
    expect(
      transitionFirstRunGateState(recovery, { type: "evidence", decision: "pending" }),
    ).toEqual(recovery);
    expect(deferTeamWebOnboarding(wizard, false)).toEqual(wizard);
  });
  it("allows an already completed or disabled onboarding gate while team hydration is pending", () => {
    const app = { decision: "app", persistCompletion: false } as const;
    expect(deferTeamWebOnboarding(app, true)).toEqual(app);
  });
});
