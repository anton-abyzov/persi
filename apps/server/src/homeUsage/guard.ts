/**
 * The home folder guard storage cleanup runs: every six hours at most, never
 * before startup settles (cleanup's own startup delay), it measures the app's
 * home folder in a worker thread, keeps the result in `home-usage.json` beside
 * the database (never in it), attaches it to the storage status clients get,
 * logs a warning when the folder passes the size in settings or a part grows
 * abnormally, and runs the scratch folder retention from the same walk, once
 * per scratch root of the home (`<home>/scratch` and each machine's
 * `<home>/<machine>/scratch`, see `scratchRoots.ts`), each root its own walk
 * part. In a machine root it removes no folder: every old folder there is
 * offered, as it may be the only copy of scripts or notes (the CLI's
 * `--delete` keeps them too). Old scratch folders it keeps for a person to
 * decide on, from every root, are recorded in
 * `scratch-offers.json` beside the usage file; `removeOffered` removes one of
 * them on request. With another instance of the app in the same folder (its
 * chats are in its own database), it measures but removes and offers nothing.
 *
 * @module homeUsage/guard
 */
import {
  formatStorageFreeSpace,
  StorageHomeUsage,
  type ServerSettings,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  HOME_USAGE_DEADLINE_MS,
  HOME_USAGE_MAX_ENTRIES,
  homeUsageDue,
  homeUsageLayout,
  homeUsageLevel,
  homeUsageReport,
  measureTree,
  withOldAppVersions,
} from "./measure.ts";
import { oldRuntimeVersionDirsSync } from "../cloud/runtimeVersionRetention.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  inspectScratchFolder,
  inspectScratchFolderForRemoval,
  machineScratchOfferDetail,
  readScratchOffers,
  removeOfferedScratch,
  scratchOwnFilesNow,
  type ScratchOffersRead,
  writeScratchOffers,
} from "./scratchOffers.ts";
import type { CleanupRemoval } from "../storageCleanupState.ts";
import { runScratchRetention, type ScratchPassReport } from "./scratchRetention.ts";
import {
  borrowerHomes,
  SCRATCH_PART_KEY,
  scratchBorrowCheck,
  scratchRootCheck,
  scratchRootMachine,
  scratchRootsOf,
  type ScratchRoot,
  withScratchRoots,
} from "./scratchRoots.ts";
import type { WalkChild } from "./walkTree.ts";

/** `home-usage.json` in the state folder: the last measurement. */
export const HOME_USAGE_STATE_FILE = "home-usage.json";

const HomeUsageState = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  usage: StorageHomeUsage,
  /**
   * The walk parts the `scratch` part was summed from. Absent in files from
   * before machine roots joined it, which read as the primary root alone.
   */
  scratchRoots: Schema.optional(Schema.Array(Schema.String)),
});
const decodeHomeUsageState = Schema.decodeUnknownOption(Schema.fromJsonString(HomeUsageState));
const encodeHomeUsageState = Schema.encodeSync(Schema.fromJsonString(HomeUsageState));

/** Why an offered folder stays while another instance shares the folder. */
const OTHER_INSTANCE_REFUSAL = "another copy of the app keeps its chats in this folder";

const sameKeys = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && [...right].toSorted().every((key, index) => key === left[index]);

/** One line for logs: "172 GB: worktrees 102 GB, database 23 GB, ...". */
export function describeHomeUsage(usage: StorageHomeUsage): string {
  const parts = usage.parts
    .map((part) => `${part.key} ${formatStorageFreeSpace(part.bytes)}`)
    .join(", ");
  return `${formatStorageFreeSpace(usage.totalBytes)}: ${parts}; ${usage.worktreeCount} worktrees`;
}

/** `usage` under a new warning size, or `usage` itself when the size is unchanged. */
export function withWarningSize(
  usage: StorageHomeUsage,
  warnAboveGb: number | null,
): StorageHomeUsage {
  const warnAboveBytes = warnAboveGb === null ? null : warnAboveGb * 1e9;
  if (usage.warnAboveBytes === warnAboveBytes) return usage;
  const grown = usage.parts.filter((part) => part.grewBytes !== undefined).length;
  return {
    ...usage,
    warnAboveBytes,
    level: homeUsageLevel(usage.totalBytes, warnAboveBytes, grown),
  };
}

export const makeHomeUsageGuard = <E>(input: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly logsDir: string;
  readonly foldCase: boolean;
  readonly publish: (usage: StorageHomeUsage) => Effect.Effect<void>;
  readonly processCwds: Effect.Effect<ReadonlyArray<string> | null>;
  /** The orphan-worktree sweep's ownership check. */
  readonly isOwned: (path: string) => Effect.Effect<boolean, E>;
  /**
   * The database of another instance sharing the base folder, or null. Its
   * scratch folders look unowned here, so none is removed or offered then.
   */
  readonly anotherInstance: Effect.Effect<string | null>;
  /** Takes the workspace lease on one path (the lease the sweeps and turn starts take). */
  readonly guardRemoval: <A, E2>(
    path: string,
    effect: Effect.Effect<A, E2>,
  ) => Effect.Effect<A, E2>;
  /** Overrides the user's home folder the layout must stay inside (tests). */
  readonly userHome?: string;
  /** Receives every folder the automatic retention removed (rule "scratch"), after each pass. */
  readonly recordRemovals?: (
    removals: ReadonlyArray<CleanupRemoval>,
    now: number,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const statePath = path.join(input.stateDir, HOME_USAGE_STATE_FILE);
    const layout = homeUsageLayout(input);
    let last: StorageHomeUsage | null | undefined;
    /** The scratch roots `last` was measured over, as walk part keys. */
    let lastScratchKeys: ReadonlyArray<string> = [SCRATCH_PART_KEY];
    // One writer of the offers file at a time: the pass or a removal on request.
    const offersLock = yield* Semaphore.make(1);

    const readLast = Effect.gen(function* () {
      if (last !== undefined) return last;
      const state = yield* fs.readFileString(statePath).pipe(
        Effect.map((text) => Option.getOrNull(decodeHomeUsageState(text))),
        Effect.orElseSucceed(() => null),
      );
      last = state?.usage ?? null;
      lastScratchKeys = state?.scratchRoots ?? [SCRATCH_PART_KEY];
      return last;
    });

    const write = (usage: StorageHomeUsage) =>
      Effect.gen(function* () {
        const temporary = `${statePath}.tmp`;
        yield* fs.writeFileString(
          temporary,
          encodeHomeUsageState({ schemaVersion: 1, usage, scratchRoots: lastScratchKeys }),
        );
        yield* fs.rename(temporary, statePath);
      }).pipe(
        // Unrecorded, the next start measures again sooner: slower, never unsafe.
        Effect.catch((error) => Effect.logWarning("home usage state write failed", { error })),
      );

    /** Shows the last measurement again after a restart, without walking. */
    const restore = Effect.gen(function* () {
      const usage = yield* readLast;
      if (usage !== null) yield* input.publish(usage);
    });

    const run = Effect.fn("HomeUsageGuard.run")(function* (settings: ServerSettings, now: number) {
      if (layout === null) return;
      const previous = yield* readLast;
      const lastAt = previous === null ? null : Date.parse(previous.checkedAt);
      if (!homeUsageDue(lastAt, now)) {
        // A new warning size applies to the last measurement right away.
        if (previous !== null) {
          const changed = withWarningSize(previous, settings.storageCleanup.homeSizeWarningGb);
          if (changed !== previous) {
            last = changed;
            yield* write(changed);
            yield* input.publish(changed);
          }
        }
        return;
      }
      const { roots, skipped } = yield* scratchRootsOf(input.baseDir);
      for (const entry of skipped)
        yield* Effect.logInfo("scratch retention skipped a scratch folder", entry);
      const walk = yield* measureTree({
        root: layout.root,
        parts: withOldAppVersions(
          withScratchRoots(layout.parts, roots),
          oldRuntimeVersionDirsSync(input.baseDir),
        ),
        maxEntries: HOME_USAGE_MAX_ENTRIES,
        deadlineMs: HOME_USAGE_DEADLINE_MS,
      });
      const scratchKeys = roots.map((root) => root.key).toSorted();
      const usage = homeUsageReport({
        root: layout.root,
        walk,
        warnAboveGb: settings.storageCleanup.homeSizeWarningGb,
        previous,
        // A root that joined or left the part is no growth: compare it next time.
        noGrowthParts: sameKeys(scratchKeys, lastScratchKeys) ? [] : [SCRATCH_PART_KEY],
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      });
      last = usage;
      lastScratchKeys = scratchKeys;
      yield* write(usage);
      yield* input.publish(usage);
      const annotations = {
        level: usage.level,
        totalBytes: usage.totalBytes,
        worktreeCount: usage.worktreeCount,
        complete: usage.complete,
        entries: walk.entries,
        otherDevice: walk.otherDevice,
        unreadable: walk.unreadable,
      };
      yield* usage.level === "ok"
        ? Effect.logInfo(`app folder measured: ${describeHomeUsage(usage)}`).pipe(
            Effect.annotateLogs(annotations),
          )
        : Effect.logWarning(
            `app folder is ${usage.level === "large" ? "over its size warning" : "growing fast"}: ${describeHomeUsage(usage)}`,
          ).pipe(Effect.annotateLogs(annotations));

      const otherInstance = yield* input.anotherInstance;
      if (otherInstance !== null) {
        yield* Effect.logInfo("scratch retention skipped: another instance uses this folder", {
          database: otherInstance,
        });
        return;
      }
      yield* offersLock.withPermits(1)(scratchPass(walk.parts, roots, settings, now));
    });

    const homes = borrowerHomes(input.baseDir);
    /**
     * The keep rules for a folder in `root`: a checks copy reading Git objects
     * from it, and, in a machine root, the root still being one (no install,
     * link or volume change since discovery).
     */
    const keepReason = (root: ScratchRoot) => (folder: string) =>
      Effect.gen(function* () {
        const borrowed = yield* scratchBorrowCheck(homes, input.foldCase, folder);
        if (borrowed !== null || root.primary) return borrowed;
        return yield* scratchRootCheck(input.baseDir, root.path);
      });

    const measureChildren = (scratchReal: string, names: ReadonlyArray<string>) =>
      measureTree({
        root: scratchReal,
        parts: [{ key: "scratch", paths: [scratchReal], children: true, onlyChildren: names }],
        maxEntries: HOME_USAGE_MAX_ENTRIES,
        deadlineMs: HOME_USAGE_DEADLINE_MS,
        measureRest: false,
      }).pipe(Effect.map((result): ReadonlyArray<WalkChild> => result.parts[0]?.children ?? []));

    const removeFolder = (folder: string) => fs.remove(folder, { recursive: true });

    /**
     * Holds the lease on every spelling of `folder` (real and configured, in a
     * stable order) around `effect`: the last checks and the removal.
     */
    const leaseScratch =
      (roots: ReadonlyArray<string>) =>
      <A, E2>(folder: string, effect: Effect.Effect<A, E2>): Effect.Effect<A, E2> =>
        [...new Set([folder, ...roots.map((root) => path.join(root, path.basename(folder)))])]
          .toSorted()
          .reduceRight((inner, key) => input.guardRemoval(key, inner), effect);

    /**
     * The retention once per scratch root, each with the children of its own
     * walk part and its own spellings (`spellings()` treats a root's
     * spellings as one folder), and the offers of every root in one file.
     */
    const scratchPass = (
      parts: ReadonlyArray<{ readonly key: string; readonly children?: ReadonlyArray<WalkChild> }>,
      roots: ReadonlyArray<ScratchRoot>,
      settings: ServerSettings,
      now: number,
    ) =>
      Effect.gen(function* () {
        const offers: Array<ScratchOffersRead["offers"][number]> = [];
        const removals: Array<CleanupRemoval> = [];
        let evaluated = true;
        for (const root of roots) {
          const children = parts.find((part) => part.key === root.key)?.children ?? [];
          // An empty root has nothing to decide: evaluated, with no offers.
          if (children.length === 0) continue;
          const report: ScratchPassReport = { evaluated: false, offers: [] };
          // Only a primary root outside any machine folder loses whole
          // folders. Every other root's are offered, the primary one too
          // when it really sits in a machine folder (`<home>/m5/scratch`).
          const removesFolders = root.primary && scratchRootMachine(root) === null;
          const removed = yield* runScratchRetention({
            scratchRoots: root.spellings,
            children,
            afterDays: settings.storageCleanup.scratchAfterDays,
            // The sweep's time: later changes read as "in the future" and keep the folder.
            now: Effect.succeed(now),
            foldCase: input.foldCase,
            join: path.join,
            processCwds: input.processCwds,
            measureChildren: (names) => measureChildren(root.path, names),
            isOwned: input.isOwned,
            remove: removeFolder,
            lease: leaseScratch(root.spellings),
            realPath: (folder) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => null)),
            // Where folders go, any file of the folder's own keeps it; elsewhere
            // every old folder is offered anyway.
            inspect: (folder) =>
              removesFolders
                ? inspectScratchFolderForRemoval(git, folder)
                : inspectScratchFolder(git, folder),
            keepReason: keepReason(root),
            offerOnly: removesFolders ? null : machineScratchOfferDetail(scratchRootMachine(root)),
            ...(removesFolders ? { ownFilesNow: scratchOwnFilesNow } : {}),
            report,
          });
          evaluated &&= report.evaluated;
          offers.push(...report.offers);
          for (const entry of removed)
            removals.push({ rule: "scratch", path: entry.path, apparentBytes: entry.bytes });
        }
        if (removals.length > 0) {
          yield* Effect.logInfo("storage cleanup removed old scratch folders", {
            folders: removals.length,
            bytes: removals.reduce((sum, entry) => sum + (entry.apparentBytes ?? 0), 0),
          });
          if (input.recordRemovals !== undefined) yield* input.recordRemovals(removals, now);
        }
        // A pass that stopped early leaves the last offers; each is checked again on removal.
        if (!evaluated) return;
        yield* writeScratchOffers(input.stateDir, {
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          offers,
        }).pipe(
          // Unrecorded, the offers show after the next pass: nothing is removed meanwhile.
          Effect.catch((error) => Effect.logWarning("scratch offers write failed", { error })),
        );
      });

    /** Old scratch folders kept for a person to decide on. */
    const scratchOffers: Effect.Effect<ScratchOffersRead> = readScratchOffers(input.stateDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    /**
     * Removes one offered scratch folder by the path the offers file lists,
     * after the automatic pass's guards run again. Never fails.
     */
    const removeOffered = (requested: string) =>
      offersLock.withPermits(1)(
        Effect.gen(function* () {
          if ((yield* input.anotherInstance) !== null)
            return { removed: false, bytes: 0, reason: OTHER_INSTANCE_REFUSAL };
          if (layout === null)
            return { removed: false, bytes: 0, reason: "the scratch folder is unknown" };
          // Found again: an offer is removed only from a root that is still one now.
          const { roots } = yield* scratchRootsOf(input.baseDir);
          const primary = roots.find((root) => root.primary);
          const rootOf = (folder: string) =>
            roots.find((root) => root.path === path.dirname(folder));
          const spellingsOf = (folder: string) => rootOf(folder)?.spellings ?? [];
          return yield* removeOfferedScratch({
            stateDir: input.stateDir,
            requested,
            scratchRoots: primary?.spellings ?? [],
            otherScratchRoots: roots.filter((root) => !root.primary).map((root) => root.spellings),
            foldCase: input.foldCase,
            now: DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
            processCwds: input.processCwds,
            measureChild: (name, root) =>
              measureChildren(root, [name]).pipe(
                Effect.map((found) => found.find((child) => child.name === name) ?? null),
              ),
            isOwned: input.isOwned,
            remove: removeFolder,
            lease: (folder, effect) => leaseScratch(spellingsOf(folder))(folder, effect),
            keepReason: (folder) => {
              const root = rootOf(folder);
              return root === undefined
                ? Effect.succeed("it is not directly in a scratch folder")
                : keepReason(root)(folder);
            },
          });
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      );

    // `lastUsage`: the Reclaim view's held sizes per part (storageReclaim.ts).
    return { restore, run, scratchOffers, removeOffered, lastUsage: readLast };
  });
