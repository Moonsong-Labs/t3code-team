import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ModelSwitch,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ProviderInstanceId,
  isProviderDriverKind,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  isTeamAntigravitySeatInstanceId,
  isTeamMemberCodexInstanceId,
  parseTeamProviderInstanceId,
} from "@t3tools/contracts/team";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";

import { isReasoningSelect } from "./modelTraits.ts";
import { resolveModelShortName } from "./providerClients.ts";
import type { ThreadStructure } from "./state/models.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

export type HandoffTimelineRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "providerInstanceId" | "modelSelection"
>;

export type HandoffEndpoints = ReturnType<typeof resolveHandoffEndpoints>;

export function resolvePendingHandoff(
  projection: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined,
  selection: ModelSelection | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
  // `/clear` armed a fresh session for the next message.
  freshSession = false,
): HandoffEndpoints | null {
  // A thread with an empty timeline has nothing to hand off. Any loaded row
  // counts: paging can leave a window of only tool rows.
  if (freshSession || !projection?.visibleTurnItems.length) return null;
  // A fresh session starts without the earlier conversation, so nothing is handed off to it,
  // from `/clear` until its run starts. A fresh run cancelled before starting no longer counts,
  // and a scheduled task's fresh run is a side conversation that leaves the thread's in place.
  const latest = projection.runs.findLast((run) => run.status !== "rolled_back");
  if (
    latest?.freshContext === true &&
    latest.startedAt === null &&
    (latest.status === "preparing" || latest.status === "queued" || latest.status === "starting") &&
    !projection.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        item.runId === latest.id &&
        item.scheduledTaskId !== undefined,
    )
  ) {
    return null;
  }
  // The handoff row is committed before the provider starts. Use its destination
  // during startup so the footer does not duplicate the committed handoff.
  const from = projection.runs.findLast(
    (run) =>
      run.status !== "rolled_back" &&
      (run.startedAt !== null || (run.status === "starting" && run.contextHandoffId !== null)),
  )?.modelSelection;
  if (from === undefined || selection == null) return null;
  const source = providers.find((provider) => provider.instanceId === from.instanceId);
  const target = providers.find((provider) => provider.instanceId === selection.instanceId);
  const needsHandoff =
    from.instanceId !== selection.instanceId &&
    (source?.continuation?.groupKey === undefined ||
      source.driver !== target?.driver ||
      source.continuation.groupKey !== target.continuation?.groupKey);
  return needsHandoff ? { from: [from], to: selection } : null;
}

function resolveHandoffEndpoints(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "runId" | "fromModelSelections" | "fromProviderInstanceIds" | "toModel" | "toProviderInstanceId"
  >,
  runs: ReadonlyArray<HandoffTimelineRun>,
) {
  const handoffRun = item.runId === null ? undefined : runs.find((run) => run.id === item.runId);
  const toModel =
    normalizeHandoffModel(item.toModel) ??
    (handoffRun !== undefined && handoffRun.providerInstanceId === item.toProviderInstanceId
      ? normalizeHandoffModel(handoffRun.modelSelection.model)
      : undefined);
  const fromEndpoints: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
  }> =
    item.fromModelSelections !== undefined && item.fromModelSelections.length > 0
      ? item.fromModelSelections
      : (item.fromProviderInstanceIds ?? []).map((instanceId) => ({
          instanceId,
          model: latestRunModelBefore(runs, instanceId, handoffRun?.ordinal),
        }));
  return { from: fromEndpoints, to: { instanceId: item.toProviderInstanceId, model: toModel } };
}

function normalizeHandoffModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function handoffEndpointChangesModel(
  from: { readonly instanceId: ProviderInstanceId; readonly model?: string | undefined },
  to: { readonly instanceId: ProviderInstanceId; readonly model?: string | undefined },
): boolean {
  const fromModel = normalizeHandoffModel(from.model);
  const toModel = normalizeHandoffModel(to.model);
  if (fromModel !== undefined && toModel !== undefined) {
    return fromModel !== toModel;
  }
  return from.instanceId !== to.instanceId;
}

/** Whether a context handoff changes models; same-model handoffs stay hidden in the timeline. */
export function handoffChangesModel(endpoints: HandoffEndpoints): boolean {
  return endpoints.from.some((endpoint) => handoffEndpointChangesModel(endpoint, endpoints.to));
}

const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");
const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const UNKNOWN_DRIVER_KIND = ProviderDriverKind.make("unknown");

function humanizeProviderSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * Driver kind for a handoff endpoint missing from the provider list. Team instance ids
 * (`team:<teamId>:<id>`) are not valid driver kinds, so map reserved seats and read their source id.
 */
export function handoffEndpointFallbackDriverKind(
  instanceId: ProviderInstanceId,
): ProviderDriverKind {
  if (isTeamAntigravitySeatInstanceId(instanceId)) return ANTIGRAVITY_DRIVER_KIND;
  if (isTeamMemberCodexInstanceId(instanceId)) return CODEX_DRIVER_KIND;
  const candidate = parseTeamProviderInstanceId(instanceId)?.sourceInstanceId ?? instanceId;
  return isProviderDriverKind(candidate) ? candidate : UNKNOWN_DRIVER_KIND;
}

export function handoffEndpointFallbackDisplayName(
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
): string {
  if (Object.hasOwn(PROVIDER_DISPLAY_NAMES, driverKind)) {
    const knownName = PROVIDER_DISPLAY_NAMES[driverKind];
    if (knownName !== undefined) return knownName;
  }
  const sourceId = parseTeamProviderInstanceId(instanceId)?.sourceInstanceId ?? instanceId;
  return humanizeProviderSlug(sourceId) || sourceId;
}

export function resolveHandoffEndpointLabel(
  endpoint: { readonly instanceId: ProviderInstanceId; readonly model?: string | undefined },
  provider: ServerProvider | undefined,
) {
  const driver = provider?.driver ?? handoffEndpointFallbackDriverKind(endpoint.instanceId);
  const displayName = provider
    ? resolveProviderInstanceDisplayName(provider)
    : handoffEndpointFallbackDisplayName(endpoint.instanceId, driver);
  const slug = normalizeHandoffModel(endpoint.model);
  const model = provider?.models.find((candidate) => candidate.slug === slug);
  const label = model
    ? (resolveModelShortName(model, driver) ?? model.name)
    : (slug ?? displayName);
  return { driver, displayName, label };
}

export function resolveVisibleHandoffEndpoints(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "runId" | "fromModelSelections" | "fromProviderInstanceIds" | "toModel" | "toProviderInstanceId"
  >,
  runs: ReadonlyArray<HandoffTimelineRun>,
): HandoffEndpoints | null {
  const endpoints = resolveHandoffEndpoints(item, runs);
  return handoffChangesModel(endpoints) ? endpoints : null;
}

function latestRunModelBefore(
  runs: ReadonlyArray<HandoffTimelineRun>,
  instanceId: ProviderInstanceId,
  beforeOrdinal: number | undefined,
): string | undefined {
  let latest: HandoffTimelineRun | undefined;
  for (const run of runs) {
    if (run.providerInstanceId !== instanceId) continue;
    if (beforeOrdinal !== undefined && run.ordinal >= beforeOrdinal) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest?.modelSelection.model;
}

export interface ModelSwitchChange {
  readonly modelChanged: boolean;
  /** Effort labels, set only when the effort changed. */
  readonly effort: { readonly from: string; readonly to: string } | null;
}

/**
 * What a recorded model switch visibly changed, or null when it changed neither the model nor the
 * effort. The composer omits an untouched effort, so an unset effort reads as the model's default.
 */
export function resolveModelSwitchChange(
  { from, to }: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
): ModelSwitchChange | null {
  const modelsOf = (selection: ModelSelection) =>
    providers.find((provider) => provider.instanceId === selection.instanceId)?.models;
  const fromEffort = resolveEffort(from, modelsOf(from));
  const toEffort = resolveEffort(to, modelsOf(to));
  const modelChanged = from.model !== to.model;
  const effort =
    fromEffort && toEffort && fromEffort.value !== toEffort.value
      ? { from: fromEffort.label, to: toEffort.label }
      : null;
  return modelChanged || effort ? { modelChanged, effort } : null;
}

/**
 * The note under the message that switched models, such as `GPT-5 → Mini` or `Medium → High`,
 * or null when the switch changed nothing visible.
 */
export function resolveModelSwitchLabel(
  modelSwitch: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
  displayModelName: (model: ServerProviderModel, provider: ServerProvider | undefined) => string = (
    model,
    provider,
  ) => resolveModelShortName(model, provider?.driver) ?? model.name,
): string | null {
  const change = resolveModelSwitchChange(modelSwitch, providers);
  if (change === null) return null;
  const nameOf = (selection: ModelSelection) => {
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    return model ? displayModelName(model, provider) : selection.model;
  };
  const describe = (selection: ModelSelection, effort: string | undefined) =>
    [change.modelChanged ? nameOf(selection) : null, effort].filter(Boolean).join(" ");
  return `${describe(modelSwitch.from, change.effort?.from)} → ${describe(modelSwitch.to, change.effort?.to)}`;
}

/** The composer's reasoning control for the model; stated values only when the catalog lacks it. */
function resolveEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> | undefined,
): { readonly value: string; readonly label: string } | undefined {
  const model = models?.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) {
    const value = REASONING_EFFORT_OPTION_IDS.map((id) =>
      getModelSelectionStringOptionValue(selection, id),
    ).find((candidate) => candidate !== undefined);
    return value === undefined ? undefined : { value, label: statedEffortLabel(value) };
  }
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (descriptor === undefined) return undefined;
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getProviderOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string") return undefined;
  return {
    value,
    label:
      descriptor.options.find((option) => option.id === value)?.label ?? statedEffortLabel(value),
  };
}

const statedEffortLabel = (value: string) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? "Default" : value;
