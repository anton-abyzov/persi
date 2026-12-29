// @effect-diagnostics nodeBuiltinImport:off - plain promises over one project folder, like FolderLayout.
/**
 * The repositories Sync lists in a project folder (2002): the folder itself and every
 * checkout the folder walk of the Environment page finds below it (three levels, a
 * 5,000-folder budget, dot and dependency folders skipped, a checkout's own folders not
 * searched). A checkout is listed only at its own place: one reached through a link, or
 * under a linked folder, is not, so nothing behind a link is read or moved. A link never
 * stops the walk, and neither does the size of a clone, since the walk does not enter one.
 *
 * It also names the folders shaped like a clone's staging folder, which the walk skips as
 * dot folders, so a run can sweep what a clone that never finished left behind.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  NESTED_DEPTH,
  NESTED_DIR_BUDGET,
  readFolderLayoutWithLinks,
} from "../project/FolderLayout.ts";
import { namedLikeCloneStaging } from "./cloneStaging.ts";

export interface ProjectSyncScan {
  /** "." and the nested checkouts, relative to the folder with `/` separators, sorted. */
  readonly paths: ReadonlyArray<string>;
  /** The walk stopped at its folder budget, or found more checkouts than it lists. */
  readonly scanLimited: boolean;
  /** Folders named like a clone's staging folder, relative to the folder. The sweep checks their mark. */
  readonly cloneStaging: ReadonlyArray<string>;
}

/** The folders the walk never enters, as in FolderLayout. */
const DEPENDENCY_FOLDERS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "Pods",
  "bower_components",
  "__pycache__",
]);

/**
 * The repositories of the project folder `root`. Throws when the folder cannot be read;
 * the caller then lists the folder alone, as a limited scan.
 */
export async function scanProjectRepositories(root: string): Promise<ProjectSyncScan> {
  const real = await NodeFSP.realpath(root);
  const [walked, cloneStaging] = await Promise.all([
    readFolderLayoutWithLinks(real),
    cloneStagingFolders(real),
  ]);
  if (walked === null) throw new Error("The project folder could not be read.");
  const { layout } = walked;
  const nested: Array<string> = [];
  for (const path of layout.repositories) {
    const place = NodePath.join(real, ...path.split("/"));
    // Only a checkout at its very place: one the walk reached through a link stays out.
    if ((await NodeFSP.realpath(place).catch(() => null)) === place) nested.push(path);
  }
  return {
    paths: [".", ...nested.toSorted()],
    scanLimited: layout.truncated || layout.repositoryCount > layout.repositories.length,
    cloneStaging,
  };
}

/**
 * Folders named like a clone's staging folder, where a clone can leave one: beside a place
 * the walk can list a checkout at. Links are not followed, and neither dot or dependency
 * folders nor a checkout's own folders are entered.
 */
async function cloneStagingFolders(root: string): Promise<Array<string>> {
  const out: Array<string> = [];
  const queue: Array<{ readonly folder: string; readonly parts: ReadonlyArray<string> }> = [
    { folder: root, parts: [] },
  ];
  let visited = 0;
  while (queue.length > 0 && visited < NESTED_DIR_BUDGET) {
    const next = queue.shift()!;
    visited += 1;
    const entries = await NodeFSP.readdir(next.folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      // A link is not a folder here: it is never entered or named.
      if (!entry.isDirectory()) continue;
      const parts = [...next.parts, entry.name];
      if (namedLikeCloneStaging(entry.name)) {
        out.push(parts.join("/"));
        continue;
      }
      if (
        entry.name.startsWith(".") ||
        DEPENDENCY_FOLDERS.has(entry.name) ||
        parts.length >= NESTED_DEPTH
      )
        continue;
      const child = NodePath.join(next.folder, entry.name);
      const checkout = await NodeFSP.lstat(NodePath.join(child, ".git")).then(
        () => true,
        () => false,
      );
      if (!checkout) queue.push({ folder: child, parts });
    }
  }
  return out.toSorted();
}
