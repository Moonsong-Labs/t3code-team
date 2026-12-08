import type { CliReleaseChannel } from "./cliRelease.ts";

/** Upstream `pingdotgg/t3code` stable release synced into this fork. Update on every upstream sync. */
export const UPSTREAM_T3CODE_VERSION = "0.1.15";
export const UPSTREAM_T3CODE_COMMIT = "4a68c84103";

const RELEASE_CHANNEL_LABELS: Readonly<Record<Exclude<CliReleaseChannel, "stable">, string>> = {
  nightly: "Nightly",
  preview: "Preview (maintainer test build, do not install)",
};

export function formatForkVersionLabel(
  version: string,
  upstreamVersion = UPSTREAM_T3CODE_VERSION,
): string {
  return `${version} (upstream v${upstreamVersion})`;
}

/**
 * Keeps non-interactive `--version` output as plain SemVer so internal callers (`bootService`,
 * SSH runner) that parse `t3 vX.Y.Z` keep working, while showing the upstream base in terminals.
 */
export function formatForkCliVersion(
  version: string,
  options?: {
    readonly interactive?: boolean | undefined;
    readonly upstreamVersion?: string | undefined;
  },
): string {
  if (options?.interactive !== true) return version;
  return formatForkVersionLabel(version, options.upstreamVersion);
}

export function formatForkReleaseName(options: {
  readonly channel: CliReleaseChannel;
  readonly version: string;
  readonly shortSha?: string | undefined;
  readonly upstreamVersion?: string | undefined;
}): string {
  const upstreamVersion = options.upstreamVersion ?? UPSTREAM_T3CODE_VERSION;
  if (options.channel === "stable") {
    return `T3 Code Team v${options.version} (upstream v${upstreamVersion})`;
  }
  const suffix = options.shortSha
    ? `upstream v${upstreamVersion}, ${options.shortSha}`
    : `upstream v${upstreamVersion}`;
  return `T3 Code Team ${RELEASE_CHANNEL_LABELS[options.channel]} ${options.version} (${suffix})`;
}

export function formatForkReleaseUpstreamLine(
  upstreamVersion = UPSTREAM_T3CODE_VERSION,
  upstreamCommit = UPSTREAM_T3CODE_COMMIT,
  databaseMigration?: number | undefined,
): string {
  // Markdown heading so desktop's extractReleaseNoteSummary skips it and keeps generated highlights.
  const migrationMarker =
    databaseMigration === undefined
      ? ""
      : ` <!-- t3code:databaseMigration=${databaseMigration} -->`;
  return `#### Based on upstream T3 Code v${upstreamVersion} (\`${upstreamCommit}\`).${migrationMarker}`;
}

const RELEASE_DATABASE_MIGRATION_MARKER = /<!--\s*t3code:databaseMigration=(\d+)\s*-->/;

export function parseForkReleaseDatabaseMigration(
  body: string | null | undefined,
): number | undefined {
  if (!body) return undefined;
  const raw = RELEASE_DATABASE_MIGRATION_MARKER.exec(body)?.[1];
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}
