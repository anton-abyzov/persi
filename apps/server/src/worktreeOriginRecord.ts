/**
 * Writes a single worktree's owner record where Persi makes or keeps the
 * folder. A worktree set is skipped: its manifest already names each
 * member's repository. Never fails; a record that could not be written, one
 * that names another repository, or one `replace` swapped, is logged.
 *
 * @module worktreeOriginRecord
 */
import * as Effect from "effect/Effect";

import { writeWorktreeOrigin } from "./worktreeOrigin.ts";
import { readWorktreeSet } from "./worktreeSet.ts";

export type WorktreeOriginRecordOutcome = "written" | "replaced" | "refused" | "set" | "failed";

export const recordWorktreeOrigin = Effect.fn("worktreeOrigin.record")(function* (
  threadFolder: string,
  origin: { readonly repository: string; readonly branch: string; readonly baseRef?: string },
  /** `replace` only for a caller holding git's own answer (see writeWorktreeOrigin). */
  options?: { readonly replace?: boolean },
) {
  const outcome: WorktreeOriginRecordOutcome = yield* Effect.gen(function* () {
    const set = yield* readWorktreeSet(threadFolder);
    if (set !== null && set.members.length > 0) return "set" as const;
    return yield* writeWorktreeOrigin(threadFolder, origin, options);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("worktree owner record could not be written", {
        threadFolder,
        repository: origin.repository,
        cause,
      }).pipe(Effect.as("failed" as const)),
    ),
  );
  if (outcome === "refused")
    yield* Effect.logWarning("worktree owner record names another repository; it is kept", {
      threadFolder,
      repository: origin.repository,
    });
  if (outcome === "replaced")
    yield* Effect.logInfo("worktree owner record now names the repository git registered", {
      threadFolder,
      repository: origin.repository,
    });
  return outcome;
});
