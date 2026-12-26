import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import type { TeamMemberId } from "@t3tools/contracts/team";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

const prefix = "/t3-team/secrets/files/";
const reference = /\/t3-team\/secrets\/files\/[0-9a-f]{32}\b/g;
const lifetime = 24 * 60 * 60 * 1000;
type Owner = { readonly memberId: TeamMemberId; readonly threadId: ThreadId };
type Turn = Owner & { readonly runId: RunId; readonly nodeId: NodeId };
type Pending = Owner & { readonly value: Redacted.Redacted<string>; readonly expires: number };

export const hasTeamPastedSecret = (text: string) =>
  text.includes(prefix) && text.search(reference) !== -1;

export class TeamPastedSecrets extends Context.Service<
  TeamPastedSecrets,
  {
    readonly bindTurn: (
      turn: Turn,
      directory: Effect.Effect<string | null>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly onTurnClose: (
      threadId: ThreadId,
      runId: RunId,
      nodeId: NodeId,
      cleanup: Effect.Effect<void>,
    ) => Effect.Effect<void, SecretRequestError>;
    readonly directoryFor: (turn: Turn) => Effect.Effect<string, SecretRequestError>;
    readonly stage: (
      input: Owner & { readonly value: string },
    ) => Effect.Effect<string, SecretRequestError>;
    readonly deliver: (
      input: Turn & { readonly text: string },
    ) => Effect.Effect<(text: string) => string, SecretRequestError>;
  }
>()("t3/team/TeamPastedSecrets") {}

export const layer = Layer.effect(
  TeamPastedSecrets,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const turns = new Map<
      RunId,
      Turn & { directory: Effect.Effect<string, SecretRequestError>; files: Scope.Scope }
    >();
    const bindTurn = Effect.fn("TeamPastedSecrets.bindTurn")(function* (
      turn: Turn,
      resolve: Effect.Effect<string | null>,
    ) {
      // Revoke the binding before filesystem cleanup, even when the directory was created lazily.
      const files = yield* Scope.make();
      const directory = yield* Effect.cached(
        Effect.gen(function* () {
          const parent = yield* resolve;
          if (!parent) return yield* new SecretRequestError({ reason: "ref_unavailable" });
          return yield* Effect.acquireRelease(
            fs.makeTempDirectory({ directory: parent, prefix: "turn-" }),
            (dir) =>
              fs.remove(dir, { recursive: true, force: true }).pipe(
                Effect.retry({ times: 3, schedule: Schedule.spaced("25 millis") }),
                Effect.catch(() =>
                  Effect.logError("Failed to remove private turn files", { runId: turn.runId }),
                ),
              ),
          ).pipe(
            Scope.provide(files),
            Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
          );
        }),
      );
      const entry = {
        ...turn,
        files,
        directory: Effect.gen(function* () {
          const dir = yield* directory;
          if ((yield* resolve) !== path.dirname(dir))
            return yield* new SecretRequestError({ reason: "ref_unavailable" });
          return dir;
        }),
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          turns.set(turn.runId, entry);
        }),
        () =>
          Effect.gen(function* () {
            if (turns.get(turn.runId) === entry) turns.delete(turn.runId);
            yield* Scope.close(files, Exit.void);
          }),
      );
    });
    const onTurnClose: TeamPastedSecrets["Service"]["onTurnClose"] = Effect.fn(
      "TeamPastedSecrets.onTurnClose",
    )(function* (threadId, runId, nodeId, cleanup) {
      const entry = turns.get(runId);
      if (!entry || entry.threadId !== threadId || entry.nodeId !== nodeId)
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      yield* Scope.addFinalizer(entry.files, cleanup);
      if (turns.get(runId) !== entry)
        return yield* new SecretRequestError({ reason: "agent_stopped" });
    });
    const directoryFor = Effect.fn("TeamPastedSecrets.directoryFor")(function* (turn: Turn) {
      const entry = turns.get(turn.runId);
      if (
        !entry ||
        entry.memberId !== turn.memberId ||
        entry.threadId !== turn.threadId ||
        entry.nodeId !== turn.nodeId
      )
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      const directory = yield* entry.directory;
      if (turns.get(turn.runId) !== entry)
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      return directory;
    });
    // Drafts have no thread ACL yet. Keep only a non-redeemable placeholder in the transcript.
    const pending = new Map<string, Pending>();
    const sweep = Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        for (const [key, entry] of pending) if (entry.expires <= now) pending.delete(key);
      }),
    );
    yield* sweep.pipe(Effect.repeat({ schedule: Schedule.spaced("1 hour") }), Effect.forkScoped);
    const stage = Effect.fn("TeamPastedSecrets.stage")(function* ({
      threadId,
      memberId,
      value,
    }: Owner & { readonly value: string }) {
      const key = prefix + (yield* random.uuidV4().pipe(Effect.orDie)).replaceAll("-", "");
      const now = yield* Clock.currentTimeMillis;
      yield* sweep;
      if (
        pending.size >= 4096 ||
        [...pending.values()].filter((item) => item.memberId === memberId).length >= 128
      )
        return yield* new SecretRequestError({ reason: "store_failed" });
      pending.set(key, {
        threadId,
        memberId,
        value: Redacted.make(value),
        expires: now + lifetime,
      });
      return key;
    });
    const deliver: TeamPastedSecrets["Service"]["deliver"] = Effect.fn("TeamPastedSecrets.deliver")(
      function* (input) {
        const directory = yield* directoryFor(input);
        const keys = new Set(input.text.match(reference));
        const now = yield* Clock.currentTimeMillis;
        const values = new Map<string, Pending>();
        // Validate the entire batch and claim it without yielding, even when two starts race.
        for (const key of keys) {
          const entry = pending.get(key);
          if (
            !entry ||
            entry.expires <= now ||
            entry.threadId !== input.threadId ||
            entry.memberId !== input.memberId
          )
            return yield* new SecretRequestError({ reason: "ref_unavailable" });
          values.set(key, entry);
        }
        for (const key of keys) pending.delete(key);
        const paths = new Map<string, string>();
        for (const [key, entry] of values) {
          const file = path.join(directory, String(paths.size));
          yield* fs
            .writeFileString(file, Redacted.value(entry.value), { mode: 0o600, flag: "wx" })
            .pipe(
              Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
            );
          if ((yield* directoryFor(input)) !== directory)
            return yield* new SecretRequestError({ reason: "ref_unavailable" });
          paths.set(key, file);
        }
        return (text: string) => text.replace(reference, (key) => paths.get(key) ?? key);
      },
    );
    return TeamPastedSecrets.of({ stage, deliver, bindTurn, directoryFor, onTurnClose });
  }),
);
