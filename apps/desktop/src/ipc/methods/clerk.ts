import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopClerk from "../../app/DesktopClerk.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getHasPersistedClerkTokens = makeSyncIpcMethod({
  channel: IpcChannels.GET_HAS_PERSISTED_CLERK_TOKENS_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.clerk.hasPersistedTokens")(function* () {
    const clerk = yield* DesktopClerk.DesktopClerk;
    return yield* clerk.hasPersistedTokens;
  }),
});

export const enableClerkTokenPersistence = makeIpcMethod({
  channel: IpcChannels.ENABLE_CLERK_TOKEN_PERSISTENCE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clerk.enableTokenPersistence")(function* () {
    const clerk = yield* DesktopClerk.DesktopClerk;
    yield* clerk.enableTokenPersistence;
  }),
});
