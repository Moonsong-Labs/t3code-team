import { useAtomValue } from "@effect/atom-react";
import {
  canCurrentMemberExecuteOnTeamHost,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { teamEnvironment, useTeamStatesByEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";

const SHARE_DISABLED_EVENT = "t3:team-github-share-disabled";
const SHARE_PREFERENCE_PREFIX = "t3:team-github-auto-share:";
const disabledShares = new Set<string>();
const settledAutoShareKeyByEnvAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
  new Map<EnvironmentId, string>(),
).pipe(Atom.keepAlive, Atom.withLabel("team:github-auto-share-settled"));

function markAutoShareSettled(environmentId: EnvironmentId, key: string) {
  const current = appAtomRegistry.get(settledAutoShareKeyByEnvAtom);
  if (current.get(environmentId) === key) return;
  const next = new Map(current);
  next.set(environmentId, key);
  appAtomRegistry.set(settledAutoShareKeyByEnvAtom, next);
}

function clearAutoShareSettled(environmentId: EnvironmentId, key: string) {
  const current = appAtomRegistry.get(settledAutoShareKeyByEnvAtom);
  if (current.get(environmentId) !== key) return;
  const next = new Map(current);
  next.delete(environmentId);
  appAtomRegistry.set(settledAutoShareKeyByEnvAtom, next);
}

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

export function useTeamGitHubAutoSharePending(
  teamEnvironmentId: EnvironmentId | null,
  teamState: TeamEnvironmentState,
): boolean {
  const { environments } = useEnvironments();
  const localEnvironmentId = usePrimaryEnvironmentId();
  const settledKeyByEnv = useAtomValue(settledAutoShareKeyByEnvAtom);
  if (
    !isElectron ||
    teamEnvironmentId === null ||
    localEnvironmentId === null ||
    teamEnvironmentId === localEnvironmentId ||
    !teamState.singleAccountMode ||
    !teamState.team ||
    teamState.myGitHubIdentity !== null ||
    !canCurrentMemberExecuteOnTeamHost(teamState) ||
    teamState.currentMember?.status !== "active" ||
    !isTeamGitHubShareEnabled(teamState.team.id)
  ) {
    return false;
  }
  const localEnvironment = environments.find(
    (environment) => environment.environmentId === localEnvironmentId,
  );
  const teamEnvironmentEntry = environments.find(
    (environment) => environment.environmentId === teamEnvironmentId,
  );
  if (teamEnvironmentEntry?.connection.phase !== "connected") {
    return false;
  }
  const localPhase = localEnvironment?.connection.phase;
  if (localPhase === undefined || localPhase === "connecting" || localPhase === "reconnecting") {
    return true;
  }
  if (localPhase !== "connected" || !localEnvironment) {
    return false;
  }
  const shareKey = `${teamEnvironmentId}:${teamEnvironmentEntry.connection.generation}:${localEnvironment.connection.generation}`;
  return settledKeyByEnv.get(teamEnvironmentId) !== shareKey;
}

function ConnectedShare({
  shareKey,
  localEnvironmentId,
  environmentId,
  teamId,
}: {
  readonly shareKey: string;
  readonly localEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
}) {
  const read = useAtomCommand(teamEnvironment.readLocalGitHubShare, { reportFailure: false });
  const save = useAtomCommand(teamEnvironment.saveLocalGitHubShare, { reportFailure: false });
  const share = useAtomCommand(teamEnvironment.connectMyGitHub, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Share local credentials with the live remote connection while this component is mounted.
  useEffect(() => {
    let connected = true;
    clearAutoShareSettled(environmentId, shareKey);
    const onDisable = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === teamId) {
        connected = false;
        markAutoShareSettled(environmentId, shareKey);
      }
    };
    window.addEventListener(SHARE_DISABLED_EVENT, onDisable);
    void read({ environmentId: localEnvironmentId, input: { teamId } })
      .then((result) => {
        if (
          connected &&
          isTeamGitHubShareEnabled(teamId) &&
          result._tag === "Success" &&
          result.value !== null
        ) {
          const savedCredential = result.value;
          const hasCachedIdentity =
            typeof savedCredential.githubLogin === "string" &&
            savedCredential.githubLogin.trim().length > 0;
          return share({
            environmentId,
            input: hasCachedIdentity
              ? { ...savedCredential, optimisticVerify: true }
              : savedCredential,
          }).then((shareResult) => {
            if (
              !hasCachedIdentity &&
              connected &&
              shareResult._tag === "Success" &&
              isTeamGitHubShareEnabled(teamId)
            ) {
              const verified = shareResult.value;
              void save({
                environmentId: localEnvironmentId,
                input: {
                  teamId,
                  credential: {
                    ...savedCredential,
                    githubLogin: verified.githubLogin,
                    cachedGitHubName: verified.githubName ?? null,
                    cachedGitHubEmail: verified.githubEmail ?? null,
                    ...(verified.patKind !== undefined ? { patKind: verified.patKind } : {}),
                    ...(verified.tokenScopes !== undefined
                      ? {
                          tokenScopes:
                            verified.tokenScopes === null ? null : [...verified.tokenScopes],
                        }
                      : {}),
                  },
                },
              });
            }
          });
        }
      })
      .finally(() => {
        if (connected) {
          markAutoShareSettled(environmentId, shareKey);
        }
      });
    return () => {
      window.removeEventListener(SHARE_DISABLED_EVENT, onDisable);
      connected = false;
    };
  }, [environmentId, localEnvironmentId, shareKey, teamId, read, save, share]);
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
    const shareKey = `${environment.environmentId}:${environment.connection.generation}:${localEnvironment.connection.generation}`;
    return (
      <ConnectedShare
        key={shareKey}
        shareKey={shareKey}
        localEnvironmentId={localEnvironmentId}
        environmentId={environment.environmentId}
        teamId={state.team.id}
      />
    );
  });
}
