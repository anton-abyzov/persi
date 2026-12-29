import * as Schema from "effect/Schema";

/**
 * Settings > Machines > Storage's Reclaim view (increment 1767): per kind of data the app
 * keeps, what it holds, what the server would remove now without asking, and
 * the folders it keeps for a person to decide on. The server decides what is
 * safe each time; a client only names a category, or one offered folder.
 */
export const StorageReclaimCategoryKey = Schema.Literals([
  /** Chat worktree folders. */
  "worktrees",
  /** Dependency installs (`node_modules`) in kept chat worktrees. */
  "dependencies",
  /** Pre-update database copies (`backups/pre-*`). */
  "backups",
  /** Folders in the scratch folder. */
  "scratch",
]);
export type StorageReclaimCategoryKey = typeof StorageReclaimCategoryKey.Type;

/**
 * Kinds of data that are only ever offered (increment 2102): nothing in them
 * is removed by a rule, only one folder at a time when a person confirms. They
 * travel in `StorageReclaim.offerCategories`, apart from `categories`, so a
 * client from before them decodes the view and ignores them.
 */
export const StorageReclaimOfferCategoryKey = Schema.Literals([
  /** Chat folders under the managed worktree folders with no Git worktree left in them. */
  "leftover-worktrees",
  /** Unreal Engine `Intermediate` and `DerivedDataCache` folders beside a `.uproject` file. */
  "build-caches",
]);
export type StorageReclaimOfferCategoryKey = typeof StorageReclaimOfferCategoryKey.Type;

/** A folder kept for a person to decide on, with why it was not removed by itself. */
export const StorageReclaimOffer = Schema.Struct({
  path: Schema.String,
  /** The folder's name. */
  label: Schema.String,
  bytes: Schema.Number,
  /**
   * Machine-readable reasons, such as "media", "large", "git-work",
   * "check-failed", "open-chat", "no-worktree" or "slow-rebuild".
   */
  reasons: Schema.Array(Schema.String),
  /** The reasons in sentences a person reads. */
  detail: Schema.String,
});
export type StorageReclaimOffer = typeof StorageReclaimOffer.Type;

const categoryFields = {
  /** What the last app folder measurement counted for it; null when unmeasured or not measured apart. */
  heldBytes: Schema.NullOr(Schema.Number),
  /** What removing everything safe now would free; a lower bound. */
  safeBytes: Schema.Number,
  safeCount: Schema.Number,
  offered: Schema.Array(StorageReclaimOffer),
  /** A sentence a person reads: why a pass stopped, what was left, or why nothing is safe. */
  note: Schema.NullOr(Schema.String),
  /** False when this machine cannot do it at all (for example no backup pruner here). */
  available: Schema.Boolean,
};

export const StorageReclaimCategory = Schema.Struct({
  key: StorageReclaimCategoryKey,
  ...categoryFields,
});
export type StorageReclaimCategory = typeof StorageReclaimCategory.Type;

/** A kind of data that is only offered; `safeBytes` and `safeCount` are always 0. */
export const StorageReclaimOfferCategory = Schema.Struct({
  key: StorageReclaimOfferCategoryKey,
  ...categoryFields,
});
export type StorageReclaimOfferCategory = typeof StorageReclaimOfferCategory.Type;

export const StorageReclaim = Schema.Struct({
  checkedAt: Schema.String,
  categories: Schema.Array(StorageReclaimCategory),
  /** Absent from servers before increment 2102. */
  offerCategories: Schema.optionalKey(Schema.Array(StorageReclaimOfferCategory)),
});
export type StorageReclaim = typeof StorageReclaim.Type;

/** What a run may name: a category, or a kind of data that is only offered. */
export const StorageReclaimRunCategory = Schema.Union([
  StorageReclaimCategoryKey,
  StorageReclaimOfferCategoryKey,
]);
export type StorageReclaimRunCategory = typeof StorageReclaimRunCategory.Type;

/**
 * Removes what the server calls safe in one category now. `offeredPath` names
 * one offered folder; the server removes it only if it still lists and passes
 * its checks. An offer category without `offeredPath` removes nothing. A
 * client sends an offer category only to a server that listed it.
 */
export const StorageReclaimRunInput = Schema.Struct({
  category: StorageReclaimRunCategory,
  offeredPath: Schema.optional(Schema.String),
});
export type StorageReclaimRunInput = typeof StorageReclaimRunInput.Type;

export const StorageReclaimRunResult = Schema.Struct({
  removedCount: Schema.Number,
  /** Bytes freed; a lower bound, and an estimate for dependency installs. */
  removedBytes: Schema.Number,
  /** The view as it stands after the run. */
  reclaim: StorageReclaim,
});
export type StorageReclaimRunResult = typeof StorageReclaimRunResult.Type;
