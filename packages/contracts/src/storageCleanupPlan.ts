import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * What the storage cleanup would do with one folder right now, and why.
 * Settings > Machines > Storage shows this list before anything is removed; the sweep
 * itself decides with the same code, so the two never disagree.
 */
export const StorageCleanupItemKind = Schema.Literals([
  /** A chat's worktree folder (one repository, or a folder holding several). */
  "worktree",
  /** `tmp_pack_*` and `tmp_obj_*` files a stopped Git download left in an app-owned copy. */
  "interrupted-downloads",
]);
export type StorageCleanupItemKind = typeof StorageCleanupItemKind.Type;

/** Why a folder would be removed. */
export const StorageCleanupRemoveReason = Schema.Literals([
  /** Its pull request merged and the folder holds nothing else. */
  "merged",
  /** Its pull request closed and every commit is on the remote. */
  "closed",
  /** Its chats are resolved or archived and everything is committed and pushed. */
  "resolved",
  /** Its chat was deleted. */
  "deleted",
  /** Its chats are resolved or archived and nothing happened for the configured days. */
  "inactive",
  /** Its chats are resolved or archived and the branch has no commits of its own. */
  "unchanged",
  /** Leftover files of a stopped download; no work is in them. */
  "interrupted-downloads",
]);
export type StorageCleanupRemoveReason = typeof StorageCleanupRemoveReason.Type;

/** Why a folder stays. The first reason found; a folder can have more. */
export const StorageCleanupKeepReason = Schema.Literals([
  /** A chat using it is running, queued or waiting for an answer. */
  "running",
  /** A chat using it is still open and its work is not merged or closed. */
  "open",
  /** Its work finished too recently; it goes after the quiet period. */
  "recent",
  /** Files changed and not committed. */
  "changes",
  /** New files Git does not track. */
  "untracked",
  /** Commits that are on no remote. */
  "unpushed",
  /** A stash entry made on its branch. */
  "stash",
  /** Ignored files that cannot be rebuilt and are not media (they may be secrets or data). */
  "ignored-files",
  /** More ignored media than is copied to evidence automatically. */
  "media",
  /** A terminal, an agent session or a process works in it. */
  "in-use",
  /** Its Git registration is missing or points at another folder; nothing in it is trusted. */
  "broken-registration",
  /** Another repository or hidden tracked changes sit inside it. */
  "nested-work",
  /** No cleanup rule that is switched on covers it. */
  "no-rule",
  /** It could not be checked (Git, the host or the file system gave no answer). */
  "unknown",
]);
export type StorageCleanupKeepReason = typeof StorageCleanupKeepReason.Type;

export const StorageCleanupPlanItem = Schema.Struct({
  kind: StorageCleanupItemKind,
  /** The folder, absolute. */
  path: Schema.String,
  action: Schema.Literals(["remove", "keep"]),
  reason: Schema.Union([StorageCleanupRemoveReason, StorageCleanupKeepReason]),
  /** One short fact behind the reason: a file name, a branch, a chat title. Never a secret. */
  detail: Schema.NullOr(Schema.String),
  /**
   * Bytes on disk outside dependency installs, or null when it was not
   * measured. Dependency installs are left out: a package manager shares their
   * files with its store, so removing them returns far less than their size.
   */
  bytes: Schema.NullOr(Schema.Number),
  /**
   * For a kept chat worktree: the bytes on disk of dependency installs
   * (`node_modules`) an apply sweep would prune from it now. Files a package
   * store also hard-links are left out; a copy-on-write clone counts in full,
   * though its blocks may be shared. Absent when there are none or the size is
   * unknown; older servers never send it.
   */
  dependencyBytes: Schema.optional(Schema.Number),
  /** The chat that owns the folder, when one does. */
  threadId: Schema.NullOr(Schema.String),
  threadTitle: Schema.NullOr(Schema.String),
  /** How many chats record the folder, sub-chats included. */
  threadCount: Schema.Number,
});
export type StorageCleanupPlanItem = typeof StorageCleanupPlanItem.Type;

export const StorageCleanupPlan = Schema.Struct({
  checkedAt: Schema.String,
  items: Schema.Array(StorageCleanupPlanItem),
  /** Sum of `bytes` over the items that would be removed; a lower bound. */
  removableBytes: Schema.Number,
  /** False when a list was cut short or a size is missing, so the totals are lower bounds. */
  complete: Schema.Boolean,
  /**
   * Why the check could not run, in a sentence a person reads; absent when it
   * ran (or null). With it, an empty list means "unknown", never "nothing to remove".
   */
  failed: Schema.optional(Schema.NullOr(Schema.String)),
});
export type StorageCleanupPlan = typeof StorageCleanupPlan.Type;

/** How many days `StorageCleanupFreed` looks back. */
export const STORAGE_CLEANUP_FREED_DAYS = 30;

/**
 * Apparent bytes are what a disk usage walk counts, measured before removal:
 * copies that share disk space (APFS clones, hard links into a package store)
 * count in full, so the disk gained less. `unmeasured` items add nothing.
 */
export const StorageCleanupFreedRule = Schema.Struct({
  /** The rule that removed the items, such as "idle-dependencies". */
  rule: Schema.String,
  apparentBytes: Schema.Number,
  /** Items removed. */
  removed: Schema.Number,
  /** Of those, items whose size could not be measured. */
  unmeasured: Schema.Number,
});
export type StorageCleanupFreedRule = typeof StorageCleanupFreedRule.Type;

/** What every cleanup pass on this machine removed over the last `days` days. */
export const StorageCleanupFreed = Schema.Struct({
  days: Schema.Number,
  apparentBytes: Schema.Number,
  removed: Schema.Number,
  unmeasured: Schema.Number,
  /** The same totals per rule, largest first. */
  rules: Schema.Array(StorageCleanupFreedRule),
});
export type StorageCleanupFreed = typeof StorageCleanupFreed.Type;

/** A freed total this build cannot read drops itself, never what carries it. */
export const BestEffortStorageCleanupFreed = StorageCleanupFreed.pipe(
  Schema.catchDecoding(() => Effect.succeedNone),
  Schema.catchEncoding(() => Effect.succeedNone),
);

const isStorageCleanupFreed = Schema.is(StorageCleanupFreed);

/**
 * A freed total as clients receive it inside the app folder measurement: one
 * this build cannot read decodes as null and never fails. A catch on the field
 * itself does not hold there, because the measurement and the storage status
 * around it catch encoding too, and a failure here would then drop the whole
 * disk status (the low disk warning with it). Encoding passes the value through.
 */
export const ReceivedStorageCleanupFreed = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.NullOr(Schema.toType(StorageCleanupFreed)),
    SchemaTransformation.transform<StorageCleanupFreed | null, unknown>({
      decode: (value) => (isStorageCleanupFreed(value) ? value : null),
      encode: (value) => value,
    }),
  ),
);

/** What one "Clean up now" run did. */
export const StorageCleanupRunResult = Schema.Struct({
  /** Folders and leftover files removed, absolute paths. */
  removed: Schema.Array(Schema.String),
  /** Bytes the removed items held outside dependency installs; a lower bound. */
  removedBytes: Schema.Number,
  /** The plan as it stands after the run. */
  plan: StorageCleanupPlan,
  /** The 30-day freed total after this run was recorded; older servers never send it. */
  freed: Schema.optionalKey(BestEffortStorageCleanupFreed),
});
export type StorageCleanupRunResult = typeof StorageCleanupRunResult.Type;
