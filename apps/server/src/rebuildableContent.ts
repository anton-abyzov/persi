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
 * Checkouts whose Git checks really ran and found nothing that exists only
 * here (`inspectScratchFolder`), for `contentOutsideInstalls`.
 */
export interface CheckedCheckouts {
  /** Their real paths. A `.git` in any other folder counts like a file. */
  readonly verified: ReadonlySet<string>;
  /**
   * Set right before a removal: the newest change the last measurement saw
   * (ms, the later of mtime and ctime, as the home walk dates entries). An
   * entry in a verified checkout, or its Git folder's `HEAD`, index, refs or
   * log, changed after it keeps the folder, and so does one that cannot be
   * read: the Git checks ran before, so they never saw that change.
   */
  readonly unchangedSince?: number;
}

/** Entries the change check under `unchangedSince` reads before it gives up. */
export const CHANGE_CHECK_LIMIT = 200_000;

const changedMs = (stat: NodeFS.BigIntStats): number =>
  Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);

const isMissing = (cause: unknown): boolean =>
  (cause as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * Compares entries with `since`, at most `CHANGE_CHECK_LIMIT` of them in all.
 * Each check gives null when unchanged, else why the folder stays.
 */
function makeChangeCheck(folder: string, since: number) {
  let checked = 0;
  const changed = (
    path: string,
    missingIsFine = false,
  ): { readonly text: string; readonly example: string | null } | null => {
    checked += 1;
    const relative = NodePath.relative(folder, path) || "it";
    if (checked > CHANGE_CHECK_LIMIT)
      return {
        text: `cannot check all of it for changes: more than ${CHANGE_CHECK_LIMIT} entries`,
        example: null,
      };
    let stat: NodeFS.BigIntStats;
    try {
      stat = NodeFS.lstatSync(path, { bigint: true });
    } catch (cause) {
      if (missingIsFine && isMissing(cause)) return null;
      return { text: `cannot read ${relative}: ${errorText(cause)}`, example: null };
    }
    if (changedMs(stat) > since)
      return {
        text: `has a change in a Git checkout since its checks (${relative})`,
        example: relative,
      };
    return null;
  };
  /** Everything under `dir`, the folder itself included. */
  const tree = (dir: string, missingIsFine: boolean) => {
    const pending = [dir];
    let first = true;
    while (pending.length > 0) {
      const current = pending.pop()!;
      const found = changed(current, first && missingIsFine);
      if (found !== null) return found;
      let entries: Array<NodeFS.Dirent>;
      try {
        entries = NodeFS.readdirSync(current, { withFileTypes: true });
      } catch (cause) {
        if (first && missingIsFine && isMissing(cause)) return null;
        // A plain file where a folder may be (packed refs only) is read above.
        if ((cause as NodeJS.ErrnoException | null)?.code === "ENOTDIR") continue;
        return {
          text: `cannot read ${NodePath.relative(folder, current)}: ${errorText(cause)}`,
          example: null,
        };
      }
      first = false;
      for (const entry of entries) {
        const child = NodePath.join(current, entry.name);
        if (entry.isDirectory()) pending.push(child);
        else {
          const found = changed(child);
          if (found !== null) return found;
        }
      }
    }
    return null;
  };
  /**
   * The Git folder of the checkout `dir`: what a commit, a stash, staging or
   * a branch change writes (objects alone are not read: a commit or stash
   * also moves a ref and its log). A `.git` file names its Git folder.
   */
  const gitFolder = (dir: string) => {
    const dotGit = NodePath.join(dir, ".git");
    const own = changed(dotGit);
    if (own !== null) return own;
    let gitDir = dotGit;
    try {
      if (!NodeFS.lstatSync(dotGit).isDirectory()) {
        const match = /^gitdir: (.+?)\r?\n?$/.exec(NodeFS.readFileSync(dotGit, "utf8"));
        if (match === null)
          return { text: `cannot read ${NodePath.relative(folder, dotGit)}`, example: null };
        gitDir = NodePath.resolve(dir, match[1]!);
        const linked = changed(gitDir);
        if (linked !== null) return linked;
      }
    } catch (cause) {
      return {
        text: `cannot read ${NodePath.relative(folder, dotGit)}: ${errorText(cause)}`,
        example: null,
      };
    }
    const head = changed(NodePath.join(gitDir, "HEAD"));
    if (head !== null) return head;
    for (const name of ["index", "packed-refs", NodePath.join("logs", "HEAD")]) {
      const found = changed(NodePath.join(gitDir, name), true);
      if (found !== null) return found;
    }
    // A linked worktree's Git folder has no refs of its own.
    return tree(NodePath.join(gitDir, "refs"), gitDir !== dotGit);
  };
  return { changed, gitFolder };
}

/** The real path, or null when it cannot be read. */
const realPathOrNull = (path: string): string | null => {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return null;
  }
};

/**
 * The first entry in `folder` that is neither a folder nor inside a package
 * install (see `isPackageInstall`), or null when there is none. Any file,
 * link or entry that cannot be read counts, and so does a walk past
 * `CONTENT_WALK_LIMIT` entries (in a checkout, folders).
 *
 * `gitCheckouts` says what a `.git` entry means. `keep`: it counts like any
 * file, since a Git folder may hold commits and stashes found nowhere else.
 * `CheckedCheckouts`: a folder holding it whose real path is in `verified` is
 * a checkout the scratch content checks asked Git about (uncommitted,
 * untracked and ignored files, stashes, unpushed commits), so the walk skips
 * its files; a `.git` anywhere else still counts, since Git never checked it.
 * Those checks excuse any ignored cache, install or build output folder
 * (`isOpaqueFolder`) and never look inside, so in a checkout the walk still
 * enters each such folder that is not a package install or build output
 * (`isCheckoutBuildOutput`), and any file there counts: a note in an ignored
 * `.cache` or an editable checkout in a `.venv/src` may be the only copy.
 * With `unchangedSince`, every entry the walk reads in a verified checkout
 * and its Git folder must also be unchanged since then (see `CheckedCheckouts`).
 *
 * The walk is synchronous: at most `CONTENT_WALK_LIMIT` entries counted, plus,
 * with `unchangedSince`, at most `CHANGE_CHECK_LIMIT` timestamps read.
 */
export function contentOutsideInstalls(
  folder: string,
  gitCheckouts: "keep" | CheckedCheckouts,
): ContentOutsideInstalls | null {
  const checked = gitCheckouts === "keep" ? null : gitCheckouts;
  const changes =
    checked?.unchangedSince === undefined ? null : makeChangeCheck(folder, checked.unchangedSince);
  // `checkout`: inside a verified Git checkout, outside any folder Git checks skip.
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
    const hasGit = entries.some((entry) => entry.name === ".git");
    const verified =
      hasGit &&
      checked !== null &&
      !current.underOpaque &&
      checked.verified.has(realPathOrNull(current.path) ?? "");
    // A `.git` Git was not asked about ends the checkout: its files count.
    const checkout = verified || (current.checkout && !hasGit);
    if (checkout && changes !== null) {
      const found = changes.changed(current.path);
      if (found !== null) return found;
      if (verified) {
        const git = changes.gitFolder(current.path);
        if (git !== null) return git;
      }
    }
    for (const entry of entries) {
      const child = NodePath.join(current.path, entry.name);
      const relative = NodePath.relative(folder, child);
      let kind: "folder" | "file" | "link" | "other" = entry.isSymbolicLink()
        ? "link"
        : entry.isDirectory()
          ? "folder"
          : entry.isFile()
            ? "file"
            : "other";
      // Some file systems give no type in the listing: lstat says.
      if (checkout && kind === "other") {
        try {
          const stat = NodeFS.lstatSync(child);
          kind = stat.isSymbolicLink()
            ? "link"
            : stat.isDirectory()
              ? "folder"
              : stat.isFile()
                ? "file"
                : "other";
        } catch (cause) {
          return { text: `cannot read ${relative}: ${errorText(cause)}`, example: null };
        }
        if (kind === "other")
          return {
            text: `holds ${relative}, which is not a file, folder or link`,
            example: relative,
          };
      }
      // In a checkout files are passed over unread, so only folders count:
      // a large clean clone is not given up on for its tracked files.
      const passedOver = checkout && (entry.name === ".git" || kind !== "folder");
      if (!passedOver) seen += 1;
      if (seen > CONTENT_WALK_LIMIT)
        return {
          text: `cannot read all of it: more than ${CONTENT_WALK_LIMIT} entries`,
          example: null,
        };
      if (passedOver) {
        // Files and links of a checkout are what the Git checks read; its
        // Git folder was compared above.
        if (changes !== null && entry.name !== ".git" && entry.name !== ".DS_Store") {
          const found = changes.changed(child);
          if (found !== null) return found;
        }
        continue;
      }
      if (checkout) {
        if (isPackageInstall(child, entry.name) || isCheckoutBuildOutput(child, entry.name))
          continue;
        const opaque = isOpaqueFolder(child);
        pending.push({ path: child, underOpaque: opaque, checkout: !opaque });
        continue;
      }
      if (kind === "link")
        return { text: `holds a symbolic link (${relative})`, example: relative };
      if (kind !== "folder") return { text: `holds ${relative}`, example: relative };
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
