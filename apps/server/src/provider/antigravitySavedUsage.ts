/**
 * The last quota reading of an Antigravity sign-in, kept across restarts.
 *
 * Quota is read only by a disposable agent, so a restarted server would show
 * none until something asked again. The reading is stored in the profile under
 * the one-way hash of the sign-in it was read for, and given back only to that
 * same sign-in: another account, or one that cannot be named, gets nothing and
 * is read fresh. The sign-in method and project are part of the name, since one
 * sign-in can reach a personal plan and a project's. The file holds percentages
 * and reset times, never a credential.
 */
import { ServerProviderUsageLimits } from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_FILE_BYTES = 262_144;
/** The longest window is a week: an older reading describes none that is still open. */
export const ANTIGRAVITY_SAVED_USAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

const Stored = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, usageLimits: ServerProviderUsageLimits }),
);
const decodeStored = Schema.decodeUnknownOption(Stored);
const encodeStored = Schema.encodeSync(Stored);

/** Names a sign-in as used by one method and project. No part of it is a credential. */
export const antigravitySavedUsageKey = (signInHash: string, method: ReadonlyArray<string>) =>
  [signInHash, ...method.map((part) => encodeURIComponent(part))].join("|");

export interface AntigravitySavedUsage {
  /** The name of the sign-in in use now, or undefined when it cannot be named. */
  readonly signInKey: Effect.Effect<string | undefined>;
  /** The reading saved for the sign-in in use now, with the time it was read. */
  readonly read: Effect.Effect<
    { readonly key: string; readonly limits: ServerProviderUsageLimits } | undefined
  >;
  /** Keeps a reading taken while `key` was the sign-in, if it still is. */
  readonly write: (
    key: string | undefined,
    limits: ServerProviderUsageLimits,
  ) => Effect.Effect<void>;
}

export const makeAntigravitySavedUsage = Effect.fn("makeAntigravitySavedUsage")(function* (input: {
  readonly path: string;
  readonly signInKey: Effect.Effect<string | undefined>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;

  const read = Effect.gen(function* () {
    const key = yield* input.signInKey;
    if (!key) return undefined;
    const info = yield* fileSystem.stat(input.path);
    if (Number(info.size) > MAX_FILE_BYTES) return undefined;
    const stored = decodeStored(yield* fileSystem.readFileString(input.path));
    if (Option.isNone(stored) || stored.value.key !== key) return undefined;
    const limits = stored.value.usageLimits;
    if (limits.windows.length === 0) return undefined;
    const readAt = Date.parse(limits.checkedAt);
    const now = yield* Clock.currentTimeMillis;
    if (
      !Number.isFinite(readAt) ||
      readAt > now ||
      now - readAt > ANTIGRAVITY_SAVED_USAGE_MAX_AGE_MS
    ) {
      return undefined;
    }
    // The sign-in may have changed while the file was read.
    return (yield* input.signInKey) === key ? { key, limits } : undefined;
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));

  const write: AntigravitySavedUsage["write"] = (key, limits) =>
    Effect.gen(function* () {
      if (!key || limits.windows.length === 0) return;
      if ((yield* input.signInKey) !== key) return;
      yield* fileSystem.writeFileString(
        input.path,
        `${encodeStored({ key, usageLimits: limits })}\n`,
        { mode: 0o600 },
      );
    }).pipe(Effect.ignoreCause);

  return { signInKey: input.signInKey, read, write } satisfies AntigravitySavedUsage;
});
