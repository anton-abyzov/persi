// @effect-diagnostics nodeBuiltinImport:off -- discovery needs lstat (device, links), which effect/FileSystem does not offer.
/**
 * Every scratch root of one app home, and the checks copies that read Git
 * objects from a scratch folder.
 *
 * A home holds `<home>/scratch` and, on machines that share one home folder
 * between installs, `<home>/<machine>/scratch` (for example `m4/scratch` and
 * `m5/scratch`). The home is the layout root the home folder walk measures
 * (`appHomeRoot`): the base folder itself, or its parent when that is the
 * app's home folder. On such a fleet install the base folder is
 * `<home>/<machine>`; its own `scratch` is the primary root as before, and
 * the home or a sibling holding an install of its own turns every other root
 * off (see below), so in practice a fleet install with neighbours keeps to
 * its own scratch folder.
 *
 * The primary root (`<baseDir>/scratch`, the Scratch project's folder) is
 * taken as configured, a symbolic link included, as it always was. Every
 * other root fails closed. Only a child named like a machine (`m4`) counts;
 * any other child is unknown data and stays. A root is skipped when its
 * machine folder or the scratch folder is a symbolic link, sits on another
 * volume than the home, or cannot be read. And no machine root counts while
 * another install lives in the home (the home itself on a fleet install, or
 * any child holding `userdata` or `statev2.sqlite`; only their existence is
 * read): that install's chats are in another database, so nothing here can
 * tell whether a shared scratch folder is owned.
 *
 * A scratch folder another repository borrows Git objects from stays: a
 * checks copy (`<home>/verify/*`) whose `objects/info/alternates` names a path
 * inside it would lose its history with it. An alternates file that cannot
 * be read keeps every scratch folder.
 *
 * @module homeUsage/scratchRoots
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { pathInside } from "../scratchPrune.ts";
import type { WalkPartInput, WalkPartResult } from "./walkTree.ts";

/** Names the app's home folder takes in a user's home (`~/.specwithcode`, legacy `~/.specweave-studio`). */
export const APP_HOME_FOLDER_NAMES: ReadonlySet<string> = new Set([
  ".specwithcode",
  ".specweave-studio",
]);

/** The walk-part key of the primary scratch root; other roots add `:<relative path>`. */
export const SCRATCH_PART_KEY = "scratch";

/**
 * Direct children of the home that are parts of the layout, never machine
 * folders, even when one happens to hold a `scratch` folder.
 */
const LAYOUT_NAMES: ReadonlySet<string> = new Set([
  "accounts",
  "archive",
  "artifacts",
  "attachments",
  "backups",
  "bench",
  "browser-artifacts",
  "caches",
  "checks-receipts",
  "commands",
  "config-as-code",
  "evidence",
  "home",
  "locks",
  "logs",
  "node_modules",
  "previews",
  "project-workspaces",
  "projects",
  "providers",
  "provision",
  "release-scripts.noindex",
  "release.noindex",
  "reports",
  "runtime",
  "scratch",
  "tools",
  "transfers",
  "updates",
  "userdata",
  "verify",
  "voice",
  "worktrees",
]);

/** Entries that mark a folder as the identity home of an install. */
const IDENTITY_MARKERS = ["userdata", "statev2.sqlite"] as const;

/**
 * Names of machine folders: `m` and a number (`m4`, `m5`). Any other child of
 * the home (an agent's temp folder, a checkout dropped there) is unknown data,
 * so its `scratch` folder is never a root unless the caller names it.
 */
export const MACHINE_FOLDER_PATTERN = /^m\d{1,3}$/;

/**
 * The layout root for `baseDir`: its parent when that is the app's home
 * folder, so the identities beside it count too, else `baseDir` itself.
 */
export function appHomeRoot(baseDir: string): string {
  const resolved = NodePath.resolve(baseDir);
  const parent = NodePath.dirname(resolved);
  return APP_HOME_FOLDER_NAMES.has(NodePath.basename(parent)) ? parent : resolved;
}

/**
 * The machine folder a scratch root sits in (`m4` for `<...>/m4/scratch`),
 * read from its real path first, then from the path it is reached by; null
 * when neither sits in a folder named like a machine. A primary root can be
 * one too: `<home>/scratch` linked to `<home>/m5/scratch`, or a fleet
 * install whose base folder is `<home>/m4`.
 */
export function scratchRootMachine(root: Pick<ScratchRoot, "spellings">): string | null {
  for (const spelling of root.spellings) {
    const name = NodePath.basename(NodePath.dirname(spelling));
    if (MACHINE_FOLDER_PATTERN.test(name)) return name;
  }
  return null;
}

export interface ScratchRoot {
  /** The canonical real path. */
  readonly path: string;
  /** As reached from the configured base folder, inside the layout root. */
  readonly given: string;
  /** Spellings to match live paths against: the real path first, then `given`. */
  readonly spellings: ReadonlyArray<string>;
  /** `<baseDir>/scratch`, the Scratch project's own folder. */
  readonly primary: boolean;
  /** Its own walk part, so same-named children of two roots never mix. */
  readonly key: string;
}

export interface SkippedScratchRoot {
  readonly path: string;
  readonly reason: string;
}

export interface ScratchRootsFound {
  /** The primary root first when it exists, then the others by path. */
  readonly roots: ReadonlyArray<ScratchRoot>;
  readonly skipped: ReadonlyArray<SkippedScratchRoot>;
}

/** The subset of `node:fs/promises` discovery reads; tests inject device numbers. */
export interface ScratchRootsFs {
  readonly lstat: (path: string) => Promise<{
    readonly dev: number | bigint;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }>;
  readonly realpath: (path: string) => Promise<string>;
  readonly readdir: (path: string) => Promise<ReadonlyArray<string>>;
}

const nodeFs: ScratchRootsFs = {
  lstat: (path) => NodeFS.promises.lstat(path),
  realpath: (path) => NodeFS.promises.realpath(path),
  readdir: (path) => NodeFS.promises.readdir(path),
};

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

const unique = (values: ReadonlyArray<string>) => [...new Set(values)];

/** Why `folder` is or may be an install's identity home, or null when it is none. */
async function identityOf(fs: ScratchRootsFs, folder: string): Promise<string | null> {
  for (const marker of IDENTITY_MARKERS) {
    const found = await fs.lstat(NodePath.join(folder, marker)).then(
      () => "another install keeps its chats there",
      (cause: unknown) => {
        const code = errorCode(cause);
        return code === "ENOENT" || code === "ENOTDIR" ? null : "it cannot be read";
      },
    );
    if (found !== null) return found;
  }
  return null;
}

/**
 * Finds every scratch root of the home `baseDir` belongs to. Never rejects:
 * anything it cannot read is skipped with its reason.
 *
 * Machine roots fail closed in three more ways. Only folders named like a
 * machine (`MACHINE_FOLDER_PATTERN`, or a name in `machineFolderNames`) count.
 * When another install lives in the home (the home itself on a fleet install,
 * or any child that is not a part of the layout holds `userdata` or
 * `statev2.sqlite`, or that cannot be read), no machine root counts at all:
 * that install's threads may work in any shared scratch folder, and its
 * chats are in a database this install does not read.
 */
export async function discoverScratchRoots(input: {
  readonly baseDir: string;
  readonly fs?: ScratchRootsFs;
  /** More machine folder names, beside the `m<number>` pattern (from the fleet list, say). */
  readonly machineFolderNames?: ReadonlyArray<string>;
}): Promise<ScratchRootsFound> {
  const fs = input.fs ?? nodeFs;
  const machineNames = new Set(input.machineFolderNames ?? []);
  const isMachineName = (name: string) =>
    MACHINE_FOLDER_PATTERN.test(name) || machineNames.has(name);
  const roots: Array<ScratchRoot> = [];
  const skipped: Array<SkippedScratchRoot> = [];
  const skip = (path: string, reason: string) => skipped.push({ path, reason });
  const baseDir = NodePath.resolve(input.baseDir);
  const baseReal = await fs.realpath(baseDir).catch(() => null);

  const primaryGiven = NodePath.join(baseDir, "scratch");
  const primaryReal = await fs.realpath(primaryGiven).catch(() => null);
  if (primaryReal !== null) {
    const isFolder = await fs.lstat(primaryReal).then(
      (stat) => stat.isDirectory(),
      () => false,
    );
    if (isFolder)
      roots.push({
        path: primaryReal,
        given: primaryGiven,
        spellings: unique([primaryReal, primaryGiven]),
        primary: true,
        key: SCRATCH_PART_KEY,
      });
    else skip(primaryGiven, "it is not a folder");
  }

  const home = appHomeRoot(baseDir);
  const homeReal = await fs.realpath(home).catch(() => null);
  if (homeReal === null) return { roots, skipped };
  const homeDev = await fs.lstat(homeReal).then(
    (stat) => stat.dev,
    () => null,
  );
  if (homeDev === null) {
    skip(home, "the home folder cannot be read");
    return { roots, skipped };
  }
  const names = await fs.readdir(homeReal).then(
    (found) => [...found].toSorted(),
    () => null,
  );
  if (names === null) {
    skip(home, "the home folder cannot be listed");
    return { roots, skipped };
  }

  /** Machine folders: the home itself (fleet installs only), then children named like a machine. */
  const owners: Array<{ readonly real: string; readonly given: string }> = [];
  if (homeReal !== baseReal) owners.push({ real: homeReal, given: home });
  // Installs beside this one, by the folder that holds them.
  let otherInstall: string | null =
    homeReal !== baseReal && (await identityOf(fs, homeReal)) !== null ? homeReal : null;
  for (const name of names) {
    if (name.startsWith(".") || LAYOUT_NAMES.has(name)) continue;
    const real = NodePath.join(homeReal, name);
    if (real === baseReal) continue;
    if (otherInstall === null && (await identityOf(fs, real)) !== null) otherInstall = real;
    if (isMachineName(name)) {
      owners.push({ real, given: NodePath.join(home, name) });
      continue;
    }
    // Unknown data: logged when it holds a scratch folder, never swept.
    const held = await fs.lstat(NodePath.join(real, "scratch")).then(
      () => true,
      () => false,
    );
    if (held) skip(NodePath.join(real, "scratch"), "its folder is not named like a machine folder");
  }

  for (const owner of owners) {
    if (owner.real !== homeReal) {
      const stat = await fs.lstat(owner.real).catch(() => null);
      if (stat === null) {
        skip(owner.real, "it cannot be read");
        continue;
      }
      if (stat.isSymbolicLink()) {
        skip(owner.real, "it is a symbolic link");
        continue;
      }
      if (!stat.isDirectory()) continue;
      if (stat.dev !== homeDev) {
        skip(owner.real, "it is on another volume");
        continue;
      }
    }
    const scratch = NodePath.join(owner.real, "scratch");
    const identity = await identityOf(fs, owner.real);
    const stat = await fs.lstat(scratch).then(
      (value) => value,
      (cause: unknown) => (errorCode(cause) === "ENOENT" ? "missing" : ("unreadable" as const)),
    );
    if (stat === "missing") continue;
    if (identity !== null) {
      skip(scratch, identity);
      continue;
    }
    if (otherInstall !== null) {
      skip(scratch, `another install beside this one may use it (${otherInstall})`);
      continue;
    }
    if (stat === "unreadable") {
      skip(scratch, "it cannot be read");
      continue;
    }
    if (stat.isSymbolicLink()) {
      skip(scratch, "it is a symbolic link");
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (stat.dev !== homeDev) {
      skip(scratch, "it is on another volume");
      continue;
    }
    // Nothing above it may be a link either: the real path must be the path itself.
    const real = await fs.realpath(scratch).catch(() => null);
    if (real !== scratch) {
      skip(scratch, "it is reached through a symbolic link");
      continue;
    }
    if (roots.some((root) => root.path === real)) continue;
    const given = NodePath.join(owner.given, "scratch");
    roots.push({
      path: real,
      given,
      spellings: unique([real, given]),
      primary: false,
      key: `${SCRATCH_PART_KEY}:${NodePath.relative(homeReal, real)}`,
    });
  }
  return { roots, skipped };
}

/**
 * The scratch roots besides `<baseDir>/scratch`, as real paths: for passes
 * that already cover the primary root (the clone dependency prune, the
 * orphan worktree sweep).
 */
export async function machineScratchRoots(baseDir: string): Promise<ReadonlyArray<string>> {
  const found = await discoverScratchRoots({ baseDir });
  return found.roots.filter((root) => !root.primary).map((root) => root.path);
}

/** `discoverScratchRoots` as an Effect; never fails. */
export const scratchRootsOf = (baseDir: string, fs?: ScratchRootsFs) =>
  Effect.promise(() => discoverScratchRoots(fs === undefined ? { baseDir } : { baseDir, fs }));

/**
 * Why the machine scratch root `rootPath` (a real path) is no root any more,
 * or null while discovery still finds it: for the last checks before a
 * removal, so an install, a link or a volume that appeared since the pass
 * started keeps the folder. Never fails.
 */
export const scratchRootCheck = (baseDir: string, rootPath: string, fs?: ScratchRootsFs) =>
  scratchRootsOf(baseDir, fs).pipe(
    Effect.map(({ roots, skipped }): string | null => {
      if (roots.some((root) => !root.primary && root.path === rootPath)) return null;
      const why = skipped.find(
        (entry) => entry.path === rootPath || entry.path === NodePath.dirname(rootPath),
      );
      return `its scratch folder is no longer a scratch root${why === undefined ? "" : `: ${why.reason}`}`;
    }),
  );

/**
 * The layout's parts with one children part per scratch root in place of the
 * single `scratch` part. The primary root keeps its configured path (the walk
 * resolves it); the others use their path as reached from the layout root.
 */
export function withScratchRoots(
  parts: ReadonlyArray<WalkPartInput>,
  roots: ReadonlyArray<ScratchRoot>,
): ReadonlyArray<WalkPartInput> {
  const index = parts.findIndex((part) => part.key === SCRATCH_PART_KEY);
  if (index === -1) return parts;
  const primary = parts[index]!;
  const extra = roots
    .filter((root) => !root.primary)
    .map((root): WalkPartInput => ({ key: root.key, paths: [root.given], children: true }));
  return [...parts.slice(0, index), primary, ...extra, ...parts.slice(index + 1)];
}

/** One `scratch` part holding every scratch root's bytes, for the report clients see. */
export function mergeScratchParts(
  parts: ReadonlyArray<WalkPartResult>,
): ReadonlyArray<WalkPartResult> {
  const isScratch = (key: string) =>
    key === SCRATCH_PART_KEY || key.startsWith(`${SCRATCH_PART_KEY}:`);
  const scratch = parts.filter((part) => isScratch(part.key));
  if (scratch.length <= 1 && scratch.every((part) => part.key === SCRATCH_PART_KEY)) return parts;
  const merged: WalkPartResult = {
    key: SCRATCH_PART_KEY,
    bytes: scratch.reduce((sum, part) => sum + part.bytes, 0),
    checkouts: scratch.reduce((sum, part) => sum + part.checkouts, 0),
    children: [],
  };
  const first = parts.findIndex((part) => isScratch(part.key));
  const rest = parts.filter((part) => !isScratch(part.key));
  return [...rest.slice(0, first), merged, ...rest.slice(first)];
}

/** Object folders checks copies read from, and whether every list was read. */
export interface ScratchBorrowers {
  readonly objects: ReadonlyArray<string>;
  /** Why some list could not be read; null when every one was. */
  readonly unreadable: string | null;
}

/** Why a scratch folder must stay for the checks copies, read for the person. */
export const BORROWED_OBJECTS_REASON = "a checks copy reads Git objects from it";

/** The homes whose `verify` folder holds checks copies: the layout root and the base folder. */
export const borrowerHomes = (baseDir: string): ReadonlyArray<string> =>
  unique([appHomeRoot(baseDir), NodePath.resolve(baseDir)]);

const readText = (path: string) =>
  NodeFS.promises.readFile(path, "utf8").then(
    (text): string | null => text,
    (cause: unknown) => {
      if (errorCode(cause) === "ENOENT" || errorCode(cause) === "ENOTDIR") return null;
      throw cause;
    },
  );

/** The alternates files of one checks copy: its `.git` folder, a `.git` file's Git folder, or a bare copy. */
async function alternatesFiles(copy: string): Promise<ReadonlyArray<string>> {
  const files = [NodePath.join(copy, "objects", "info", "alternates")];
  const dotGit = NodePath.join(copy, ".git");
  const stat = await NodeFS.promises.lstat(dotGit).catch((cause: unknown) => {
    if (errorCode(cause) === "ENOENT") return null;
    throw cause;
  });
  if (stat === null) return files;
  if (stat.isDirectory()) return [...files, NodePath.join(dotGit, "objects", "info", "alternates")];
  if (!stat.isFile()) throw new Error(`${dotGit} is neither a folder nor a file`);
  const text = (await readText(dotGit)) ?? "";
  const match = /^gitdir: (.+)$/m.exec(text);
  if (match === null) throw new Error(`${dotGit} names no Git folder`);
  const gitDir = NodePath.resolve(copy, match[1]!.trim());
  const common = await readText(NodePath.join(gitDir, "commondir"));
  const objectsHome = common === null ? gitDir : NodePath.resolve(gitDir, common.trim());
  return [...files, NodePath.join(objectsHome, "objects", "info", "alternates")];
}

/** Git follows alternates of alternates this deep; so does the reader. */
const ALTERNATES_MAX_DEPTH = 5;

/**
 * The object folders one alternates file names, resolved (relative lines
 * against its own objects folder). Null when the file does not exist.
 */
async function alternatesTargets(file: string): Promise<ReadonlyArray<string> | null> {
  const text = await readText(file);
  if (text === null) return null;
  const objectsDir = NodePath.dirname(NodePath.dirname(file));
  const targets: Array<string> = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    // Git quotes unusual paths C-style; such a line is not read here.
    if (line.startsWith('"')) throw new Error(`${file} holds a quoted path`);
    targets.push(NodePath.resolve(objectsDir, line));
  }
  return targets;
}

/**
 * Reads `<home>/verify/<copy>` alternates for every home: the object folders
 * each copy borrows, by path and by real path when they exist, and the
 * folders those borrow in turn (Git follows such a chain). A copy reached
 * through a symbolic link is read through it; a link that cannot be followed
 * counts as unread. Never rejects; anything unread is named in `unreadable`,
 * which keeps every scratch folder.
 */
export async function readScratchBorrowers(
  homes: ReadonlyArray<string>,
): Promise<ScratchBorrowers> {
  const objects = new Set<string>();
  const problems: Array<string> = [];
  for (const home of unique(homes.map((entry) => NodePath.resolve(entry)))) {
    const verify = NodePath.join(home, "verify");
    let copies: ReadonlyArray<string>;
    try {
      copies = await NodeFS.promises.readdir(verify);
    } catch (cause) {
      if (errorCode(cause) !== "ENOENT") problems.push(`${verify} cannot be listed`);
      continue;
    }
    for (const name of [...copies].toSorted()) {
      const copy = NodePath.join(verify, name);
      try {
        // A link to a copy elsewhere borrows all the same; `stat` follows it and
        // throws when it cannot, which counts as unread.
        const kind = await NodeFS.promises.stat(copy);
        if (!kind.isDirectory()) continue;
        const first: Array<string> = [];
        for (const file of await alternatesFiles(copy))
          first.push(...((await alternatesTargets(file)) ?? []));
        let level: ReadonlyArray<string> = first;
        const seen = new Set<string>();
        for (let depth = 0; level.length > 0 && depth < ALTERNATES_MAX_DEPTH; depth += 1) {
          const next: Array<string> = [];
          for (const target of level) {
            if (seen.has(target)) continue;
            seen.add(target);
            objects.add(target);
            const real = await NodeFS.promises.realpath(target).catch(() => null);
            if (real !== null) objects.add(real);
            const chained = await alternatesTargets(NodePath.join(target, "info", "alternates"));
            next.push(...(chained ?? []));
          }
          level = next;
        }
      } catch (cause) {
        problems.push(
          `${copy}: ${cause instanceof Error ? cause.message : String(cause)}`.slice(0, 300),
        );
      }
    }
  }
  return {
    objects: [...objects].toSorted(),
    unreadable: problems.length === 0 ? null : problems.join("; "),
  };
}

/** Why `folder` (any of its spellings) must stay for the checks copies, or null. */
export function scratchBorrowReason(
  borrowers: ScratchBorrowers,
  spellings: ReadonlyArray<string>,
  foldCase: boolean,
): string | null {
  if (borrowers.unreadable !== null)
    return `a checks copy's list of borrowed Git objects could not be read (${borrowers.unreadable})`;
  const borrowed = borrowers.objects.some((target) =>
    spellings.some((spelling) => pathInside(spelling, target, foldCase)),
  );
  return borrowed ? BORROWED_OBJECTS_REASON : null;
}

/** Reads the borrowers again and decides `folder`; for the last checks before a removal. */
export const scratchBorrowCheck = (
  homes: ReadonlyArray<string>,
  foldCase: boolean,
  folder: string,
) =>
  Effect.promise(() => readScratchBorrowers(homes)).pipe(
    Effect.map((borrowers) => scratchBorrowReason(borrowers, [folder], foldCase)),
  );
