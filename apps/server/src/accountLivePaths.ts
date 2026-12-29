// @effect-diagnostics nodeBuiltinImport:off - small synchronous files read by the CLI and the storage cleanup alike.
/**
 * Paths the other Persi accounts on this computer use (2005). Each account's server keeps its
 * threads, projects and sessions in its own database, so a cleanup of a folder two accounts
 * share (a project's `scratch` clones) would see the other account's clones as unowned. Every
 * home therefore publishes what it keeps in `<root>/accounts/live-paths/<id>.json`, and a sweep
 * removes nothing while any other home's file is missing or unreadable, or stale while that
 * home's server may be running. A stopped extra account cannot change what it keeps.
 *
 * With one account there are no other homes: nothing is written or read.
 *
 * @module accountLivePaths
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ACCOUNT_HOMES_DIRECTORY,
  MAIN_ACCOUNT_ID,
  accountHome,
  accountListPath,
  isAccountHomeId,
  readAccountList,
} from "@specweave-studio/shared/accountHomes";

import { accountsOnComputer } from "./accountHome.ts";
import { pathInside, type ScratchLivePath } from "./scratchPrune.ts";
import { isProcessAlive } from "./serverRuntimeState.ts";
import { MERGED_CLONE_SWEEP_INTERVAL_MS } from "./storageCleanupState.ts";

const LIVE_PATHS_DIRECTORY = "live-paths";
/** Homes publish on every hourly sweep; three missed ones means the home's list may be out of date. */
export const LIVE_PATHS_STALE_MS = 3 * MERGED_CLONE_SWEEP_INTERVAL_MS;

const livePathsFile = (root: string, id: string) =>
  NodePath.join(root, ACCOUNT_HOMES_DIRECTORY, LIVE_PATHS_DIRECTORY, `${id}.json`);

/**
 * The other accounts' ids: the main account and every account home on disk, less this one. A
 * home the desktop's list does not name is left out when the list is readable; when it is not,
 * every home on disk counts. An account taken off the menu stays listed (`removed`): its data
 * still binds its folders for when it comes back.
 */
export function otherAccountHomes(baseDir: string): ReadonlyArray<string> {
  const { id, root } = accountsOnComputer(baseDir);
  let names: ReadonlyArray<string>;
  try {
    names = NodeFS.readdirSync(NodePath.join(root, ACCOUNT_HOMES_DIRECTORY), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory() && isAccountHomeId(entry.name))
      .map((entry) => entry.name);
  } catch {
    names = [];
  }
  let listed: ReadonlySet<string> | null = null;
  try {
    const accounts = readAccountList(NodeFS.readFileSync(accountListPath(root), "utf8"));
    if (accounts.length > 0) listed = new Set(accounts.map((account) => account.id));
  } catch {
    listed = null;
  }
  const homes = new Set(names.filter((name) => listed === null || listed.has(name)));
  if (id !== MAIN_ACCOUNT_ID) homes.add(MAIN_ACCOUNT_ID);
  homes.delete(id);
  return [...homes].toSorted();
}

/**
 * `path` and, when a link leads elsewhere, its real path: other homes build their candidates
 * from real roots, and a worktrees folder or the legacy root may be a link.
 */
function withRealPath(path: string): ReadonlyArray<string> {
  let real: string;
  try {
    real = NodeFS.realpathSync.native(path);
  } catch {
    try {
      const parent = NodeFS.realpathSync.native(NodePath.dirname(path));
      real = NodePath.join(parent, NodePath.basename(path));
    } catch {
      return [path];
    }
  }
  return real === path ? [path] : [path, real];
}

/** Writes what this home keeps, atomically, when another account home exists. */
export function publishLivePaths(
  baseDir: string,
  livePaths: ReadonlyArray<ScratchLivePath>,
  nowMs: number,
): void {
  if (otherAccountHomes(baseDir).length === 0) return;
  const { id, root } = accountsOnComputer(baseDir);
  const target = livePathsFile(root, id);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  const contents = {
    writtenAtMs: nowMs,
    livePaths: livePaths.map(({ paths, owner }) => ({ paths: paths.flatMap(withRealPath), owner })),
  };
  NodeFS.writeFileSync(temporary, `${JSON.stringify(contents)}\n`, { mode: 0o600 });
  NodeFS.renameSync(temporary, target);
}

export type OtherHomesLivePaths =
  | { readonly ok: true; readonly livePaths: ReadonlyArray<ScratchLivePath> }
  | { readonly ok: false; readonly reason: string };

function decodeLivePaths(
  text: string,
): { writtenAtMs: number; livePaths: ScratchLivePath[] } | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const { writtenAtMs, livePaths } = (value ?? {}) as Record<string, unknown>;
  if (typeof writtenAtMs !== "number" || !Array.isArray(livePaths)) return null;
  const decoded: ScratchLivePath[] = [];
  for (const entry of livePaths as ReadonlyArray<unknown>) {
    const { paths, owner } = (entry ?? {}) as Record<string, unknown>;
    if (typeof owner !== "string" || !Array.isArray(paths)) return null;
    if (!paths.every((path) => typeof path === "string" && NodePath.isAbsolute(path))) return null;
    decoded.push({ paths: paths as string[], owner });
  }
  return { writtenAtMs, livePaths: decoded };
}

/**
 * Whether the server of account `id` may be running. The main account's always may: it may be
 * the installed service. An extra account's runs while its runtime record names a live process;
 * the server removes the record when it stops, and a crash leaves one whose process is gone.
 */
function homeServerMayRun(root: string, id: string): boolean {
  if (id === MAIN_ACCOUNT_ID) return true;
  const record = NodePath.join(accountHome(root, id), "userdata", "server-runtime.json");
  let pid: unknown;
  try {
    pid = (JSON.parse(NodeFS.readFileSync(record, "utf8")) as { pid?: unknown } | null)?.pid;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return !(typeof pid === "number" && Number.isInteger(pid) && pid > 1) || isProcessAlive(pid);
}

/**
 * Whether account `id`'s home holds nothing that could bind a folder: no database and no server
 * that may be running. An "Add account" cancelled before its server started leaves such a home.
 * Checked by name only: the database is never opened here.
 */
function homeHoldsNothing(root: string, id: string): boolean {
  if (id === MAIN_ACCOUNT_ID) return false;
  const home = accountHome(root, id);
  const database = ["userdata", "dev"].some((folder) =>
    NodeFS.existsSync(NodePath.join(home, folder, "statev2.sqlite")),
  );
  return !database && !homeServerMayRun(root, id);
}

type HomeLivePaths =
  | {
      readonly state: "ok";
      readonly writtenAtMs: number;
      readonly livePaths: ReadonlyArray<ScratchLivePath>;
    }
  | { readonly state: "empty" }
  | { readonly state: "missing"; readonly file: string }
  | { readonly state: "unreadable"; readonly file: string };

/** One other home's file, its owners labelled `account <id>: `. "empty" is a home that holds nothing. */
function readHomeLivePaths(root: string, id: string): HomeLivePaths {
  const file = livePathsFile(root, id);
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && homeHoldsNothing(root, id))
      return { state: "empty" };
    return { state: "missing", file };
  }
  const decoded = decodeLivePaths(text);
  if (decoded === null) return { state: "unreadable", file };
  return {
    state: "ok",
    writtenAtMs: decoded.writtenAtMs,
    livePaths: decoded.livePaths.map((entry) => ({
      paths: entry.paths,
      owner: `account ${id}: ${entry.owner}`,
    })),
  };
}

/** What the other homes keep; not ok when a running one has not said so recently. */
export function readOtherHomesLivePaths(baseDir: string, nowMs: number): OtherHomesLivePaths {
  const { root } = accountsOnComputer(baseDir);
  const livePaths: ScratchLivePath[] = [];
  for (const id of otherAccountHomes(baseDir)) {
    const home = readHomeLivePaths(root, id);
    if (home.state === "empty") continue;
    if (home.state === "missing") {
      return {
        ok: false,
        reason: `account ${id} has not published the folders it uses (${home.file})`,
      };
    }
    if (home.state === "unreadable") return { ok: false, reason: `cannot read ${home.file}` };
    if (!(nowMs - home.writtenAtMs < LIVE_PATHS_STALE_MS) && homeServerMayRun(root, id)) {
      return {
        ok: false,
        reason: `the folders account ${id} uses were last published too long ago`,
      };
    }
    livePaths.push(...home.livePaths);
  }
  return { ok: true, livePaths };
}

export class OtherHomesUnknownError extends Schema.TaggedError<OtherHomesUnknownError>()(
  "OtherHomesUnknownError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `${this.reason}, so nothing is removed`;
  }
}

/**
 * The other homes' paths, failing when they cannot be read: a sweep that checked them before
 * must not go on as if the other homes used nothing once they turn unreadable.
 */
export const livePathsOrFail = (others: OtherHomesLivePaths) =>
  others.ok
    ? Effect.succeed(others.livePaths)
    : Effect.fail(new OtherHomesUnknownError({ reason: others.reason }));

/** `cloneSweepLivePaths`' project owners, as readOtherHomesLivePaths labels them. */
const PROJECT_OWNER = /^account [a-z0-9]+: project /u;

/**
 * Whether another home uses `folder`, or may: unknown, a live path in it, or a thread, session
 * or terminal around it. A project counts only from inside, as for this home's own projects.
 */
export const otherHomeUses = (
  others: OtherHomesLivePaths,
  folder: string,
  foldCase: boolean,
): boolean =>
  !others.ok ||
  others.livePaths.some(({ paths, owner }) =>
    paths.some(
      (live) =>
        pathInside(folder, live, foldCase) ||
        (!PROJECT_OWNER.test(owner) && pathInside(live, folder, foldCase)),
    ),
  );

/**
 * The other homes with a project at, inside or around one of `folderSpellings` (a nested
 * repository and its umbrella share one checkout), and those whose file is missing or cannot
 * be read. A stale file still counts: projects outlive the hourly publish. An account taken off
 * the menu does not. Only homes are returned, never what else they keep.
 */
export function otherHomesUsingFolder(
  baseDir: string,
  folderSpellings: ReadonlyArray<string>,
  foldCase: boolean,
): { readonly using: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> } {
  const { root } = accountsOnComputer(baseDir);
  const using: string[] = [];
  const unknown: string[] = [];
  // An account taken off the menu keeps its file for the sweeps, but nobody works in it.
  let removed: ReadonlySet<string> = new Set();
  try {
    const accounts = readAccountList(NodeFS.readFileSync(accountListPath(root), "utf8"));
    removed = new Set(accounts.filter((account) => account.removed).map(({ id }) => id));
  } catch {
    // No readable list: every home counts.
  }
  for (const id of otherAccountHomes(baseDir)) {
    if (removed.has(id)) continue;
    const home = readHomeLivePaths(root, id);
    if (home.state === "empty") continue;
    if (home.state !== "ok") {
      unknown.push(id);
      continue;
    }
    const shares = home.livePaths.some(
      ({ paths, owner }) =>
        PROJECT_OWNER.test(owner) &&
        paths.some((project) =>
          folderSpellings.some(
            (folder) =>
              pathInside(folder, project, foldCase) || pathInside(project, folder, foldCase),
          ),
        ),
    );
    if (shares) using.push(id);
  }
  return { using, unknown };
}
