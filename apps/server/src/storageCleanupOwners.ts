/**
 * Who owns a folder no chat worktree pass decides. The orphan sweep and Scratch
 * retention keep every folder with an owner: a thread in any state, session or live
 * terminal using the folder, in or around it, a project rooted in it, or another
 * Persi account's home (2005).
 *
 * `readOwners` reads the stored owners once and `ownedBy` judges any number of folders
 * by that reading: reading them again for each of a hundred folders took most of the
 * hourly sweep on a store of 6,000 threads. An owner can arrive after the reading, so
 * its answer may only keep a folder. Whatever is about to be removed is checked with
 * `orphanOwned`, which reads the owners again.
 *
 * @module storageCleanupOwners
 */
import type { TerminalSummary } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { type OtherHomesLivePaths, otherHomeUses } from "./accountLivePaths.ts";
import {
  makeCachedPathSpellings,
  pathSpellings,
  pathWithin,
  type WorktreeBindings,
  worktreeOwnersOf,
} from "./git/worktreeOwnership.ts";

/** The stored owners at one moment. Live terminals are not among them: each check reads those. */
interface StoredOwners {
  readonly others: OtherHomesLivePaths;
  readonly bindings: WorktreeBindings;
  /** The folder of every stored thread, as recorded. */
  readonly recorded: ReadonlyArray<string>;
  /** Resolves the recorded folders, each at most once for this reading. */
  readonly spellingsOf: ReturnType<typeof makeCachedPathSpellings>;
}

export const makeStorageCleanupOwners = Effect.fn("StorageCleanupOwners.make")(function* <
  E,
>(options: {
  /** What the other account homes on this computer keep. */
  readonly otherHomes: Effect.Effect<OtherHomesLivePaths>;
  readonly readBindings: Effect.Effect<WorktreeBindings, E>;
  /** Live terminals, as the storage cleanup tracks them. */
  readonly liveTerminals: () => ReadonlyArray<TerminalSummary>;
  readonly foldCase: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  // Every stored thread, deleted ones included even after their cleanup settled: worktreeOnDelete
  // decides those folders, never the orphan sweep. Undecoded, so a payload of another shape still
  // counts. Distinct, because a worker's reviews all record the worker's folder.
  const storedWorktrees = Effect.suspend(
    () => sql<{ worktreePath: unknown }>`
      SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `,
  );

  const readOwners = Effect.gen(function* () {
    const others = yield* options.otherHomes;
    const bindings = yield* options.readBindings;
    const recorded = (yield* storedWorktrees).flatMap(({ worktreePath }) =>
      typeof worktreePath === "string" ? [worktreePath] : [],
    );
    const spellingsOf = makeCachedPathSpellings();
    return { others, bindings, recorded, spellingsOf } satisfies StoredOwners;
  }).pipe(Effect.withSpan("StorageCleanup.readOwners"));

  /** Whether `folder` has an owner in this reading, or a live terminal now. May only keep it. */
  const ownedBy = Effect.fn("StorageCleanup.ownedBy")(function* (
    owners: StoredOwners,
    folder: string,
  ) {
    const spellings = yield* pathSpellings(folder);
    if (spellings.some((each) => otherHomeUses(owners.others, each, options.foldCase))) return true;
    for (const recorded of owners.recorded)
      for (const spelling of yield* owners.spellingsOf(recorded))
        if (
          spellings.some(
            (target) => pathWithin(path, target, spelling) || pathWithin(path, spelling, target),
          )
        )
          return true;
    const users = yield* worktreeOwnersOf(owners.bindings, spellings, {
      match: "overlapping",
      terminals: options.liveTerminals(),
    });
    // Projects only from inside: worktree roots may sit within a project folder.
    const projects = yield* worktreeOwnersOf(owners.bindings, spellings, { match: "within" });
    return (
      users.threads.length > 0 ||
      users.sessions.length > 0 ||
      users.terminals.length > 0 ||
      projects.projects.length > 0
    );
  }, Effect.provideContext(services));

  /** Whether `folder` has an owner right now: the check every removal goes through. */
  const orphanOwned = Effect.fn("StorageCleanup.orphanOwned")(function* (folder: string) {
    return yield* ownedBy(yield* readOwners, folder);
  });

  return { storedWorktrees, readOwners, ownedBy, orphanOwned };
});
