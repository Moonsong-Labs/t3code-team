import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { isTeamsSettingsTab, TeamsSettings } from "../components/team/TeamsSettings";

function SettingsTeamsRoute() {
  const { environmentId, tab } = Route.useSearch();
  return <TeamsSettings initialEnvironmentId={environmentId ?? null} initialTab={tab ?? null} />;
}

export const Route = createFileRoute("/_chat/settings/teams")({
  validateSearch: (raw: Record<string, unknown>) => ({
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {}),
    ...(isTeamsSettingsTab(raw.tab) ? { tab: raw.tab } : {}),
  }),
  component: SettingsTeamsRoute,
});
