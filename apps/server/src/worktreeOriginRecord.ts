/**
 * Writes a single worktree's owner record where Persi makes or keeps the
 * folder. A worktree set is skipped: its manifest already names each
 * member's repository. Never fails; a record that could not be written, one
 * that names another repository, or one `replace` swapped, is logged.
 *
 * @module worktreeOriginRecord
 */
import * as Effect from "effect/Effect";

import { readWorktreeOrigin, sameFolder, writeWorktreeOrigin } from "./worktreeOrigin.ts";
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

/**
 * Makes sure the folder's owner record names `origin.repository`, the one
 * git registered the worktree with, before the folder is removed. True when
 * the record names it (written now, or already there when a write fails);
 * false otherwise, so the caller keeps the folder: a stale record naming
 * another clone would send the next restore there.
 */
export const keepWorktreeOwnerRecord = Effect.fn("worktreeOrigin.keep")(function* (
  threadFolder: string,
  origin: { readonly repository: string; readonly branch: string },
) {
  const outcome = yield* recordWorktreeOrigin(threadFolder, origin, { replace: true });
  if (outcome !== "failed" && outcome !== "refused") return true;
  const existing = yield* readWorktreeOrigin(threadFolder);
  return existing !== null && (yield* sameFolder(existing.repository, origin.repository));
});
