import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  canManageTeamAutomationGitHub,
  canManageTeamProviders,
  type TeamMember,
  type TeamType,
} from "@t3tools/contracts/team";
import { msg } from "gt-react";

export const teamKeyTurnRequired = msg(
  "Send secured keys in a new turn in their original thread with one model.",
);

export const teamKeyPasteBlocked = msg(
  "Key not pasted. You need permission to secure keys in a connected Team thread or draft.",
);

// Team references are opaque until a turn starts. Standalone servers use real filesystem paths.
const teamKeyPath = /\/t3-team\/secrets\/files\/[0-9a-f]{32}\b/;

export function hasTeamPastedKey(text: string): boolean {
  return teamKeyPath.test(text);
}

// History recall and fork handoffs can reuse the key name, but the original turn claims the file.
export function withoutTeamKeyFiles(text: string): string {
  if (!hasTeamPastedKey(text)) return text;
  let result = text;
  for (const ref of pastedSecretReferenceFiles(text).reverse()) {
    if (hasTeamPastedKey(ref.file)) {
      result = result.slice(0, ref.start) + ref.name + result.slice(ref.end);
    }
  }
  return result.replace(new RegExp(teamKeyPath, "g"), "••••");
}

export function teamKeyPolicy(
  config:
    | (Pick<ServerConfig, "teamPastedSecretPolicy"> & {
        readonly environment: { readonly teamConfigured?: boolean };
      })
    | null,
  knownTeam: boolean,
) {
  if (!config) return "blocked";
  return (
    config.teamPastedSecretPolicy ??
    (config.environment.teamConfigured || knownTeam ? "blocked" : "standalone")
  );
}

export function pastedKeyAction(input: {
  readonly protect: boolean;
  readonly canStore: boolean;
  readonly pasteAsText: boolean;
}): "secure" | "block" | "plain" {
  if (input.protect) return input.canStore ? "secure" : "block";
  return input.canStore && !input.pasteAsText ? "secure" : "plain";
}

export function sharedKeySettings(input: {
  readonly environmentId: EnvironmentId;
  readonly teamType: TeamType | undefined;
  readonly member: Pick<TeamMember, "role" | "status"> | null;
  readonly providers: boolean;
  readonly automation: boolean;
}) {
  const { member, environmentId } = input;
  if (input.teamType !== "professional" || member?.status !== "active") return [];
  const targets: ("teams-providers" | "teams-github-automation")[] = [];
  if (input.providers && canManageTeamProviders(member.role)) targets.push("teams-providers");
  if (input.automation && canManageTeamAutomationGitHub(member.role))
    targets.push("teams-github-automation");
  return targets.map(
    (hash) =>
      ({
        to: "/settings/teams",
        search: { environmentId, tab: "providers" },
        hash,
      }) as const,
  );
}
