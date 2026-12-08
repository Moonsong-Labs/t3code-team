import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canManageTeamProviders,
  defaultTeamProviderDeliveryStrategy,
  isTeamProxyProviderDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type EnvironmentId,
  type TeamAutomationCodexAuthStatus,
  type TeamMember,
  type TeamMemberCodexAuthStatus,
  type TeamMemberCodexLoginStatusResult,
  type TeamMemberId,
  type TeamProvider,
  type TeamProviderDeliveryStrategy,
  type TeamProviderUsageSummary,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  CloudIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LogOutIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { m } from "~/i18n/messages";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { confirmTeamDestructiveAction } from "./confirmTeamDestructiveAction";
import {
  formatTeamDeliveryStrategyLabel,
  formatTeamDriverLabel,
  TEAM_PROVIDER_DRIVER_OPTIONS,
} from "./teamProviderDrivers";

const DELIVERY_STRATEGY_OPTIONS: ReadonlyArray<TeamProviderDeliveryStrategy> = ["proxy"];

interface DriverProxyDefaults {
  readonly upstreamBaseUrl: string;
  readonly apiKeyHeader: string;
  readonly apiKeyPrefix: string;
}

const DRIVER_PROXY_DEFAULTS: Readonly<Record<string, DriverProxyDefaults>> = {
  antigravity: {
    upstreamBaseUrl: "https://generativelanguage.googleapis.com",
    apiKeyHeader: "x-goog-api-key",
    apiKeyPrefix: "",
  },
  claudeAgent: {
    upstreamBaseUrl: "https://api.anthropic.com",
    apiKeyHeader: "x-api-key",
    apiKeyPrefix: "",
  },
  codex: {
    upstreamBaseUrl: "https://api.openai.com/v1",
    apiKeyHeader: "Authorization",
    apiKeyPrefix: "Bearer ",
  },
};

function matchesAnyDriverProxyDefault(field: keyof DriverProxyDefaults, value: string): boolean {
  if (value.trim().length === 0) return true;
  return Object.values(DRIVER_PROXY_DEFAULTS).some((preset) => preset[field] === value);
}

function strategyBadgeVariant(
  strategy: TeamProviderDeliveryStrategy,
): "info" | "success" | "warning" {
  if (strategy === "proxy") return "success";

  return "warning";
}

export function TeamProvidersSettingsSection({
  environmentId,
  currentMember,
  memberById,
  providers,
  singleAccountMode = false,
  allowMemberCodexLogin = false,
  myCodexAuth = null,
  automationCodexAuth = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly currentMember: TeamMember | null;
  readonly memberById: ReadonlyMap<TeamMemberId, TeamMember>;
  readonly providers: ReadonlyArray<TeamProvider>;
  readonly singleAccountMode?: boolean;
  readonly allowMemberCodexLogin?: boolean;
  readonly myCodexAuth?: TeamMemberCodexAuthStatus | null;
  readonly automationCodexAuth?: TeamAutomationCodexAuthStatus | null;
}) {
  const gt = useGT();

  const canManageScope = useAtomValue(teamEnvironment.upsertProvider.permissionAtom(environmentId));
  const canManage =
    canManageScope &&
    currentMember !== null &&
    currentMember.status === "active" &&
    canManageTeamProviders(currentMember.role);

  const runUpsertProvider = useAtomCommand(teamEnvironment.upsertProvider, {
    reportFailure: false,
  });
  const runDeleteProvider = useAtomCommand(teamEnvironment.deleteProvider, {
    reportFailure: false,
  });
  const runListUsage = useAtomCommand(teamEnvironment.listProviderUsage, {
    reportFailure: false,
  });
  const runSetAllowMemberCodexLogin = useAtomCommand(teamEnvironment.setAllowMemberCodexLogin, {
    reportFailure: false,
  });
  const runStartMyCodexLogin = useAtomCommand(teamEnvironment.startMyCodexLogin, {
    reportFailure: false,
  });
  const runGetMyCodexLoginStatus = useAtomCommand(teamEnvironment.getMyCodexLoginStatus, {
    reportFailure: false,
  });
  const runCancelMyCodexLogin = useAtomCommand(teamEnvironment.cancelMyCodexLogin, {
    reportFailure: false,
  });
  const runDisconnectMyCodex = useAtomCommand(teamEnvironment.disconnectMyCodex, {
    reportFailure: false,
  });
  const runStartAutomationCodexLogin = useAtomCommand(teamEnvironment.startAutomationCodexLogin, {
    reportFailure: false,
  });
  const runGetAutomationCodexLoginStatus = useAtomCommand(
    teamEnvironment.getAutomationCodexLoginStatus,
    {
      reportFailure: false,
    },
  );
  const runCancelAutomationCodexLogin = useAtomCommand(teamEnvironment.cancelAutomationCodexLogin, {
    reportFailure: false,
  });
  const runDisconnectAutomationCodex = useAtomCommand(teamEnvironment.disconnectAutomationCodex, {
    reportFailure: false,
  });

  const [showForm, setShowForm] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<ProviderInstanceId | null>(null);
  const [editingHasSecret, setEditingHasSecret] = useState(false);
  const [clearSecretInput, setClearSecretInput] = useState(false);
  const [instanceIdInput, setInstanceIdInput] = useState("");
  const [driverInput, setDriverInput] = useState("claudeAgent");
  const [displayNameInput, setDisplayNameInput] = useState("");
  const [strategyInput, setStrategyInput] = useState<TeamProviderDeliveryStrategy>(
    defaultTeamProviderDeliveryStrategy(ProviderDriverKind.make("claudeAgent")),
  );
  const [upstreamBaseUrlInput, setUpstreamBaseUrlInput] = useState(
    DRIVER_PROXY_DEFAULTS.claudeAgent!.upstreamBaseUrl,
  );
  const [apiKeyHeaderInput, setApiKeyHeaderInput] = useState(
    DRIVER_PROXY_DEFAULTS.claudeAgent!.apiKeyHeader,
  );
  const [apiKeyPrefixInput, setApiKeyPrefixInput] = useState(
    DRIVER_PROXY_DEFAULTS.claudeAgent!.apiKeyPrefix,
  );
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [enabledInput, setEnabledInput] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [usageRows, setUsageRows] = useState<ReadonlyArray<TeamProviderUsageSummary> | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [togglingMemberCodex, setTogglingMemberCodex] = useState(false);
  const [codexLoginFlow, setCodexLoginFlow] = useState<TeamMemberCodexLoginStatusResult | null>(
    null,
  );
  const [startingCodexLogin, setStartingCodexLogin] = useState(false);
  const [disconnectingCodex, setDisconnectingCodex] = useState(false);
  const codexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [automationCodexLoginFlow, setAutomationCodexLoginFlow] =
    useState<TeamMemberCodexLoginStatusResult | null>(null);
  const [startingAutomationCodexLogin, setStartingAutomationCodexLogin] = useState(false);
  const [disconnectingAutomationCodex, setDisconnectingAutomationCodex] = useState(false);
  const automationCodexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopCodexLoginPolling = () => {
    if (codexPollTimerRef.current !== null) {
      clearTimeout(codexPollTimerRef.current);
      codexPollTimerRef.current = null;
    }
  };

  const stopAutomationCodexLoginPolling = () => {
    if (automationCodexPollTimerRef.current !== null) {
      clearTimeout(automationCodexPollTimerRef.current);
      automationCodexPollTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears active login polling timers when unmounting
  useEffect(() => {
    return () => {
      if (codexPollTimerRef.current !== null) {
        clearTimeout(codexPollTimerRef.current);
        codexPollTimerRef.current = null;
      }
      if (automationCodexPollTimerRef.current !== null) {
        clearTimeout(automationCodexPollTimerRef.current);
        automationCodexPollTimerRef.current = null;
      }
    };
  }, []);

  const pollAutomationCodexLoginOnce = async () => {
    const result = await runGetAutomationCodexLoginStatus({ environmentId, input: {} });
    if (result._tag !== "Success") {
      stopAutomationCodexLoginPolling();
      return;
    }
    const status = result.value;
    setAutomationCodexLoginFlow(status);
    if (status.status === "pending") {
      automationCodexPollTimerRef.current = setTimeout(() => {
        void pollAutomationCodexLoginOnce();
      }, 2_000);
      return;
    }
    stopAutomationCodexLoginPolling();
    if (status.status === "completed") {
      setAutomationCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`Team Codex account connected for scheduled threads`,
      });
    } else if (status.status === "failed" && status.error) {
      reportError(gt`Team Codex sign-in failed`, new Error(status.error));
    }
  };

  const pollCodexLoginOnce = async () => {
    const result = await runGetMyCodexLoginStatus({ environmentId, input: {} });
    if (result._tag !== "Success") {
      stopCodexLoginPolling();
      return;
    }
    const status = result.value;
    setCodexLoginFlow(status);
    if (status.status === "pending") {
      codexPollTimerRef.current = setTimeout(() => {
        void pollCodexLoginOnce();
      }, 2_000);
      return;
    }
    stopCodexLoginPolling();
    if (status.status === "completed") {
      setCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`ChatGPT Enterprise account connected for Codex`,
      });
    } else if (status.status === "failed" && status.error) {
      reportError(gt`Codex sign-in failed`, new Error(status.error));
    }
  };

  const handleToggleAllowMemberCodexLogin = async (enabled: boolean) => {
    if (!enabled) {
      const confirmed = await confirmTeamDestructiveAction(
        [
          gt`Disable per-member Codex ChatGPT Enterprise accounts?`,
          gt`Every teammate's isolated Codex login and the team scheduled threads Codex account on this server will be signed out and deleted immediately.`,
        ].join("\n"),
      );
      if (!confirmed) return;
    }
    setTogglingMemberCodex(true);
    const result = await runSetAllowMemberCodexLogin({
      environmentId,
      input: { allowMemberCodexLogin: enabled },
    });
    setTogglingMemberCodex(false);
    if (result._tag === "Success") {
      if (!enabled) {
        stopCodexLoginPolling();
        setCodexLoginFlow(null);
        stopAutomationCodexLoginPolling();
        setAutomationCodexLoginFlow(null);
      }
      toastManager.add({
        type: "success",
        title: enabled
          ? gt`Per-member Codex accounts enabled`
          : gt`Per-member Codex accounts disabled`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not update per-member Codex setting`, squashAtomCommandFailure(result));
    }
  };

  const handleStartMyCodexLogin = async () => {
    stopCodexLoginPolling();
    setStartingCodexLogin(true);
    const result = await runStartMyCodexLogin({
      environmentId,
      input: { mode: "deviceCode" },
    });
    setStartingCodexLogin(false);
    if (result._tag === "Success") {
      setCodexLoginFlow(result.value);
      if (result.value.status === "pending") {
        codexPollTimerRef.current = setTimeout(() => {
          void pollCodexLoginOnce();
        }, 2_000);
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not start Codex sign-in`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelMyCodexLogin = async () => {
    stopCodexLoginPolling();
    await runCancelMyCodexLogin({ environmentId, input: {} });
    setCodexLoginFlow(null);
  };

  const handleDisconnectMyCodex = async () => {
    const confirmed = await confirmTeamDestructiveAction(
      gt`Disconnect your ChatGPT Enterprise account from Codex on this Team Server?`,
    );
    if (!confirmed) return;
    stopCodexLoginPolling();
    setDisconnectingCodex(true);
    const result = await runDisconnectMyCodex({ environmentId, input: {} });
    setDisconnectingCodex(false);
    if (result._tag === "Success") {
      setCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`Disconnected Codex account`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not disconnect Codex account`, squashAtomCommandFailure(result));
    }
  };

  const handleStartAutomationCodexLogin = async () => {
    stopAutomationCodexLoginPolling();
    setStartingAutomationCodexLogin(true);
    const result = await runStartAutomationCodexLogin({
      environmentId,
      input: { mode: "deviceCode" },
    });
    setStartingAutomationCodexLogin(false);
    if (result._tag === "Success") {
      setAutomationCodexLoginFlow(result.value);
      if (result.value.status === "pending") {
        automationCodexPollTimerRef.current = setTimeout(() => {
          void pollAutomationCodexLoginOnce();
        }, 2_000);
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not start team Codex sign-in`, squashAtomCommandFailure(result));
    }
  };

  const handleCancelAutomationCodexLogin = async () => {
    stopAutomationCodexLoginPolling();
    await runCancelAutomationCodexLogin({ environmentId, input: {} });
    setAutomationCodexLoginFlow(null);
  };

  const handleDisconnectAutomationCodex = async () => {
    const confirmed = await confirmTeamDestructiveAction(
      gt`Disconnect the team ChatGPT Enterprise account used by team scheduled threads?`,
    );
    if (!confirmed) return;
    stopAutomationCodexLoginPolling();
    setDisconnectingAutomationCodex(true);
    const result = await runDisconnectAutomationCodex({ environmentId, input: {} });
    setDisconnectingAutomationCodex(false);
    if (result._tag === "Success") {
      setAutomationCodexLoginFlow(null);
      toastManager.add({
        type: "success",
        title: gt`Disconnected team Codex account`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not disconnect team Codex account`, squashAtomCommandFailure(result));
    }
  };

  const effectiveCodexAuth = myCodexAuth ?? null;
  const isMemberCodexConnected = effectiveCodexAuth?.connected === true;
  const isCodexLoginPending = !isMemberCodexConnected && codexLoginFlow?.status === "pending";
  const effectiveAutomationCodexAuth = automationCodexAuth ?? null;
  const isAutomationCodexConnected = effectiveAutomationCodexAuth?.connected === true;
  const isAutomationCodexLoginPending =
    !isAutomationCodexConnected && automationCodexLoginFlow?.status === "pending";
  const automationCodexUpdaterPseudo = automationCodexAuth?.updatedByMemberId
    ? (memberById.get(automationCodexAuth.updatedByMemberId)?.pseudo ?? null)
    : null;

  const reportError = (title: string, error: unknown) => {
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? title,
    });
  };

  const resetForm = (closeForm = true) => {
    const defaults = DRIVER_PROXY_DEFAULTS.claudeAgent!;
    setEditingProviderId(null);
    setEditingHasSecret(false);
    setClearSecretInput(false);
    setInstanceIdInput("");
    setDriverInput("claudeAgent");
    setStrategyInput(defaultTeamProviderDeliveryStrategy(ProviderDriverKind.make("claudeAgent")));
    setDisplayNameInput("");
    setUpstreamBaseUrlInput(defaults.upstreamBaseUrl);
    setApiKeyHeaderInput(defaults.apiKeyHeader);
    setApiKeyPrefixInput(defaults.apiKeyPrefix);
    setApiKeyInput("");
    setEnabledInput(true);
    if (closeForm) setShowForm(false);
  };

  const handleEditProvider = (provider: TeamProvider) => {
    setEditingProviderId(provider.providerInstanceId);
    setEditingHasSecret(provider.hasSecret);
    setClearSecretInput(false);
    setInstanceIdInput(provider.providerInstanceId);
    setDriverInput(provider.driver);
    setDisplayNameInput(provider.displayName ?? "");
    setStrategyInput(provider.deliveryStrategy);
    setUpstreamBaseUrlInput(provider.upstreamBaseUrl ?? "");
    setApiKeyHeaderInput(provider.apiKeyHeader ?? "");
    setApiKeyPrefixInput(provider.apiKeyPrefix ?? "");
    setApiKeyInput("");
    setEnabledInput(provider.enabled);
    setShowForm(true);
  };

  const handleSaveProvider = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedId = (editingProviderId ?? instanceIdInput).trim();
    if (trimmedId.length === 0) {
      reportError(
        gt`Could not save team provider`,
        new Error(gt`Enter a provider instance ID (for example, team-openai).`),
      );
      return;
    }
    if (strategyInput === "proxy" && upstreamBaseUrlInput.trim().length === 0) {
      reportError(
        gt`Could not save team provider`,
        new Error(gt`Proxy providers require an upstream base URL.`),
      );
      return;
    }
    setSaving(true);
    const result = await runUpsertProvider({
      environmentId,
      input: {
        providerInstanceId: ProviderInstanceId.make(trimmedId),
        driver: ProviderDriverKind.make(driverInput),
        displayName: displayNameInput.trim() || null,
        deliveryStrategy: strategyInput,
        upstreamBaseUrl: upstreamBaseUrlInput.trim() || null,
        apiKeyHeader: apiKeyHeaderInput.trim() || null,
        apiKeyPrefix:
          apiKeyPrefixInput.length > 0
            ? apiKeyPrefixInput
            : apiKeyHeaderInput.trim().length > 0
              ? ""
              : null,
        enabled: enabledInput,
        ...(clearSecretInput ? { clearSecret: true } : {}),

        ...(apiKeyInput.trim().length > 0 ? { apiKey: apiKeyInput.trim() } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      resetForm(true);
      toastManager.add({
        type: "success",
        title: gt`Team provider saved`,
        description: result.value.displayName ?? result.value.providerInstanceId,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not save team provider`, squashAtomCommandFailure(result));
    }
  };

  const handleDeleteProvider = async (provider: TeamProvider) => {
    const label = provider.displayName ?? provider.providerInstanceId;
    const confirmed = await confirmTeamDestructiveAction(
      [
        gt`Remove team provider "${{ name: label }}"?`,
        gt`Stored credentials will be deleted and teammates will no longer be able to run turns with this provider.`,
      ].join("\n"),
    );
    if (!confirmed) return;

    setDeletingId(provider.providerInstanceId);
    const result = await runDeleteProvider({
      environmentId,
      input: { providerInstanceId: provider.providerInstanceId },
    });
    setDeletingId(null);
    if (result._tag === "Success") {
      if (editingProviderId === provider.providerInstanceId) {
        resetForm(true);
      }
      toastManager.add({
        type: "success",
        title: gt`Team provider removed`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not remove team provider`, squashAtomCommandFailure(result));
    }
  };

  const handleRefreshUsage = async () => {
    setLoadingUsage(true);
    const result = await runListUsage({ environmentId, input: {} });
    setLoadingUsage(false);
    if (result._tag === "Success") {
      setUsageRows(result.value.usage);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      reportError(gt`Could not load provider usage`, squashAtomCommandFailure(result));
    }
  };

  return (
    <SettingsSection
      id="teams-providers"
      title={gt`Team providers`}
      icon={<CloudIcon className="size-4" />}
      headerAction={
        canManage && !showForm ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="team-provider-add-open"
            onClick={() => {
              resetForm(false);
              setShowForm(true);
            }}
          >
            <PlusIcon />
            <T>Add provider</T>
          </Button>
        ) : undefined
      }
    >
      <SettingsRow
        title={gt`Zero-config provider delivery`}
        description={
          canManage
            ? gt`Configure authorized API keys once on the Team Server. Teammates automatically receive isolated team providers without signing in locally. Personal consumer subscriptions are not allowed.`
            : gt`Team providers are configured by team admins on the Team Server and automatically provisioned to your isolated team profiles.`
        }
      >
        <div className="mt-2 space-y-2 pb-3" data-testid="team-providers-list">
          {providers.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No team providers configured yet.</T>
            </p>
          ) : (
            providers.map((provider) => {
              const updater = memberById.get(provider.updatedByMemberId)?.pseudo ?? "admin";
              return (
                <div
                  key={provider.id}
                  data-testid={`team-provider-row-${provider.providerInstanceId}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium">
                        {provider.displayName ?? provider.providerInstanceId}
                      </span>
                      <Badge variant="outline" size="sm">
                        {formatTeamDriverLabel(provider.driver, gt)}
                      </Badge>
                      <Badge variant={strategyBadgeVariant(provider.deliveryStrategy)} size="sm">
                        {formatTeamDeliveryStrategyLabel(provider.deliveryStrategy, gt)}
                      </Badge>
                      {!provider.enabled ? (
                        <Badge variant="secondary" size="sm">
                          <T>Disabled</T>
                        </Badge>
                      ) : null}
                      {provider.hasSecret ? (
                        <Badge variant="outline" size="sm">
                          <KeyRoundIcon className="mr-1 size-3" />
                          <T>Credentials stored</T>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {provider.deliveryStrategy === "remote-only" ? (
                        <span className="inline-flex items-center gap-1 text-warning-foreground">
                          <ShieldAlertIcon className="size-3" />
                          <T>
                            Runs on remote team environments only (never exposes refresh tokens
                            locally).
                          </T>
                        </span>
                      ) : (
                        <>
                          {provider.providerInstanceId}
                          {provider.upstreamBaseUrl ? ` · ${provider.upstreamBaseUrl}` : ""}
                          {` · ${gt`Updated by ${{ pseudo: updater }}`}`}
                        </>
                      )}
                    </p>
                  </div>
                  {canManage ? (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`team-provider-edit-${provider.providerInstanceId}`}
                        onClick={() => handleEditProvider(provider)}
                      >
                        <T>Edit</T>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={deletingId === provider.providerInstanceId}
                        onClick={() => void handleDeleteProvider(provider)}
                        data-testid={`team-provider-delete-${provider.providerInstanceId}`}
                      >
                        <Trash2Icon />
                        <T>Remove</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </SettingsRow>

      {canManage && showForm ? (
        <SettingsRow
          title={editingProviderId ? gt`Edit team provider` : gt`Add team provider`}
          description={gt`Secrets are write-only and stored encrypted on the Team Server. Leave secret fields blank when updating metadata to keep stored credentials.`}
        >
          <form
            className="mt-2 space-y-3 pb-3"
            onSubmit={(event) => void handleSaveProvider(event)}
            data-testid="team-provider-form"
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor="team-provider-id"
                >
                  <T>Provider instance ID</T>
                </label>
                <Input
                  id="team-provider-id"
                  data-testid="team-provider-id-input"
                  value={instanceIdInput}
                  onChange={(event) => setInstanceIdInput(event.currentTarget.value)}
                  placeholder="team-openai"
                  disabled={editingProviderId !== null}
                  readOnly={editingProviderId !== null}
                />
              </div>
              <div className="space-y-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor="team-provider-name"
                >
                  <T>Display name</T>
                </label>
                <Input
                  id="team-provider-name"
                  data-testid="team-provider-name-input"
                  value={displayNameInput}
                  onChange={(event) => setDisplayNameInput(event.currentTarget.value)}
                  placeholder={gt`Company OpenAI`}
                />
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor="team-provider-driver"
                >
                  <T>Provider driver</T>
                </label>
                <Select
                  value={driverInput}
                  onValueChange={(value) => {
                    if (!value) return;
                    setDriverInput(value);
                    setStrategyInput(
                      defaultTeamProviderDeliveryStrategy(ProviderDriverKind.make(value)),
                    );
                    if (editingProviderId === null) {
                      const preset = DRIVER_PROXY_DEFAULTS[value];
                      if (preset !== undefined) {
                        if (matchesAnyDriverProxyDefault("upstreamBaseUrl", upstreamBaseUrlInput)) {
                          setUpstreamBaseUrlInput(preset.upstreamBaseUrl);
                        }
                        if (matchesAnyDriverProxyDefault("apiKeyHeader", apiKeyHeaderInput)) {
                          setApiKeyHeaderInput(preset.apiKeyHeader);
                        }
                        if (matchesAnyDriverProxyDefault("apiKeyPrefix", apiKeyPrefixInput)) {
                          setApiKeyPrefixInput(preset.apiKeyPrefix);
                        }
                      }
                    }
                  }}
                >
                  <SelectTrigger
                    id="team-provider-driver"
                    data-testid="team-provider-driver-select"
                  >
                    <SelectValue>{formatTeamDriverLabel(driverInput, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {TEAM_PROVIDER_DRIVER_OPTIONS.filter((option) =>
                      isTeamProxyProviderDriver(option.value),
                    ).map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor="team-provider-strategy"
                >
                  <T>Delivery strategy</T>
                </label>
                <Select
                  value={strategyInput}
                  onValueChange={(value) => {
                    if (value === "proxy") {
                      setStrategyInput(value);
                    }
                  }}
                >
                  <SelectTrigger
                    id="team-provider-strategy"
                    data-testid="team-provider-strategy-select"
                  >
                    <SelectValue>{formatTeamDeliveryStrategyLabel(strategyInput, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {DELIVERY_STRATEGY_OPTIONS.map((strategy) => (
                      <SelectItem key={strategy} value={strategy}>
                        {formatTeamDeliveryStrategyLabel(strategy, gt)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>

            {strategyInput === "proxy" ? (
              <div className="space-y-2 rounded-lg border border-border/60 p-3">
                <div className="space-y-1">
                  <label
                    className="block text-xs font-medium text-muted-foreground"
                    htmlFor="team-provider-upstream-url"
                  >
                    <T>Upstream base URL</T>
                  </label>
                  <Input
                    id="team-provider-upstream-url"
                    data-testid="team-provider-upstream-url-input"
                    value={upstreamBaseUrlInput}
                    onChange={(event) => setUpstreamBaseUrlInput(event.currentTarget.value)}
                    placeholder="https://api.openai.com/v1"
                  />
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <div className="space-y-1 sm:col-span-1">
                    <label
                      className="block text-xs font-medium text-muted-foreground"
                      htmlFor="team-provider-apikey"
                    >
                      <T>Company API key (write-only)</T>
                    </label>
                    <Input
                      id="team-provider-apikey"
                      type="password"
                      data-testid="team-provider-apikey-input"
                      value={apiKeyInput}
                      onChange={(event) => {
                        setApiKeyInput(event.currentTarget.value);
                        if (clearSecretInput) setClearSecretInput(false);
                      }}
                      placeholder="sk-..."
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      className="block text-xs font-medium text-muted-foreground"
                      htmlFor="team-provider-header"
                    >
                      <T>Auth header (optional)</T>
                    </label>
                    <Input
                      id="team-provider-header"
                      value={apiKeyHeaderInput}
                      onChange={(event) => setApiKeyHeaderInput(event.currentTarget.value)}
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- HTTP header name.
                      placeholder="Authorization"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      className="block text-xs font-medium text-muted-foreground"
                      htmlFor="team-provider-prefix"
                    >
                      <T>Header prefix (optional)</T>
                    </label>
                    <Input
                      id="team-provider-prefix"
                      value={apiKeyPrefixInput}
                      onChange={(event) => setApiKeyPrefixInput(event.currentTarget.value)}
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- HTTP auth scheme prefix.
                      placeholder="Bearer "
                    />
                  </div>
                </div>
              </div>
            ) : null}

            {null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Switch checked={enabledInput} onCheckedChange={setEnabledInput} />
                  <span>
                    <T>Enabled</T>
                  </span>
                </label>
                {editingProviderId !== null && editingHasSecret ? (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={clearSecretInput}
                      onCheckedChange={(checked) => {
                        setClearSecretInput(checked);
                        if (checked) {
                        }
                      }}
                      data-testid="team-provider-clear-secret-switch"
                    />
                    <span>
                      <T>Clear stored credentials</T>
                    </span>
                  </label>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => resetForm(true)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={saving}
                  data-testid="team-provider-save-submit"
                >
                  {saving ? <Spinner className="size-3.5" /> : null}
                  <T>Save provider</T>
                </Button>
              </div>
            </div>
          </form>
        </SettingsRow>
      ) : null}

      {singleAccountMode && (canManage || allowMemberCodexLogin) ? (
        <SettingsRow
          title={gt`Per-member Codex (ChatGPT Enterprise)`}
          description={gt`Optional per-member isolated ChatGPT Enterprise login for Codex. Teammates use their own isolated account for interactive chats, and admins can optionally configure a dedicated team ChatGPT Enterprise account for team scheduled threads.`}
        >
          <div className="mt-2 space-y-3 pb-3" data-testid="team-member-codex-section">
            {canManage ? (
              <label className="flex items-center gap-2 text-xs text-foreground">
                <Switch
                  checked={allowMemberCodexLogin}
                  disabled={togglingMemberCodex}
                  onCheckedChange={(checked) => void handleToggleAllowMemberCodexLogin(checked)}
                  data-testid="team-member-codex-toggle"
                />
                <span>
                  <T>Allow teammates to sign in with their own ChatGPT Enterprise account</T>
                </span>
              </label>
            ) : null}

            {allowMemberCodexLogin &&
            currentMember !== null &&
            currentMember.status === "active" ? (
              <div
                className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5"
                data-testid="team-member-codex-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">
                      <T>Your Codex account</T>
                    </span>
                    {isMemberCodexConnected ? (
                      <Badge variant="success" size="sm" data-testid="team-member-codex-connected">
                        <CheckCircle2Icon className="mr-1 size-3" />
                        <T>Connected</T>
                      </Badge>
                    ) : (
                      <Badge
                        variant="outline"
                        size="sm"
                        data-testid="team-member-codex-not-connected"
                      >
                        <T>Not connected</T>
                      </Badge>
                    )}
                    {isMemberCodexConnected && effectiveCodexAuth?.planType ? (
                      <Badge variant="secondary" size="sm">
                        {effectiveCodexAuth.planType}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {isMemberCodexConnected ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={disconnectingCodex}
                        onClick={() => void handleDisconnectMyCodex()}
                        data-testid="team-member-codex-disconnect"
                      >
                        {disconnectingCodex ? <Spinner className="size-3" /> : <LogOutIcon />}
                        <T>Disconnect</T>
                      </Button>
                    ) : isCodexLoginPending ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => void handleCancelMyCodexLogin()}
                        data-testid="team-member-codex-cancel"
                      >
                        <T>Cancel</T>
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={startingCodexLogin}
                        onClick={() => void handleStartMyCodexLogin()}
                        data-testid="team-member-codex-connect"
                      >
                        {startingCodexLogin ? <Spinner className="size-3" /> : <KeyRoundIcon />}
                        <T>Connect ChatGPT account</T>
                      </Button>
                    )}
                  </div>
                </div>

                {isMemberCodexConnected ? (
                  <p className="text-xs text-muted-foreground">
                    {effectiveCodexAuth?.accountLabel ? (
                      <T>
                        Signed in as <Var>{effectiveCodexAuth.accountLabel}</Var> in your isolated
                        Codex profile.
                      </T>
                    ) : (
                      <T>Signed in with your own isolated ChatGPT Codex profile.</T>
                    )}
                  </p>
                ) : isCodexLoginPending && codexLoginFlow?.verificationUrl ? (
                  <div
                    className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
                    data-testid="team-member-codex-device-flow"
                  >
                    <p className="text-muted-foreground">
                      <T>
                        Open the verification link in your browser and enter this one-time code to
                        connect your own ChatGPT Enterprise account:
                      </T>
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      {codexLoginFlow.userCode ? (
                        <code
                          className="rounded border border-border bg-background px-2 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                          data-testid="team-member-codex-user-code"
                        >
                          {codexLoginFlow.userCode}
                        </code>
                      ) : null}
                      <a
                        href={codexLoginFlow.verificationUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
                      >
                        <span>{codexLoginFlow.verificationUrl}</span>
                        <ExternalLinkIcon className="size-3" />
                      </a>
                    </div>
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Spinner className="size-3" />
                      <span>
                        <T>Waiting for sign-in confirmation…</T>
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Optional. Teammates without a ChatGPT Enterprise account can use all other
                      configured Team Providers seamlessly.
                    </T>
                  </p>
                )}
              </div>
            ) : null}

            {allowMemberCodexLogin &&
            currentMember !== null &&
            currentMember.status === "active" ? (
              <div
                className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5"
                data-testid="team-automation-codex-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">
                      <T>Team scheduled threads Codex account</T>
                    </span>
                    {isAutomationCodexConnected ? (
                      <Badge
                        variant="success"
                        size="sm"
                        data-testid="team-automation-codex-connected"
                      >
                        <CheckCircle2Icon className="mr-1 size-3" />
                        <T>Connected</T>
                      </Badge>
                    ) : (
                      <Badge
                        variant="outline"
                        size="sm"
                        data-testid="team-automation-codex-not-connected"
                      >
                        <T>Not connected</T>
                      </Badge>
                    )}
                    {isAutomationCodexConnected && effectiveAutomationCodexAuth?.planType ? (
                      <Badge variant="secondary" size="sm">
                        {effectiveAutomationCodexAuth.planType}
                      </Badge>
                    ) : null}
                  </div>
                  {canManage ? (
                    <div className="flex items-center gap-1.5">
                      {isAutomationCodexConnected ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={disconnectingAutomationCodex}
                          onClick={() => void handleDisconnectAutomationCodex()}
                          data-testid="team-automation-codex-disconnect"
                        >
                          {disconnectingAutomationCodex ? (
                            <Spinner className="size-3" />
                          ) : (
                            <LogOutIcon />
                          )}
                          <T>Disconnect</T>
                        </Button>
                      ) : isAutomationCodexLoginPending ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void handleCancelAutomationCodexLogin()}
                          data-testid="team-automation-codex-cancel"
                        >
                          <T>Cancel</T>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={startingAutomationCodexLogin}
                          onClick={() => void handleStartAutomationCodexLogin()}
                          data-testid="team-automation-codex-connect"
                        >
                          {startingAutomationCodexLogin ? (
                            <Spinner className="size-3" />
                          ) : (
                            <KeyRoundIcon />
                          )}
                          <T>Connect team ChatGPT account</T>
                        </Button>
                      )}
                    </div>
                  ) : null}
                </div>

                {isAutomationCodexConnected ? (
                  <p className="text-xs text-muted-foreground">
                    {effectiveAutomationCodexAuth?.accountLabel ? (
                      automationCodexUpdaterPseudo ? (
                        <T>
                          Signed in as <Var>{effectiveAutomationCodexAuth.accountLabel}</Var>{" "}
                          (configured by <Var>{automationCodexUpdaterPseudo}</Var>). Used
                          exclusively by team-owned scheduled threads running on this server.
                        </T>
                      ) : (
                        <T>
                          Signed in as <Var>{effectiveAutomationCodexAuth.accountLabel}</Var>. Used
                          exclusively by team-owned scheduled threads running on this server.
                        </T>
                      )
                    ) : (
                      <T>
                        Connected in an isolated team automation profile. Used exclusively by
                        team-owned scheduled threads running on this server.
                      </T>
                    )}
                  </p>
                ) : canManage &&
                  isAutomationCodexLoginPending &&
                  automationCodexLoginFlow?.verificationUrl ? (
                  <div
                    className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs"
                    data-testid="team-automation-codex-device-flow"
                  >
                    <p className="text-muted-foreground">
                      <T>
                        Open the verification link in your browser and enter this one-time code to
                        connect a dedicated team ChatGPT Enterprise account for scheduled threads:
                      </T>
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      {automationCodexLoginFlow.userCode ? (
                        <code
                          className="rounded border border-border bg-background px-2 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                          data-testid="team-automation-codex-user-code"
                        >
                          {automationCodexLoginFlow.userCode}
                        </code>
                      ) : null}
                      <a
                        href={automationCodexLoginFlow.verificationUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
                      >
                        <span>{automationCodexLoginFlow.verificationUrl}</span>
                        <ExternalLinkIcon className="size-3" />
                      </a>
                    </div>
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Spinner className="size-3" />
                      <span>
                        <T>Waiting for sign-in confirmation…</T>
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Dedicated ChatGPT Enterprise account used only by team-owned scheduled threads
                      running on this shared server. Never usable by interactive member chats.
                    </T>
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}

      {canManage ? (
        <SettingsRow
          title={gt`Centralized provider usage`}
          description={gt`Per-member API proxy request counts recorded on this Team Server.`}
        >
          <div className="mt-2 space-y-2 pb-3">
            <div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loadingUsage}
                onClick={() => void handleRefreshUsage()}
                data-testid="team-provider-usage-refresh"
              >
                {loadingUsage ? (
                  <Spinner className="size-3" />
                ) : (
                  <RefreshCwIcon className="size-3" />
                )}
                <T>Refresh usage</T>
              </Button>
            </div>
            {usageRows !== null ? (
              <div className="space-y-1.5" data-testid="team-provider-usage-list">
                {usageRows.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No team provider requests recorded yet.</T>
                  </p>
                ) : (
                  usageRows.map((row) => (
                    <div
                      key={`${row.memberId}:${row.providerInstanceId}:${row.strategy}`}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
                    >
                      <span className="font-medium">
                        {row.memberPseudo} · {row.providerInstanceId} (
                        {formatTeamDeliveryStrategyLabel(row.strategy, gt)})
                      </span>
                      <span className="text-muted-foreground">
                        {gt`${{ count: row.requestCount }} requests`}
                      </span>
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}
