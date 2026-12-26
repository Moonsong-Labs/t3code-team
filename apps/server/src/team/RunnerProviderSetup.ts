import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import { makeTeamProviderInstanceId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "../provider/ProviderInstanceRegistryMutator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { saveRunnerProvider, type RunnerProviderBundle } from "./RunnerProviderCatalog.ts";
import { TeamProviderManager } from "./TeamProviderManager.ts";

export const syncRunnerProvider = Effect.fn("Team.syncRunnerProvider")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
  bundle: RunnerProviderBundle,
) {
  const unavailable = new ScheduledTaskError({
    message: "The team provider is unavailable on this runner.",
  });
  const manager = Option.getOrUndefined(yield* Effect.serviceOption(TeamProviderManager));
  if (manager === undefined) return yield* unavailable;
  const { provider } = bundle;
  {
    const changed = yield* saveRunnerProvider(store, bundle).pipe(
      Effect.mapError(() => unavailable),
    );
    if (changed) {
      yield* manager.notifyTeamServerAssetsOrProvidersChanged();
      const mutator = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderInstanceRegistryMutator),
      );
      const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
      if (mutator !== undefined && settings !== undefined) {
        yield* mutator.reconcile({
          ...deriveProviderInstanceConfigMap(yield* settings.getSettings),
          ...(yield* manager.getVirtualProviderConfigs),
        });
      }
    }
  }
  const instanceId = makeTeamProviderInstanceId(provider.teamId, provider.providerInstanceId);
  const configs = yield* manager.getVirtualProviderConfigs;
  if (configs[instanceId] === undefined) return yield* unavailable;
});
