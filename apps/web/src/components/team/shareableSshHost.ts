import { useAtomValue } from "@effect/atom-react";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { formatTeamJoinSshTarget } from "../settings/EnvironmentRow";

const STORAGE_KEY = "t3.team.shareable-ssh-hosts";

function readStoredOverrides(): Readonly<Record<string, string>> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.trim().length > 0) {
        result[key] = value.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeStoredOverrides(overrides: Readonly<Record<string, string>>): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    }
  } catch {
    // Storage may be unavailable; in-memory atom state still works for the session.
  }
}

const shareableSshHostOverridesAtom = Atom.make<Readonly<Record<string, string>>>(
  readStoredOverrides(),
).pipe(Atom.keepAlive, Atom.withLabel("team:shareable-ssh-host-overrides"));

export function useShareableSshHostOverride(environmentId: EnvironmentId | null): string | null {
  const overrides = useAtomValue(shareableSshHostOverridesAtom);
  if (environmentId === null) return null;
  return overrides[environmentId] ?? null;
}

export function setShareableSshHostOverride(
  environmentId: EnvironmentId,
  host: string | null,
): void {
  const trimmed = host?.trim() ?? "";
  const current = appAtomRegistry.get(shareableSshHostOverridesAtom);
  const next: Record<string, string> = { ...current };
  if (trimmed.length === 0) {
    delete next[environmentId];
  } else {
    next[environmentId] = trimmed;
  }
  appAtomRegistry.set(shareableSshHostOverridesAtom, next);
  writeStoredOverrides(next);
}

export function resetShareableSshHostOverrides(): void {
  appAtomRegistry.set(shareableSshHostOverridesAtom, {});
  writeStoredOverrides({});
}

/** Formats the resolved user@hostname[:port] (omitting default port 22) for sharing across machines. */
export function formatResolvedShareableSshTarget(target: DesktopSshEnvironmentTarget): string {
  const hostname = target.hostname.trim();
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  const authority = target.username ? `${target.username}@${host}` : host;
  return target.port !== null && target.port !== 22 ? `${authority}:${target.port}` : authority;
}

export function isPersonalSshAlias(target: DesktopSshEnvironmentTarget): boolean {
  const alias = target.alias.trim();
  const hostname = target.hostname.trim();
  return alias.length > 0 && hostname.length > 0 && alias !== hostname;
}

export function resolveEffectiveShareableSshHost(input: {
  readonly publicServerUrl?: string | null | undefined;
  readonly override: string | null;
  readonly sshTarget: DesktopSshEnvironmentTarget | null;
}): string | null {
  if (input.publicServerUrl) return null;
  const trimmedOverride = input.override?.trim() ?? "";
  if (trimmedOverride.length > 0) return trimmedOverride;
  return input.sshTarget !== null ? formatTeamJoinSshTarget(input.sshTarget) : null;
}
