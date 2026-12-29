// @effect-diagnostics nodeBuiltinImport:off -- the walk needs lstat-style directory entries, so links are seen as links and never followed.
/**
 * Whether a folder holds anything besides package installs and empty folders.
 * Leftover review folders and old folders in the home's own scratch folder
 * are removed only when it holds nothing else: anything else may be the only
 * copy of a script, a note or a report.
 *
 * @module rebuildableContent
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { errorText, isOpaqueFolder } from "./scratchPrune.ts";

/** Entries the walk reads before it gives up; giving up keeps the folder. */
export const CONTENT_WALK_LIMIT = 20_000;

const lstatOrNull = (path: string): NodeFS.Stats | null => {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return null;
  }
};

/**
 * A package install the walk does not enter: `node_modules`, `.pnpm-store`,
 * or a Python virtual environment (`pyvenv.cfg`) with no `src` folder, where
 * pip puts editable checkouts that may hold commits. Caches and build output
 * are not on this list: outside a Git repository no ignore rule proves they
 * are generated, so a hand-written file inside them must keep the folder.
 */
export function isPackageInstall(folder: string, name: string): boolean {
  if (name === "node_modules" || name === ".pnpm-store") return true;
  if (name !== "venv" && name !== ".venv") return false;
  return (
    lstatOrNull(NodePath.join(folder, "pyvenv.cfg"))?.isFile() === true &&
    lstatOrNull(NodePath.join(folder, "src")) === null
  );
}

/** Why a folder holds more than installs. */
export interface ContentOutsideInstalls {
  /** A short phrase, such as `holds notes.md`. */
  readonly text: string;
  /** The entry that keeps the folder, relative to it; null when the walk could not finish. */
  readonly example: string | null;
}

/**
 * Build output a clean, pushed clone may lose with it: compiled framework
 * output and `DerivedData` by name, and `dist`, `build`, `out`, `target`,
 * `.build` and `Pods` only with a tool marker inside (`isOpaqueFolder`).
 * Tool caches (`.cache`, `.tox`, `__pycache__` and the like) are not on
 * this list: Git ignoring them proves nothing about what is inside.
 */
const CHECKOUT_OUTPUT_NAMES: ReadonlySet<string> = new Set([
  ".next",
  ".nuxt",
  ".svelte-kit",
  "DerivedData",
]);
const CHECKOUT_MARKED_OUTPUT_NAMES: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "out",
  "target",
  ".build",
  "Pods",
]);

const isCheckoutBuildOutput = (path: string, name: string): boolean =>
  CHECKOUT_OUTPUT_NAMES.has(name) ||
  (CHECKOUT_MARKED_OUTPUT_NAMES.has(name) && isOpaqueFolder(path));

/**
 * The first entry in `folder` that is neither a folder nor inside a package
 * install (see `isPackageInstall`), or null when there is none. Any file,
 * link or entry that cannot be read counts, and so does a walk past
 * `CONTENT_WALK_LIMIT` entries (in a checkout, folders).
 *
 * `gitCheckouts` says what a `.git` entry means. `keep`: it counts like any
 * file, since a Git folder may hold commits and stashes found nowhere else.
 * `checked`: the folder holding it is a checkout the scratch content checks
 * ask Git about (uncommitted, untracked and ignored files, stashes, unpushed
 * commits), so the walk skips its files. Those checks excuse any ignored
 * cache, install or build output folder (`isOpaqueFolder`) and never look
 * inside, so in a checkout the walk still enters each such folder that is
 * not a package install or build output (`isCheckoutBuildOutput`), and any
 * file there counts: a note in an ignored `.cache` or an editable checkout
 * in a `.venv/src` may be the only copy. A checkout found under such a
 * folder counts too, since Git never checks it.
 */
export function contentOutsideInstalls(
  folder: string,
  gitCheckouts: "keep" | "checked",
): ContentOutsideInstalls | null {
  // `checkout`: inside a Git checkout, outside any folder Git checks skip.
  const pending: Array<{
    readonly path: string;
    readonly underOpaque: boolean;
    readonly checkout: boolean;
  }> = [{ path: folder, underOpaque: false, checkout: false }];
  let seen = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current.path, { withFileTypes: true });
    } catch (cause) {
      return {
        text: `cannot read ${NodePath.relative(folder, current.path) || "it"}: ${errorText(cause)}`,
        example: null,
      };
    }
    const checkout =
      current.checkout ||
      (gitCheckouts === "checked" &&
        !current.underOpaque &&
        entries.some((entry) => entry.name === ".git"));
    for (const entry of entries) {
      // In a checkout files are passed over unread, so only folders count:
      // a large clean clone is not given up on for its tracked files.
      const passedOver =
        checkout && (entry.name === ".git" || entry.isSymbolicLink() || !entry.isDirectory());
      if (!passedOver) seen += 1;
      if (seen > CONTENT_WALK_LIMIT)
        return {
          text: `cannot read all of it: more than ${CONTENT_WALK_LIMIT} entries`,
          example: null,
        };
      // Files, links and the Git folder of a checkout are what the Git checks read.
      if (passedOver) continue;
      const child = NodePath.join(current.path, entry.name);
      if (checkout) {
        if (isPackageInstall(child, entry.name) || isCheckoutBuildOutput(child, entry.name))
          continue;
        const opaque = isOpaqueFolder(child);
        pending.push({ path: child, underOpaque: opaque, checkout: !opaque });
        continue;
      }
      const relative = NodePath.relative(folder, child);
      if (entry.isSymbolicLink())
        return { text: `holds a symbolic link (${relative})`, example: relative };
      if (!entry.isDirectory()) return { text: `holds ${relative}`, example: relative };
      if (entry.name === ".git")
        return { text: `holds a Git folder (${relative})`, example: relative };
      if (isPackageInstall(child, entry.name)) continue;
      pending.push({
        path: child,
        underOpaque: current.underOpaque || isOpaqueFolder(child),
        checkout: false,
      });
    }
  }
  return null;
}
