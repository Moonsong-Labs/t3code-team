import {
  defaultInstanceIdForDriver,
  isTeamAntigravitySeatInstanceId,
  isTeamMemberCodexInstanceId,
  parseTeamProviderInstanceId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { graphemeCutIndex } from "@t3tools/shared/String";

function humanizeSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function driverLabel(driver: ProviderDriverKind) {
  return PROVIDER_DISPLAY_NAMES[driver] ?? humanizeSlug(driver);
}

export function resolveProviderInstanceDisplayName(
  snapshot: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const trimmedSnapshotName = snapshot.displayName?.trim();
  const kindLabel = driverLabel(snapshot.driver);
  if (trimmedSnapshotName && trimmedSnapshotName !== kindLabel) return trimmedSnapshotName;
  const sourceId =
    parseTeamProviderInstanceId(snapshot.instanceId)?.sourceInstanceId ?? snapshot.instanceId;
  if (sourceId !== defaultInstanceIdForDriver(snapshot.driver)) {
    const humanized = humanizeSlug(sourceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmedSnapshotName || kindLabel;
}

/** Whole user-perceived characters: a flag, a joined or skin-toned emoji, or a letter with its marks. */
export function providerInstanceGlyphs(text: string): string[] {
  const characters = Array.from(text);
  const ends = [...characters.keys(), characters.length].filter(
    (end) => end > 0 && (end === characters.length || graphemeCutIndex(characters, end) === end),
  );
  // Marks left behind by stripped punctuation, as in "#️⃣ Work", have no letter to show.
  return ends
    .map((end, index) => characters.slice(ends[index - 1] ?? 0, end).join(""))
    .filter((glyph) => !/^[\p{M}\u200d]+$/u.test(glyph));
}

export function providerInstanceInitials(label: string): string {
  // Punctuation separates words so "Codex (hub)" reads CH, not C(. An apostrophe
  // inside a word stays ("Theo's Codex" is TC); a quoting one does not
  // ("Codex 'hub'" is CH). A single camel-case word splits at its humps, so
  // "ClaudeProx" is CP, but "ClaudeProx Work" keeps its own words and is CW.
  const toWords = (text: string) =>
    text
      .split(/\s+/u)
      .map((word) => word.replace(/^['’]+|['’]+$/gu, ""))
      .filter(Boolean);
  let words = toWords(label.normalize("NFC").replace(/[^\P{P}'’]+/gu, " "));
  if (words.length === 1) words = toWords(words[0]!.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
  if (words.length === 0) return "";
  if (words.length === 1)
    return providerInstanceGlyphs(words[0]!).slice(0, 2).join("").toUpperCase();
  return words
    .slice(0, 2)
    .map((word) => providerInstanceGlyphs(word)[0]?.toUpperCase() ?? "")
    .join("");
}

export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

export function providerAccentForegroundColor(accentColor: string) {
  const linearChannel = (offset: number) => {
    const value = Number.parseInt(accentColor.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5);
  const blackContrast = (luminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (luminance + 0.05);
  return blackContrast >= whiteContrast ? "#000000" : "#ffffff";
}

function isBuiltInTeamSeatInstanceId(instanceId: string): boolean {
  return isTeamAntigravitySeatInstanceId(instanceId) || isTeamMemberCodexInstanceId(instanceId);
}

function isUnlabelledTeamDefaultDisplayName(
  displayName: string | undefined,
  driverKind: ProviderDriverKind,
  sourceInstanceId: string,
): boolean {
  const name = displayName?.trim();
  if (!name) return true;
  const label = driverLabel(driverKind);
  return (
    name === label ||
    name === sourceInstanceId ||
    name.endsWith(` · ${sourceInstanceId}`) ||
    name.endsWith(` · ${label}`)
  );
}

function providerBadgeScope(instanceId: string): string | null {
  return parseTeamProviderInstanceId(instanceId)?.teamId ?? null;
}

export function shouldShowInstanceBadge(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly instanceId: string;
    readonly displayName?: string | undefined;
    readonly accentColor?: string | undefined;
    readonly acpRegistryAgentId?: string | undefined;
    readonly enabled: boolean;
  },
  entries: Iterable<{
    readonly driverKind: ProviderDriverKind;
    readonly instanceId: string;
    readonly acpRegistryAgentId?: string | undefined;
    readonly enabled: boolean;
  }>,
): boolean {
  if (normalizeProviderAccentColor(entry.accentColor)) return true;
  const parsedEntry = parseTeamProviderInstanceId(entry.instanceId);
  if (parsedEntry !== null) {
    // Built-in team seats use team-prefixed labels; their initials belong to the team, not an account.
    if (isBuiltInTeamSeatInstanceId(entry.instanceId)) return false;
    // Unlabelled team defaults (including "<Team> · <defaultId>" fallbacks) already have their driver's logo.
    if (
      parsedEntry.sourceInstanceId === defaultInstanceIdForDriver(entry.driverKind) &&
      isUnlabelledTeamDefaultDisplayName(
        entry.displayName,
        entry.driverKind,
        parsedEntry.sourceInstanceId,
      )
    ) {
      return false;
    }
  }
  const entryScope = parsedEntry?.teamId ?? null;
  let sharedProviderCount = 0;
  for (const candidate of entries) {
    if (candidate.driverKind !== entry.driverKind) continue;
    if (providerBadgeScope(candidate.instanceId) !== entryScope) continue;
    // Historical threads still need to distinguish accounts that are all disabled.
    if (entry.enabled && !candidate.enabled) continue;
    if (
      entry.driverKind === "acpRegistry" &&
      candidate.acpRegistryAgentId !== entry.acpRegistryAgentId
    ) {
      continue;
    }
    if (++sharedProviderCount > 1) return true;
  }
  return false;
}
