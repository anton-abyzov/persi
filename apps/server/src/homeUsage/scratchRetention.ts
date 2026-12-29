/**
 * Retention for one scratch root (`<identity>/scratch`, or a machine scratch
 * root from `scratchRoots.ts`; the guard runs it once per root): the service deletes folders there that
 * nothing uses and nothing changed in for `scratchAfterDays`, copying
 * nothing. The decision is `decideScratchPrune`, the same one
 * `specweave-studio scratch prune` makes; ages come from the home folder walk
 * (off the event loop), live paths from the running processes' working
 * folders, and every candidate must also pass the orphan-worktree sweep's
 * ownership check (any thread, deleted ones included, session, terminal or
 * project) and the keep rules in `keepReason` (a checks copy reading Git
 * objects from it). Right before removal the folder is measured once more, then,
 * under the workspace lease a turn start takes, its real path, age, the
 * process folders and its owners are read again; any change keeps it. The
 * walk stays outside the lease, so a turn start there never waits on it. A
 * folder that would go but
 * holds media, a lot of data, unsaved Git work or, in the home's own scratch
 * folder, any file besides package installs outside a Git checkout is offered
 * instead (`scratchOffers.ts`): kept and listed for a person to remove. With
 * `offerOnly` (the guard sets it for machine scratch roots) every such
 * folder is offered and none is removed: a folder of scripts, prompts or
 * notes there gives `inspect` no reason, yet may be the only copy. Every old
 * folder kept or offered is logged with its reason.
 *
 * @module homeUsage/scratchRetention
 */
import * as Effect from "effect/Effect";

import {
  DAY_MS,
  decideScratchPrune,
  type ScratchDecision,
  type ScratchEntry,
  type ScratchLivePath,
} from "../scratchPrune.ts";
import type { ScratchOffer, ScratchOfferReason, ScratchPassInspection } from "./scratchOffers.ts";
import type { WalkChild } from "./walkTree.ts";

export interface ScratchRemoval {
  readonly name: string;
  readonly path: string;
  /** Its size by the last walk before the removal (allocated, as `du` reports it). */
  readonly bytes: number;
}

/** Spellings to match live paths against: the real path first. */
const spellings = (
  roots: ReadonlyArray<string>,
  name: string,
  join: (a: string, b: string) => string,
) =>
  roots.map((root) => join(root, name)).filter((value, index, all) => all.indexOf(value) === index);

/** Decides every measured child of the scratch folder. */
export function decideScratchRetention(input: {
  /** The scratch folder's real path first, then any other spelling. */
  readonly scratchRoots: ReadonlyArray<string>;
  readonly children: ReadonlyArray<WalkChild>;
  /** Working folders of running processes. */
  readonly processCwds: ReadonlyArray<string>;
  readonly afterDays: number;
  readonly now: number;
  readonly foldCase: boolean;
  readonly join: (left: string, right: string) => string;
}): ReadonlyArray<ScratchDecision> {
  const entries = input.children.map((child): ScratchEntry => ({
    name: child.name,
    paths: spellings(input.scratchRoots, child.name, input.join),
    kind: child.kind,
    age:
      child.newestMs === null
        ? { known: false, reason: "not fully measured" }
        : { known: true, newestMs: child.newestMs, entries: 0 },
  }));
  const livePaths: ReadonlyArray<ScratchLivePath> = input.processCwds.map((cwd) => ({
    paths: [cwd],
    owner: "a running process",
  }));
  return decideScratchPrune({
    scratchRoots: input.scratchRoots,
    entries,
    livePaths,
    now: input.now,
    olderThanMs: input.afterDays * DAY_MS,
    foldCase: input.foldCase,
  });
}

/**
 * What one pass found besides removals. `evaluated` is false when the pass
 * stopped before deciding (running processes unknown): the recorded offers
 * then stand.
 */
export interface ScratchPassReport {
  evaluated: boolean;
  readonly offers: Array<ScratchOffer>;
}

/**
 * Removes the scratch folders `children` (from the home walk) allows, after
 * every recheck. `measureChildren` measures the named children again (in the
 * worker); `isOwned` is the orphan sweep's ownership check; `remove` deletes
 * one folder. Unknown process folders remove nothing. A folder `inspect`
 * gives a reason for is offered (added to `report.offers`) instead of
 * removed; it is required so no caller can remove without the checks.
 * `lease` holds the workspace lease on a folder around its last checks and
 * its removal, so a turn starting there waits or is seen by `isOwned`; the
 * last measurement runs just before it, never inside it.
 */
export const runScratchRetention = Effect.fn("ScratchRetention.run")(function* <E1, E2, E3>(input: {
  readonly scratchRoots: ReadonlyArray<string>;
  readonly children: ReadonlyArray<WalkChild>;
  readonly afterDays: number | null;
  readonly now: Effect.Effect<number>;
  readonly foldCase: boolean;
  readonly join: (left: string, right: string) => string;
  readonly processCwds: Effect.Effect<ReadonlyArray<string> | null>;
  readonly measureChildren: (
    names: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<WalkChild>, E1>;
  readonly isOwned: (path: string) => Effect.Effect<boolean, E2>;
  /** Deletes one folder; runs inside `lease`, so it must not take the lease itself. */
  readonly remove: (path: string) => Effect.Effect<void, E3>;
  readonly lease: <A, E>(path: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  /** The real path, or null when it cannot be read. */
  readonly realPath: (path: string) => Effect.Effect<string | null>;
  /**
   * Media, size and Git checks, and with `offerOnly` null files of the
   * folder's own (`inspectScratchFolderForRemoval`); never fails.
   */
  readonly inspect: (path: string) => Effect.Effect<ScratchPassInspection>;
  /**
   * Why `path` must stay besides age, use and ownership (a checks copy reads
   * Git objects from it), or null. Read at the first pass and again under the
   * lease; required so no caller can remove without it.
   */
  readonly keepReason: (path: string) => Effect.Effect<string | null>;
  /**
   * Null: an old folder that passes every check and holds nothing `inspect`
   * names is removed. A sentence: no folder is removed; every old folder
   * that passes the checks is offered instead, with the reason
   * `machine-scratch` and this sentence first in its detail. Required so no
   * caller removes whole folders without choosing to.
   */
  readonly offerOnly: string | null;
  /**
   * Read again under the lease, right before a removal: why the folder now
   * holds files of its own, or null. The late measurement dates no file
   * inside a cache or install folder, so a file written there after
   * `inspect` is seen only here. `checkouts` are the ones `inspect` verified;
   * `unchangedSince` is the newest change the late measurement saw, so any
   * later change in them (a file, a commit, a stash) keeps the folder.
   */
  readonly ownFilesNow?: (
    path: string,
    checks: { readonly checkouts: ReadonlyArray<string>; readonly unchangedSince: number },
  ) => Effect.Effect<string | null>;
  readonly report?: ScratchPassReport;
}) {
  const removed: Array<ScratchRemoval> = [];
  if (input.afterDays === null || input.scratchRoots.length === 0) {
    // Retention off: nothing is offered either.
    if (input.report !== undefined) input.report.evaluated = true;
    return removed;
  }
  const afterDays = input.afterDays;
  const decide = (children: ReadonlyArray<WalkChild>, cwds: ReadonlyArray<string>, now: number) =>
    decideScratchRetention({
      scratchRoots: input.scratchRoots,
      children,
      processCwds: cwds,
      afterDays,
      now,
      foldCase: input.foldCase,
      join: input.join,
    });
  const keptOld = (path: string, reason: string) =>
    Effect.logInfo("scratch retention kept an old folder", { path, reason });
  type LastOutcome =
    | { readonly _tag: "kept"; readonly reason: string }
    | { readonly _tag: "failed"; readonly error: E3 }
    | { readonly _tag: "removed" };
  /**
   * Under the lease: still the same plain folder, old enough by its last
   * measurement `late`, unused and unowned, then gone. A turn start in the
   * folder waits for these reads, so no Git command and no measurement runs
   * here. `ownFilesNow` is the longest: a synchronous walk of at most
   * `CONTENT_WALK_LIMIT` folders and `CHANGE_CHECK_LIMIT` timestamps
   * (`rebuildableContent.ts`), on the event loop.
   */
  const lastChecksAndRemove = (
    late: WalkChild,
    folder: string,
    checks: { readonly checkouts: ReadonlyArray<string>; readonly unchangedSince: number },
  ) =>
    Effect.gen(function* () {
      const kept = (reason: string): LastOutcome => ({ _tag: "kept", reason });
      if ((yield* input.realPath(folder)) !== folder)
        return kept("it is gone or no longer a plain folder");
      const lateCwds = yield* input.processCwds;
      if (lateCwds === null) return kept("running processes' folders are unknown");
      const [decision] = decide([late], lateCwds, yield* input.now);
      if (decision === undefined || decision.action !== "remove")
        return kept(decision?.reason ?? "it is gone");
      const keep = yield* input.keepReason(folder);
      if (keep !== null) return kept(keep);
      const own = input.ownFilesNow === undefined ? null : yield* input.ownFilesNow(folder, checks);
      if (own !== null) return kept(own);
      // Owners last, right before removal.
      if (yield* input.isOwned(folder))
        return kept("a thread, session, terminal or project uses it");
      const removal = yield* input.remove(folder).pipe(Effect.result);
      const outcome: LastOutcome =
        removal._tag === "Failure"
          ? { _tag: "failed", error: removal.failure }
          : { _tag: "removed" };
      return outcome;
    });
  const firstCwds = yield* input.processCwds;
  if (firstCwds === null) {
    yield* Effect.logInfo("scratch retention skipped: running processes' folders are unknown");
    return removed;
  }
  const firstNow = yield* input.now;
  const candidates: Array<ScratchDecision> = [];
  for (const decision of decide(input.children, firstCwds, firstNow)) {
    if (decision.action !== "remove") {
      // Past the cutoff but kept (a process works in it), or of unknown age.
      const old = decision.newestMs !== null && firstNow - decision.newestMs >= afterDays * DAY_MS;
      if (old || decision.reason.startsWith("age unknown"))
        yield* keptOld(decision.path, decision.reason);
      continue;
    }
    const keep = yield* input.keepReason(decision.path);
    if (keep !== null) {
      yield* keptOld(decision.path, keep);
      continue;
    }
    if (yield* input.isOwned(decision.path)) {
      yield* keptOld(decision.path, "a thread, session, terminal or project uses it");
      continue;
    }
    candidates.push(decision);
  }
  if (input.report !== undefined && candidates.length === 0) input.report.evaluated = true;
  if (candidates.length === 0) return removed;
  // The walk may be hours old: measure the candidates and read processes again.
  const fresh = yield* input.measureChildren(candidates.map((decision) => decision.name));
  const cwds = yield* input.processCwds;
  if (cwds === null) {
    yield* Effect.logInfo("scratch retention skipped: running processes' folders are unknown");
    return removed;
  }
  if (input.report !== undefined) input.report.evaluated = true;
  const now = yield* input.now;
  const byName = new Map(fresh.map((child) => [child.name, child]));
  for (const candidate of candidates) {
    const child = byName.get(candidate.name);
    if (child === undefined) {
      yield* keptOld(candidate.path, "it could not be measured again");
      continue;
    }
    const [recheck] = decide([child], cwds, now);
    if (recheck === undefined || recheck.action !== "remove") {
      yield* keptOld(candidate.path, `it changed: ${recheck?.reason ?? "gone"}`);
      continue;
    }
    const inspection = yield* input.inspect(recheck.path);
    if (inspection.reasons.length > 0 || input.offerOnly !== null) {
      const reasons: ReadonlyArray<ScratchOfferReason> =
        input.offerOnly === null
          ? inspection.reasons
          : [...new Set<ScratchOfferReason>(["machine-scratch", ...inspection.reasons])];
      const detail = [input.offerOnly ?? "", inspection.detail]
        .filter((sentence) => sentence !== "")
        .join(" ");
      input.report?.offers.push({
        path: recheck.path,
        bytes: child.bytes,
        newestMs: child.newestMs,
        reasons,
        detail,
      });
      yield* Effect.logInfo("scratch retention offered an old folder instead of removing it", {
        path: recheck.path,
        bytes: child.bytes,
        reasons,
        detail,
      });
      continue;
    }
    // The checks take a while: anything that changed meanwhile keeps the folder.
    if (
      inspection.newestMs === null ||
      child.newestMs === null ||
      inspection.newestMs > child.newestMs
    ) {
      yield* keptOld(recheck.path, "it changed during the content check");
      continue;
    }
    // Measured once more outside the lease: walking a folder can take minutes,
    // and a turn starting in it would wait that long for the lease.
    const [late] = yield* input
      .measureChildren([child.name])
      .pipe(Effect.orElseSucceed((): ReadonlyArray<WalkChild> => []));
    if (late === undefined || late.newestMs === null || child.newestMs === null) {
      yield* keptOld(recheck.path, "it could not be measured again");
      continue;
    }
    if (late.newestMs > child.newestMs) {
      yield* keptOld(recheck.path, "it changed during the content check");
      continue;
    }
    // The last checks and the removal hold the lease: a turn that starts
    // before is seen by them, and one that starts after waits for the removal.
    const outcome = yield* input.lease(
      recheck.path,
      lastChecksAndRemove(late, recheck.path, {
        checkouts: inspection.checkouts,
        unchangedSince: late.newestMs,
      }),
    );
    if (outcome._tag === "kept") {
      yield* keptOld(recheck.path, outcome.reason);
      continue;
    }
    if (outcome._tag === "failed") {
      // One folder that cannot go must not stop the pass (and with it the offers).
      yield* Effect.logWarning("storage cleanup could not remove an old scratch folder", {
        path: recheck.path,
        error: outcome.error,
      });
      continue;
    }
    removed.push({ name: child.name, path: recheck.path, bytes: late.bytes });
    yield* Effect.logInfo("storage cleanup removed an old scratch folder", {
      path: recheck.path,
      bytes: late.bytes,
      reason: recheck.reason,
    });
  }
  return removed;
});
