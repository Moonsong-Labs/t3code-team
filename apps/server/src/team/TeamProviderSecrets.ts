import { TeamOperationError } from "@t3tools/contracts/team";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
const StoredTeamProviderSecret = Schema.Struct({ apiKey: Schema.optionalKey(Schema.String) });
type StoredTeamProviderSecret = typeof StoredTeamProviderSecret.Type;
const decodeStoredSecret = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredTeamProviderSecret),
);
const encodeStoredSecret = Schema.encodeSync(Schema.fromJsonString(StoredTeamProviderSecret));
export const inspectTeamProviderSecret = Effect.fn("TeamProviderSecrets.inspectSecret")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  secretKey: string,
): Effect.fn.Return<
  {
    readonly secret: StoredTeamProviderSecret | null;
    readonly needsCanonicalRewrite: boolean;
  },
  TeamOperationError
> {
  const raw = yield* secrets.get(secretKey).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("Could not read team provider credentials", { cause }),
    ),
    Effect.mapError(
      () =>
        new TeamOperationError({
          code: "internal",
          message: "Could not read team provider credentials from secret store.",
        }),
    ),
  );
  if (Option.isNone(raw)) return { secret: null, needsCanonicalRewrite: false };
  const rawText = decoder.decode(raw.value);
  const parsed = decodeStoredSecret(rawText);
  if (Option.isNone(parsed)) return { secret: null, needsCanonicalRewrite: false };
  const trimmedApiKey = parsed.value.apiKey?.trim();
  const needsCanonicalRewrite =
    trimmedApiKey !== undefined &&
    trimmedApiKey.length > 0 &&
    rawText !== encodeStoredSecret({ apiKey: trimmedApiKey });
  return { secret: parsed.value, needsCanonicalRewrite };
});

export const readTeamProviderSecret = Effect.fn("TeamProviderSecrets.readSecret")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  secretKey: string,
): Effect.fn.Return<StoredTeamProviderSecret | null, TeamOperationError> {
  const inspected = yield* inspectTeamProviderSecret(secrets, secretKey);
  return inspected.secret;
});

export const writeTeamProviderSecret = Effect.fn("TeamProviderSecrets.writeSecret")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  secretKey: string,
  payload: StoredTeamProviderSecret,
): Effect.fn.Return<void, TeamOperationError> {
  const bytes = encoder.encode(encodeStoredSecret(payload));
  yield* secrets.set(secretKey, bytes).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("Could not persist team provider credentials", { cause }),
    ),
    Effect.mapError(
      () =>
        new TeamOperationError({
          code: "internal",
          message: "Could not persist team provider credentials in secret store.",
        }),
    ),
  );
});

export const removeTeamProviderSecret = Effect.fn("TeamProviderSecrets.removeSecret")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
  secretKey: string,
): Effect.fn.Return<void, TeamOperationError> {
  yield* secrets.remove(secretKey).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("Could not remove team provider credentials", { cause }),
    ),
    Effect.mapError(
      () =>
        new TeamOperationError({
          code: "internal",
          message: "Could not remove team provider credentials from secret store.",
        }),
    ),
  );
});
