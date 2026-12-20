/**
 * Owner records for threads a project folder change leaves in their own
 * managed worktree. After the change the project points elsewhere, so restore
 * could no longer find the repository such a folder came from; the record
 * keeps it. A folder outside Persi's worktrees directories is the person's
 * own and gets nothing written beside it. Best effort: nothing here fails or
 * undoes the folder change.
 *
 * @module ProjectFolderOwnerRecords
 */
import type { OrchestrationV2ThreadShell } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { owningRepository } from "../orchestration-v2/ThreadWorkspaceRestore.ts";
import { comparableFolder } from "../worktreeOrigin.ts";
import { recordWorktreeOrigin } from "../worktreeOriginRecord.ts";

/** `folder` is under `root`, `root` itself included. */
const inside = (
  path: Pick<Path.Path, "relative" | "sep" | "isAbsolute">,
  root: string,
  folder: string,
) => {
  const relative = path.relative(root, folder);
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
};

/**
 * `folder` is strictly below one of Persi's worktrees directories: never a
 * directory itself, in whatever case Windows spells it.
 */
export function insideManagedRoot(
  path: Pick<Path.Path, "relative" | "sep" | "isAbsolute" | "resolve">,
  roots: ReadonlyArray<string>,
  folder: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const resolved = comparableFolder(path.resolve(folder), platform);
  return roots.some((root) => {
    const key = comparableFolder(path.resolve(root), platform);
    return key !== resolved && path.relative(key, resolved) !== "" && inside(path, key, resolved);
  });
}

export const recordStayingWorktreeOrigins = Effect.fn("ProjectFolderService.recordOwners")(
  function* (input: {
    readonly threads: ReadonlyArray<
      Pick<OrchestrationV2ThreadShell, "id" | "worktreePath" | "branch">
    >;
    readonly previousRoot: string;
    /** Persi's worktrees directories (worktreesDirectory.ts); a folder outside them is skipped. */
    readonly managedRoots: ReadonlyArray<string>;
    /** Whether a repository has the local branch; null when no Git service is here. */
    readonly hasBranch: ((repository: string, branch: string) => Effect.Effect<boolean>) | null;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Each spelling of a root, so a link to the worktrees directory still counts.
    const managedRoots: Array<string> = [];
    for (const root of input.managedRoots) {
      managedRoots.push(path.resolve(root));
      const real = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => null));
      if (real !== null) managedRoots.push(real);
    }
    for (const thread of input.threads) {
      const folder = thread.worktreePath;
      const branch = thread.branch;
      if (folder === null || branch === null) continue;
      // A folder inside the old root is the project's checkout, not a thread's own.
      if (inside(path, input.previousRoot, folder)) continue;
      if (!insideManagedRoot(path, managedRoots, folder)) continue;
      yield* Effect.gen(function* () {
        let repository: string | undefined;
        if (yield* fs.exists(folder)) {
          // Only a linked worktree: a clone of its own is its own repository.
          const owner = yield* owningRepository(folder);
          if (
            owner !== undefined &&
            comparableFolder(path.resolve(owner)) !== comparableFolder(path.resolve(folder))
          )
            repository = owner;
        } else if (
          input.hasBranch !== null &&
          (yield* fs.exists(input.previousRoot)) &&
          (yield* input.hasBranch(input.previousRoot, branch))
        )
          repository = input.previousRoot;
        if (repository === undefined) return;
        const outcome = yield* recordWorktreeOrigin(folder, { repository, branch });
        if (outcome === "written")
          yield* Effect.logInfo("project.folder.owner-recorded", {
            threadId: thread.id,
            folder,
            repository,
          });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("project.folder.owner-record-failed", {
            threadId: thread.id,
            folder,
            cause,
          }),
        ),
      );
    }
  },
);
