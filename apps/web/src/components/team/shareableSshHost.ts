import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";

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

const resolvedSshHostCache = new Map<string, Promise<DesktopSshEnvironmentTarget | null>>();

function getCachedResolvedSshHost(
  alias: string,
  resolveSshHost: (alias: string) => Promise<DesktopSshEnvironmentTarget>,
): Promise<DesktopSshEnvironmentTarget | null> {
  const existing = resolvedSshHostCache.get(alias);
  if (existing !== undefined) return existing;
  const pending = resolveSshHost(alias).catch(() => {
    resolvedSshHostCache.delete(alias);
    return null;
  });
  resolvedSshHostCache.set(alias, pending);
  return pending;
}

export function resetShareableSshHostOverrides(): void {
  resolvedSshHostCache.clear();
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

/**
 * Resolves the effective shareable `user@hostname[:port]` for a personal `~/.ssh/config` alias.
 * When `target.port` is `null` (inherited from SSH config), resolves the effective port via
 * Electron IPC (`resolveSshHost`) so non-default ports such as `Port 2222` are preserved.
 */
export function useResolvedShareableSshHost(
  sshTarget: DesktopSshEnvironmentTarget | null,
): string | null {
  const alias = sshTarget !== null && isPersonalSshAlias(sshTarget) ? sshTarget.alias.trim() : null;
  const targetHostname = sshTarget?.hostname ?? "";
  const targetUsername = sshTarget?.username ?? null;
  const targetPort = sshTarget?.port ?? null;
  const canResolveViaDesktop =
    typeof window !== "undefined" && typeof window.desktopBridge?.resolveSshHost === "function";
  const needsAsyncResolve = alias !== null && targetPort === null && canResolveViaDesktop;
  const [resolvedState, setResolvedState] = useState<{
    readonly key: string;
    readonly value: string | null;
  } | null>(null);
  const requestKey = alias !== null ? `${alias}\0${targetHostname}\0${targetUsername ?? ""}` : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves effective ~/.ssh/config port via Electron IPC for personal SSH aliases
  useEffect(() => {
    if (!needsAsyncResolve || alias === null || requestKey === null) return;
    const resolveSshHost = window.desktopBridge?.resolveSshHost;
    if (typeof resolveSshHost !== "function") return;
    let cancelled = false;
    void getCachedResolvedSshHost(alias, resolveSshHost).then((resolved) => {
      if (cancelled) return;
      if (resolved === null) {
        setResolvedState({ key: requestKey, value: null });
        return;
      }
      const resolvedHost = resolved.hostname.trim();
      const effective: DesktopSshEnvironmentTarget = {
        alias: resolved.alias,
        hostname: resolvedHost.length > 0 && resolvedHost !== alias ? resolvedHost : targetHostname,
        username: targetUsername ?? resolved.username,
        port: resolved.port,
      };
      setResolvedState({
        key: requestKey,
        value: formatResolvedShareableSshTarget(effective),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [alias, needsAsyncResolve, requestKey, targetHostname, targetUsername]);

  if (sshTarget === null || alias === null) return null;
  if (!needsAsyncResolve) return formatResolvedShareableSshTarget(sshTarget);
  return resolvedState?.key === requestKey ? resolvedState.value : null;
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

export function buildMemberSignInLinks(input: {
  readonly sshHost: string | null;
  readonly httpUrl: string | null;
  readonly baseUrl: string | null;
  readonly token: string;
}): { readonly desktopValue: string; readonly webValue: string | null } {
  const web = input.httpUrl
    ? new URL("/team/join", input.httpUrl)
    : input.sshHost
      ? new URL("/team/join", input.baseUrl ?? "http://localhost:3773")
      : null;
  const desktop = new URL("t3code-team://team/join");
  if (input.sshHost) {
    desktop.searchParams.set("ssh", input.sshHost);
  } else if (input.httpUrl) {
    desktop.searchParams.set("server", input.httpUrl);
  }
  if (web) web.hash = new URLSearchParams({ reconnect: input.token }).toString();
  desktop.searchParams.set("reconnect", input.token);
  return {
    desktopValue: desktop.toString(),
    webValue: web?.toString() ?? null,
  };
}
