import { DesktopConnectionCatalogStore } from "../../app/DesktopConnectionCatalogStore.ts";
import { prepareMigrationConnections } from "../../app/DesktopUpstreamConnections.ts";
import {
  CompleteUpstreamSetupInputSchema,
  CompleteUpstreamSetupResultSchema,
  UpstreamMigrationStatusSchema,
} from "@t3tools/contracts/ipc";
import { trimmedString } from "../../app/DesktopConfig.ts";
import * as IpcChannels from "../channels.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Migration from "../../app/DesktopUpstreamMigration.ts";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { DesktopAppSettings } from "../../settings/DesktopAppSettings.ts";
import { DesktopLifecycle } from "../../app/DesktopLifecycle.ts";
import { DesktopBackendPool } from "../../backend/DesktopBackendPool.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const paths = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment;
  const override = yield* trimmedString("T3CODE_HOME");
  return {
    upstreamPath: environment.path.join(environment.homeDirectory, ".t3", "userdata"),
    targetPath: environment.stateDir,
    appDataDirectory: environment.appDataDirectory,
    homeOverridden: Option.isSome(override),
  };
});
class UpstreamMigrationError extends Schema.TaggedError<UpstreamMigrationError>()(
  "UpstreamMigrationError",
  { cause: Schema.Defect() },
) {}
const failure = (cause: unknown) => new UpstreamMigrationError({ cause });
const mutex = Semaphore.makeUnsafe(1);
export const getUpstreamMigrationStatus = makeIpcMethod({
  channel: IpcChannels.GET_UPSTREAM_MIGRATION_STATUS_CHANNEL,
  payload: Schema.Void,
  result: UpstreamMigrationStatusSchema,
  handler: Effect.fn("desktop.upstreamMigration.status")(function* () {
    const input = yield* paths;
    return yield* Effect.try({
      try: () => Migration.getUpstreamMigrationStatus(input),
      catch: failure,
    });
  }),
});
export const completeUpstreamSetup = makeIpcMethod({
  channel: IpcChannels.COMPLETE_UPSTREAM_SETUP_CHANNEL,
  payload: CompleteUpstreamSetupInputSchema,
  result: CompleteUpstreamSetupResultSchema,
  handler: Effect.fn("desktop.upstreamMigration.complete")(function* (input) {
    const location = yield* paths;
    const lifecycle = yield* DesktopLifecycle;
    const backend = yield* (yield* DesktopBackendPool).primary;
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => Migration.assertMigrationAllowed(location, input.mode, input.allowOverwrite),
          catch: failure,
        });
        const connections =
          input.mode === "unified"
            ? yield* prepareMigrationConnections(
                location.upstreamPath,
                Option.getOrNull(yield* (yield* DesktopConnectionCatalogStore).get),
              )
            : undefined;
        const wasRunning = (yield* backend.snapshot).desiredRunning;
        yield* backend.stop();
        const result = yield* Effect.tryPromise({
          try: () =>
            Migration.completeUpstreamSetup(
              location,
              input.mode,
              input.allowOverwrite,
              connections,
            ),
          catch: failure,
        }).pipe(
          Effect.onError(() => (wasRunning ? backend.start.pipe(Effect.ignore) : Effect.void)),
        );
        yield* (yield* DesktopAppSettings).load;
        yield* lifecycle.relaunch("upstream-setup-completed");
        return result;
      }),
    );
  }),
});
