// @effect-diagnostics nodeBuiltinImport:off globalDate:off - the async variant lets a CLI record without an Effect runtime.
/**
 * What cleanup passes removed, kept as day buckets per rule in
 * `storage-cleanup-freed.json` in the state folder, so Settings > Machines >
 * Storage can show the total of the last 30 days. Sizes are apparent bytes: a
 * disk usage walk measured each item before it went, and copies that share
 * disk space count in full, so the disk gained less. Paths are never stored.
 *
 * Recording never fails its caller: an unreadable or corrupt file reads as
 * empty and a write error is logged. The Effect variant serializes its own
 * writes; the async variant is for a CLI, which runs while the server is idle.
 *
 * @module storageCleanupLedger
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  STORAGE_CLEANUP_FREED_DAYS,
  type StorageCleanupFreed,
  type StorageCleanupFreedRule,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { CleanupRemoval } from "./storageCleanupState.ts";

/** `storage-cleanup-freed.json` in the state folder; `storage-cleanup.json` stays as it is. */
export const STORAGE_CLEANUP_FREED_FILE = "storage-cleanup-freed.json";
/** Buckets older than this many days are dropped on the next write. */
export const STORAGE_CLEANUP_FREED_KEEP_DAYS = 35;
const DAY_MS = 86_400_000;
/**
 * A bucket dated after tomorrow was written by a clock that ran ahead: it is
 * not counted, or the total would claim removals that have not happened yet.
 * Tomorrow covers a small skew around midnight. Such a bucket stays on disk
 * up to the keep window ahead, so a clock that moves back for a while loses
 * no record; one further ahead is dropped on the next write.
 */
const FUTURE_DAYS_COUNTED = 1;
/** A rule name longer than this is cut: names come from code, never from a person. */
const RULE_MAX_LENGTH = 64;

const FreedBucket = Schema.Struct({
  /** UTC day, `YYYY-MM-DD`. */
  day: Schema.String,
  rule: Schema.String,
  apparentBytes: Schema.Number,
  removed: Schema.Number,
  unmeasured: Schema.Number,
});
type FreedBucket = typeof FreedBucket.Type;

const FreedLedger = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  buckets: Schema.Array(FreedBucket),
});
const decodeLedger = Schema.decodeUnknownOption(Schema.fromJsonString(FreedLedger));
const encodeLedger = Schema.encodeSync(Schema.fromJsonString(FreedLedger));

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const countOf = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const ruleName = (rule: string) => rule.trim().slice(0, RULE_MAX_LENGTH) || "unknown";

/**
 * The buckets in `text`. Anything unreadable reads as no buckets, and a bucket
 * with a bad day or negative counts is skipped, never repaired into a number.
 */
export function parseFreedBuckets(text: string | null): ReadonlyArray<FreedBucket> {
  if (text === null) return [];
  return Option.match(decodeLedger(text), {
    onNone: () => [],
    onSome: (ledger) =>
      ledger.buckets.filter(
        (bucket) =>
          DAY_PATTERN.test(bucket.day) &&
          [bucket.apparentBytes, bucket.removed, bucket.unmeasured].every(
            (value) => Number.isFinite(value) && value >= 0,
          ),
      ),
  });
}

/** `buckets` with `removals` added under the day of `now`, without buckets outside the keep window. */
export function addFreedRemovals(
  buckets: ReadonlyArray<FreedBucket>,
  removals: ReadonlyArray<CleanupRemoval>,
  now: number,
): ReadonlyArray<FreedBucket> {
  const oldestKept = utcDay(now - (STORAGE_CLEANUP_FREED_KEEP_DAYS - 1) * DAY_MS);
  const newestKept = utcDay(now + STORAGE_CLEANUP_FREED_KEEP_DAYS * DAY_MS);
  const today = utcDay(now);
  const byKey = new Map<string, FreedBucket>();
  for (const bucket of buckets) {
    if (bucket.day < oldestKept || bucket.day > newestKept) continue;
    byKey.set(`${bucket.day}\u0000${bucket.rule}`, bucket);
  }
  for (const removal of removals) {
    const rule = ruleName(removal.rule);
    const key = `${today}\u0000${rule}`;
    const before = byKey.get(key) ?? {
      day: today,
      rule,
      apparentBytes: 0,
      removed: 0,
      unmeasured: 0,
    };
    // A negative or non-finite size is no measurement at all.
    const measured =
      removal.apparentBytes !== null &&
      Number.isFinite(removal.apparentBytes) &&
      removal.apparentBytes >= 0;
    byKey.set(key, {
      ...before,
      apparentBytes: before.apparentBytes + (measured ? countOf(removal.apparentBytes ?? 0) : 0),
      removed: before.removed + 1,
      unmeasured: before.unmeasured + (measured ? 0 : 1),
    });
  }
  return [...byKey.values()].toSorted(
    (left, right) => left.day.localeCompare(right.day) || left.rule.localeCompare(right.rule),
  );
}

/** The totals of the last 30 days, today (and a day of clock skew ahead) included, overall and per rule (largest first). */
export function summarizeFreed(
  buckets: ReadonlyArray<FreedBucket>,
  now: number,
): StorageCleanupFreed {
  const oldestCounted = utcDay(now - (STORAGE_CLEANUP_FREED_DAYS - 1) * DAY_MS);
  const newestCounted = utcDay(now + FUTURE_DAYS_COUNTED * DAY_MS);
  const rules = new Map<string, StorageCleanupFreedRule>();
  for (const bucket of buckets) {
    if (bucket.day < oldestCounted || bucket.day > newestCounted) continue;
    const before = rules.get(bucket.rule) ?? {
      rule: bucket.rule,
      apparentBytes: 0,
      removed: 0,
      unmeasured: 0,
    };
    rules.set(bucket.rule, {
      rule: bucket.rule,
      apparentBytes: before.apparentBytes + bucket.apparentBytes,
      removed: before.removed + bucket.removed,
      unmeasured: before.unmeasured + bucket.unmeasured,
    });
  }
  const perRule = [...rules.values()].toSorted(
    (left, right) =>
      right.apparentBytes - left.apparentBytes || left.rule.localeCompare(right.rule),
  );
  return {
    days: STORAGE_CLEANUP_FREED_DAYS,
    apparentBytes: perRule.reduce((total, rule) => total + rule.apparentBytes, 0),
    removed: perRule.reduce((total, rule) => total + rule.removed, 0),
    unmeasured: perRule.reduce((total, rule) => total + rule.unmeasured, 0),
    rules: perRule,
  };
}

/**
 * Removals for items whose known size is not their apparent size, such as a
 * finished worktree measured without its dependency installs. They count as
 * unmeasured, so the page says "at least" rather than a total that looks exact.
 */
export function removalsWithoutApparentSize(
  rule: string,
  paths: ReadonlyArray<string>,
): ReadonlyArray<CleanupRemoval> {
  return paths.map((path) => ({ rule, path, apparentBytes: null }));
}

const encodeBuckets = (buckets: ReadonlyArray<FreedBucket>) =>
  encodeLedger({ schemaVersion: 1, buckets: [...buckets] });

/** The log line of one record call; it says the bytes are apparent. */
export function recordLogMessage(removals: ReadonlyArray<CleanupRemoval>): string {
  const measured = removals.filter(
    (removal) =>
      removal.apparentBytes !== null &&
      Number.isFinite(removal.apparentBytes) &&
      removal.apparentBytes >= 0,
  );
  const bytes = measured.reduce((total, removal) => total + countOf(removal.apparentBytes ?? 0), 0);
  const unmeasured = removals.length - measured.length;
  return `storage cleanup removed ${removals.length} items, ${bytes} apparent bytes (copies that share disk space count in full, so the disk gained less)${unmeasured === 0 ? "" : `; ${unmeasured} unmeasured`}`;
}

const ruleCounts = (removals: ReadonlyArray<CleanupRemoval>) => {
  const counts: Record<string, number> = {};
  for (const removal of removals) {
    const rule = ruleName(removal.rule);
    counts[rule] = (counts[rule] ?? 0) + 1;
  }
  return counts;
};

export interface StorageCleanupLedger {
  /** Adds what a pass removed. Never fails: a write error is logged and the record is lost. */
  readonly record: (removals: ReadonlyArray<CleanupRemoval>, now: number) => Effect.Effect<void>;
  /** The last 30 days at `now`. An unreadable or corrupt file reads as nothing removed. */
  readonly freed: (now: number) => Effect.Effect<StorageCleanupFreed>;
}

/** The ledger in `stateDir`. One instance per server: it serializes its own writes. */
export const makeStorageCleanupLedger = (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly stateDir: string;
}): Effect.Effect<StorageCleanupLedger> =>
  Effect.gen(function* () {
    const { fs, path, stateDir } = input;
    const filePath = path.join(stateDir, STORAGE_CLEANUP_FREED_FILE);
    const lock = yield* Semaphore.make(1);
    const read = fs.readFileString(filePath).pipe(
      Effect.map(parseFreedBuckets),
      Effect.orElseSucceed((): ReadonlyArray<FreedBucket> => []),
    );
    const record = (removals: ReadonlyArray<CleanupRemoval>, now: number) =>
      removals.length === 0
        ? Effect.void
        : Effect.gen(function* () {
            yield* Effect.logInfo(recordLogMessage(removals)).pipe(
              Effect.annotateLogs({ rules: ruleCounts(removals) }),
            );
            const next = addFreedRemovals(yield* read, removals, now);
            const temporary = `${filePath}.tmp`;
            yield* fs.makeDirectory(stateDir, { recursive: true });
            yield* fs.writeFileString(temporary, encodeBuckets(next));
            yield* fs.rename(temporary, filePath);
          }).pipe(
            lock.withPermits(1),
            Effect.catch((error) =>
              Effect.logWarning("storage cleanup freed record write failed", { error }),
            ),
          );
    const freed = (now: number) => read.pipe(Effect.map((buckets) => summarizeFreed(buckets, now)));
    return { record, freed };
  });

/** `record` without an Effect runtime, for a CLI. Never throws; a failure goes to `warn`. */
export async function recordStorageCleanupFreed(input: {
  readonly stateDir: string;
  readonly removals: ReadonlyArray<CleanupRemoval>;
  readonly now: number;
  readonly warn?: (message: string) => void;
}): Promise<void> {
  if (input.removals.length === 0) return;
  const filePath = NodePath.join(input.stateDir, STORAGE_CLEANUP_FREED_FILE);
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    const text = await NodeFSP.readFile(filePath, "utf8").catch(() => null);
    const next = addFreedRemovals(parseFreedBuckets(text), input.removals, input.now);
    await NodeFSP.mkdir(input.stateDir, { recursive: true });
    await NodeFSP.writeFile(temporary, encodeBuckets(next), "utf8");
    await NodeFSP.rename(temporary, filePath);
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    input.warn?.(`storage cleanup freed record write failed: ${String(error)}`);
  }
}

/** `freed` without an Effect runtime, for a CLI. */
export async function readStorageCleanupFreed(input: {
  readonly stateDir: string;
  readonly now: number;
}): Promise<StorageCleanupFreed> {
  const text = await NodeFSP.readFile(
    NodePath.join(input.stateDir, STORAGE_CLEANUP_FREED_FILE),
    "utf8",
  ).catch(() => null);
  return summarizeFreed(parseFreedBuckets(text), input.now);
}
