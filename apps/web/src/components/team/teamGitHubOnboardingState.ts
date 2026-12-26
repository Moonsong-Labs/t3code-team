import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function storedOnboarding() {
  try {
    return sessionStorage.getItem("team.github.onboarding");
  } catch {
    return null;
  }
}
function storeOnboarding(value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem("team.github.onboarding");
    else sessionStorage.setItem("team.github.onboarding", value);
  } catch {
    /* Storage may be disabled; the in-memory dialog still works. */
  }
}
const stored = storedOnboarding();
export const teamGitHubOnboardingAtom = Atom.make<EnvironmentId | null>(
  stored ? EnvironmentId.make(stored) : null,
).pipe(Atom.keepAlive);
export function openTeamGitHubOnboarding(environmentId: EnvironmentId) {
  storeOnboarding(environmentId);
  appAtomRegistry.set(teamGitHubOnboardingAtom, environmentId);
}
export function closeTeamGitHubOnboarding() {
  storeOnboarding(null);
  appAtomRegistry.set(teamGitHubOnboardingAtom, null);
}
