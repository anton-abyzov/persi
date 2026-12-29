// @effect-diagnostics nodeBuiltinImport:off - walks folders and stats Git's own files without following links, as worktreeCleanupWalks.ts does.
/**
 * Dependency installs and generated output of folders nothing has used for
 * three days, for the storage cleanup worker (storageCleanup.ts) and the
 * `storage idle` command, which prints the same plan and removes nothing
 * unless asked.
 *
 * The chat worktree pass (worktreeCleanupSweep.ts) already prunes
 * `node_modules` from a kept chat worktree. On one Mac it removed nothing in
 * a day, and its own log said why: 112 GiB of installs sat in worktrees no
 * chat records, which only the orphan pass sees, and that pass prunes
 * installs of finished work alone; 91 GiB were in folders used within three
 * days; the folders that did pass had no install left, only build output the
 * rule did not cover; and 102 chat folders had no worktree left at all. So
 * this module covers what that pass cannot:
 *
 * - a linked worktree no chat records, whatever its branch state: an install
 *   is ignored by Git, so removing it loses no commit and no file Git lists;
 * - a chat's folder with no worktree left in it, where only `node_modules`
 *   may go, and only when no repository inside it has changes or commits on
 *   no remote. What remains is offered in Settings > Machines > Storage >
 *   Reclaim (reclaimLeftoverOffers.ts), never removed here;
 * - generated output on the allowlist below, in both and in chat worktrees.
 *
 * Nothing here decides on a name alone. A target is a directory Git lists as
 * ignored (or, with no repository around it, one named `node_modules` beside
 * a `package.json` or a lockfile), is
 * set aside under another name, checked for open files, walked for secrets,
 * nested repositories, links out and (generated output) media, and removed
 * only if it is still the same directory with the same content. `build/` and
 * `out/` never go: people keep screenshots and results in them. Tracked
 * files and untracked files Git does not ignore are never touched.
 *
 * Idle means every clock agrees: no chat on the folder is at work or waits
 * for anything, no process works in it, and the newest of its chats'
 * activity, each repository's `HEAD`, index and reflog, the files Git status
 * lists as changed, anything outside a repository, and the targets' own
 * changes is three days old. A change is the newer of mtime and ctime. An
 * unknown reading keeps it.
 *
 * @module idleRebuildablePrune
 */
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { olderThan } from "./failClosedAge.ts";
import { DEPENDENCY_IDLE_DAYS, DEPENDENCY_IDLE_MS } from "./finishedWorktrees.ts";
import { dependencyInstallPaths, newestReflogEntryMs } from "./orphanWorktrees.ts";
import { changedAt as defaultChangedAt } from "./scratchPrune.ts";
import type { CleanupRemoval } from "./storageCleanupState.ts";
import { pruneStagedDependencyInstalls } from "./worktreeCleanupRemoval.ts";
import { idleGeneratedKind, pruneStagedGeneratedFolders } from "./stagedGeneratedPrune.ts";
import { entriesOutsideMembers } from "./worktreeCleanupWalks.ts";
import type { GeneratedOutputKind } from "./worktreeGeneratedOutput.ts";
import type { openFilesUnder } from "./worktreeRemovalFailures.ts";

export const IDLE_REBUILDABLE_MS = DEPENDENCY_IDLE_MS;

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_OUTPUT_BYTES = 1024 * 1024;
const NESTED_FIND_DEPTH = 5;
const NESTED_FIND_LIMIT = 50_000;
/**
 * Entries read for the newest change of one folder: everything outside its
 * repositories and inside all its targets together. More has no reading.
 */
const RECENCY_WALK_LIMIT = 50_000;
/** Changed paths whose time is read; a repository with more has no reading. */
const CHANGED_PATH_LIMIT = 2_000;
const SIZE_WALK_LIMIT = 2_000_000;
const REFLOG_TAIL_BYTES = 4_096;

export type IdleRebuildableKind = "dependencies" | "generated";

export interface IdleRebuildableTarget {
  /** The repository, or the folder itself, the target is removed from. Real path. */
  readonly member: string;
  /** Path inside `member`, with forward slashes and no trailing slash. */
  readonly relative: string;
  readonly kind: IdleRebuildableKind;
  /** Present for generated output: how media in it counts. */
  readonly media?: GeneratedOutputKind;
  readonly path: string;
  /** Size as a disk usage walk reports it; null when not measured. */
  readonly apparentBytes: number | null;
  /** The part of it in files with no other hard link; absent when not measured. */
  readonly unsharedBytes?: number | null;
}

/** Which rule a folder falls under. */
export type IdleRebuildableRule =
  /** A linked worktree no chat records. */
  | "orphan-worktree"
  /** A worktree, or a set of them, a chat records: the chat worktree pass prunes it. */
  | "chat-worktree"
  /** A chat's folder with no worktree left in it. */
  | "folder-without-git"
  /** A linked worktree in a scratch folder, which the chat worktree pass never reaches. */
  | "scratch-worktree";

export interface IdleRebuildableDecision {
  readonly folder: string;
  /** Where it was found, for deciding it again before anything goes. */
  readonly candidate: IdleRebuildableCandidate;
  readonly rule: IdleRebuildableRule;
  readonly action: "prune" | "keep";
  readonly reason: string;
  /** The newest sign of use; null when unknown. */
  readonly lastUsedAt: number | null;
  readonly targets: ReadonlyArray<IdleRebuildableTarget>;
}

/** How chats, sessions, terminals, projects and other accounts use one folder. */
export interface IdleFolderUse {
  /** Why it must stay, in words a person reads; null when nothing uses it. */
  readonly blocker: string | null;
  /**
   * The newest activity of the chats that record it. Null when one of them
   * has no reading; undefined when no chat records it.
   */
  readonly chatActivityAt: number | null | undefined;
}

export interface IdleRebuildableContext {
  /** The managed worktree folders, as canonical paths. */
  readonly roots: ReadonlyArray<string>;
  /** Scratch folders, as canonical paths: only linked worktrees are looked at there. */
  readonly scratchRoots?: ReadonlyArray<string>;
  readonly now: number;
  readonly platform: NodeJS.Platform;
  /** Read again right before each removal. */
  readonly usage: (folder: string) => Promise<IdleFolderUse>;
  /** Working folders of running processes; null when they cannot be listed. */
  readonly processCwds: () => Promise<ReadonlyArray<string> | null>;
  /**
   * Also plan the folders the chat worktree pass prunes by itself, for the
   * dry run's totals. The worker leaves it off, so the two never race.
   */
  readonly includeChatWorktrees?: boolean;
  readonly idleMs?: number;
  readonly probeOpenFiles?: typeof openFilesUnder;
  /** The device a path is on; a test moves a folder to another volume with it. */
  readonly deviceOf?: (path: string) => Promise<bigint | null>;
  /**
   * When an entry last changed: the newer of its mtime and ctime by default,
   * so a restored or copied file that kept an old mtime still counts as new.
   * Tests can set mtimes but not ctimes.
   */
  readonly changedAt?: ChangedAt;
}

/** When an entry last changed, from its stat. */
export type ChangedAt = (stat: NodeFS.Stats) => number;

const USED_RECENTLY = `Used within the last ${DEPENDENCY_IDLE_DAYS} days: a chat, its Git index or HEAD, or a changed file.`;

const keep = (
  candidate: IdleRebuildableCandidate,
  rule: IdleRebuildableRule,
  reason: string,
  lastUsedAt: number | null = null,
): IdleRebuildableDecision => ({
  folder: candidate.folder,
  candidate,
  rule,
  action: "keep",
  reason,
  lastUsedAt,
  targets: [],
});

const posix = (relative: string) => relative.split(NodePath.sep).join("/");

function inside(root: string, target: string): boolean {
  const relative = NodePath.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

function git(cwd: string, args: ReadonlyArray<string>): Promise<string | null> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["-C", cwd, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        encoding: "utf8",
        // A read must never take the index lock from someone working there.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout) => resolve(error === null ? stdout : null),
    );
  });
}

const defaultDeviceOf = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).then(
    (stat) => stat.dev,
    () => null,
  );

/** The Git folder of a checkout: `.git` itself, or where a linked worktree's `.git` file points. */
export async function gitDirOf(
  repository: string,
): Promise<{ readonly gitDir: string; readonly linked: boolean } | null> {
  const dotGit = NodePath.join(repository, ".git");
  try {
    const stat = await NodeFSP.lstat(dotGit);
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) return { gitDir: dotGit, linked: false };
    if (!stat.isFile()) return null;
    const match = /^gitdir: (.+)$/m.exec(await NodeFSP.readFile(dotGit, "utf8"));
    const target = match?.[1]?.trim() ?? "";
    if (target === "") return null;
    return {
      gitDir: NodePath.resolve(repository, target),
      linked: /[\\/]worktrees[\\/][^\\/]+$/.test(target),
    };
  } catch {
    return null;
  }
}

/**
 * When someone last worked in a checkout, from the files Git rewrites as they
 * do: `HEAD` (a checkout or a commit on a detached head), the index (an add,
 * a commit, a merge, a stash) and the newest reflog entry. The reflog file's
 * own time is no reading: `git gc` rewrites every worktree's at once. Null
 * when `HEAD` cannot be read or a reflog cannot be parsed, which never counts
 * as idle.
 */
export async function gitActivityAt(
  gitDir: string,
  timeOf: ChangedAt = defaultChangedAt,
): Promise<number | null> {
  let newest: number;
  try {
    newest = timeOf(await NodeFSP.stat(NodePath.join(gitDir, "HEAD")));
  } catch {
    return null;
  }
  try {
    newest = Math.max(newest, timeOf(await NodeFSP.stat(NodePath.join(gitDir, "index"))));
  } catch (cause) {
    // A checkout that never staged anything has no index.
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  try {
    const handle = await NodeFSP.open(NodePath.join(gitDir, "logs", "HEAD"), "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, REFLOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const tail = buffer.toString("utf8");
      const entry = newestReflogEntryMs(tail);
      // An expired reflog is empty; one that cannot be parsed is no reading.
      if (entry === null && tail.trim() !== "") return null;
      if (entry !== null) newest = Math.max(newest, entry);
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return Number.isFinite(newest) ? newest : null;
}

/**
 * The newest change among the files Git status lists as changed or new: a
 * person editing for days without a commit moves neither `HEAD` nor the
 * index. Zero when nothing is listed; null when Git gave no answer or lists
 * more paths than are read.
 */
export async function changedFilesActivityAt(
  repository: string,
  timeOf: ChangedAt = defaultChangedAt,
): Promise<number | null> {
  const status = await git(repository, [
    "status",
    "--porcelain=v1",
    "-z",
    // Each new file by itself: an edit inside a new folder does not move the folder's own time.
    "--untracked-files=all",
    "--ignore-submodules=all",
  ]);
  if (status === null) return null;
  const entries = status.split("\0").filter((entry) => entry !== "");
  if (entries.length > CHANGED_PATH_LIMIT) return null;
  let newest = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const code = entry.slice(0, 2);
    // A rename or copy is followed by the path it came from, which is gone or unchanged.
    if (/[RC]/u.test(code)) index += 1;
    try {
      const stat = await NodeFSP.lstat(NodePath.join(repository, entry.slice(3)));
      newest = Math.max(newest, timeOf(stat));
    } catch (cause) {
      // A deleted file has no time of its own; the index holds the deletion once staged.
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return newest;
}

/**
 * Files beside a `node_modules` folder that show a package manager made it:
 * the manifest or a lockfile. A folder merely named `node_modules` without
 * one may be anything, and is never treated as an install.
 */
const INSTALL_MANIFESTS = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

async function hasInstallManifest(dir: string): Promise<boolean> {
  for (const name of INSTALL_MANIFESTS) {
    const stat = await NodeFSP.lstat(NodePath.join(dir, name)).catch(() => null);
    if (stat?.isFile() === true) return true;
  }
  return false;
}

/**
 * Repositories inside a folder, and `node_modules` folders outside any of
 * them that sit beside a manifest or a lockfile, by a bounded walk that
 * follows no link and opens neither a repository nor an install. `complete`
 * is false when the walk ran out of entries or depth, or a folder could not
 * be read, so the folder is not fully known.
 */
export async function findNestedRepositories(folder: string): Promise<{
  readonly repositories: ReadonlyArray<string>;
  readonly looseInstalls: ReadonlyArray<string>;
  readonly complete: boolean;
}> {
  const repositories: Array<string> = [];
  const looseInstalls: Array<string> = [];
  let seen = 0;
  const pending: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: folder, depth: 0 },
  ];
  while (pending.length > 0) {
    const { dir, depth } = pending.pop()!;
    let dirents;
    try {
      dirents = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return { repositories, looseInstalls, complete: false };
    }
    for (const dirent of dirents) {
      seen += 1;
      if (seen > NESTED_FIND_LIMIT) return { repositories, looseInstalls, complete: false };
      if (!dirent.isDirectory() || dirent.name === ".git") continue;
      const target = NodePath.join(dir, dirent.name);
      if (dirent.name === "node_modules") {
        if (await hasInstallManifest(dir)) looseInstalls.push(target);
        continue;
      }
      const dotGit = await NodeFSP.lstat(NodePath.join(target, ".git")).catch(() => null);
      if (dotGit !== null) {
        repositories.push(target);
        continue;
      }
      // A folder deeper than this is not looked into, so a repository down
      // there with unsaved work would go unseen: the folder is not known.
      if (depth + 1 >= NESTED_FIND_DEPTH) return { repositories, looseInstalls, complete: false };
      pending.push({ dir: target, depth: depth + 1 });
    }
  }
  return {
    repositories: repositories.toSorted(),
    looseInstalls: looseInstalls.toSorted(),
    complete: true,
  };
}

/**
 * The submodule paths a checkout's index records (mode 160000), read from a
 * stream so a large index costs no memory. Null when Git gave no answer.
 */
function gitlinkPaths(repository: string): Promise<ReadonlyArray<string> | null> {
  return new Promise((resolve) => {
    const found: Array<string> = [];
    let rest = "";
    let settled = false;
    const finish = (value: ReadonlyArray<string> | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = NodeChildProcess.spawn("git", ["-C", repository, "ls-files", "--stage", "-z"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const records = (rest + chunk).split("\0");
      rest = records.pop() ?? "";
      for (const record of records) {
        // `<mode> <object> <stage>\t<path>`
        const tab = record.indexOf("\t");
        if (record.startsWith("160000 ") && tab !== -1) found.push(record.slice(tab + 1));
      }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 && rest === "" ? found : null));
  });
}

/**
 * Repositories inside a linked worktree. Only what Git does not track can
 * hold one: the folders it lists as untracked or as ignored, and the
 * submodules its index records. Tracked folders are never walked, so a deep
 * source tree costs nothing and leaves nothing unknown. Installs, and ignored
 * output on the idle list, are not walked here either: their removal walks
 * them for a repository first and keeps them if it finds one. The folders
 * listed are walked whole, without a depth limit; `complete` is false when
 * Git gave no answer, a listing is too long to trust, a folder could not be
 * read, or the walks pass their entry limit.
 */
export async function findWorktreeRepositories(worktree: string): Promise<{
  readonly repositories: ReadonlyArray<string>;
  readonly looseInstalls: ReadonlyArray<string>;
  readonly complete: boolean;
}> {
  const incomplete = { repositories: [], looseInstalls: [], complete: false };
  const listing = ["ls-files", "--others", "--exclude-standard", "--directory", "-z"];
  const [untracked, ignored, gitlinks] = await Promise.all([
    git(worktree, listing),
    git(worktree, [...listing, "--ignored"]),
    gitlinkPaths(worktree),
  ]);
  if (untracked === null || ignored === null || gitlinks === null) return incomplete;
  if (
    Buffer.byteLength(untracked) >= GIT_MAX_OUTPUT_BYTES ||
    Buffer.byteLength(ignored) >= GIT_MAX_OUTPUT_BYTES
  )
    return incomplete;
  const folders = (text: string) =>
    text.split("\0").filter((entry) => entry !== "" && entry.endsWith("/"));
  const pending: Array<string> = [
    ...folders(untracked),
    ...folders(ignored).filter(
      (entry) =>
        NodePath.posix.basename(entry) !== "node_modules" && idleGeneratedKind(entry) === null,
    ),
  ].map((entry) => NodePath.join(worktree, ...entry.slice(0, -1).split("/")));
  const repositories: Array<string> = [];
  for (const relative of gitlinks) {
    const target = NodePath.join(worktree, ...relative.split("/"));
    if ((await NodeFSP.lstat(NodePath.join(target, ".git")).catch(() => null)) !== null)
      repositories.push(target);
  }
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    if (!inside(worktree, dir)) return incomplete;
    if ((await NodeFSP.lstat(NodePath.join(dir, ".git")).catch(() => null)) !== null) {
      repositories.push(dir);
      continue;
    }
    let dirents;
    try {
      dirents = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return incomplete;
    }
    for (const dirent of dirents) {
      seen += 1;
      if (seen > NESTED_FIND_LIMIT) return incomplete;
      if (dirent.isDirectory() && dirent.name !== "node_modules")
        pending.push(NodePath.join(dir, dirent.name));
    }
  }
  return { repositories: repositories.toSorted(), looseInstalls: [], complete: true };
}

/**
 * Size of a folder as `du` reports it: allocated blocks of every file, a hard
 * link counted once, links not followed. Copies that share disk space (APFS
 * clones) count in full, so removing it may free less. Null past the limit.
 */
export async function apparentBytes(root: string, signal?: AbortSignal): Promise<number | null> {
  return (await measureRebuildable(root, signal))?.apparentBytes ?? null;
}

/**
 * `apparentBytes`, and how much of it is in files with no other hard link.
 * Where a package manager hard-links one stored file into every checkout,
 * removing one checkout's install frees about that much. A volume that clones
 * files instead (APFS) keeps one link per copy and still shares the space, so
 * there even this figure is more than the disk gains. Null past the limit.
 */
export async function measureRebuildable(
  root: string,
  signal?: AbortSignal,
): Promise<{ readonly apparentBytes: number; readonly unsharedBytes: number } | null> {
  const linked = new Set<string>();
  const pending = [root];
  let bytes = 0;
  let unshared = 0;
  let seen = 0;
  while (pending.length > 0) {
    if (signal?.aborted) return null;
    const folder = pending.pop()!;
    let dirents;
    try {
      dirents = await NodeFSP.readdir(folder, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const dirent of dirents) {
      seen += 1;
      if (seen > SIZE_WALK_LIMIT) return null;
      const target = NodePath.join(folder, dirent.name);
      const stat = await NodeFSP.lstat(target, { bigint: true }).catch(() => null);
      if (stat === null) continue;
      if (stat.nlink > 1n && !stat.isDirectory()) {
        const key = `${stat.dev}:${stat.ino}`;
        if (linked.has(key)) continue;
        linked.add(key);
      }
      const size = Number(stat.blocks > 0n ? stat.blocks * 512n : stat.size);
      bytes += size;
      if (stat.isDirectory() || stat.nlink === 1n) unshared += size;
      if (stat.isDirectory()) pending.push(target);
    }
  }
  return { apparentBytes: bytes, unsharedBytes: unshared };
}

/**
 * The rebuildable directories Git lists as ignored in one repository, without
 * those inside the repositories nested in it. Null when Git gave no answer or
 * the listing is too long to trust.
 */
export async function listIdleRebuildable(
  repository: string,
  nested: ReadonlyArray<string>,
): Promise<ReadonlyArray<Omit<IdleRebuildableTarget, "apparentBytes">> | null> {
  const listed = await git(repository, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  if (listed === null || Buffer.byteLength(listed) >= GIT_MAX_OUTPUT_BYTES) return null;
  let entries: ReadonlyArray<string>;
  try {
    entries = await entriesOutsideMembers(
      repository,
      listed.split("\0").filter((entry) => entry !== ""),
      nested.map((other) => posix(NodePath.relative(repository, other))),
    );
  } catch {
    return null;
  }
  const targets: Array<Omit<IdleRebuildableTarget, "apparentBytes">> = [];
  for (const relative of dependencyInstallPaths(entries.join("\0")))
    targets.push({
      member: repository,
      relative,
      kind: "dependencies",
      path: NodePath.join(repository, ...relative.split("/")),
    });
  for (const entry of entries) {
    const media = idleGeneratedKind(entry);
    if (media === null) continue;
    const relative = entry.slice(0, -1);
    targets.push({
      member: repository,
      relative,
      kind: "generated",
      media,
      path: NodePath.join(repository, ...relative.split("/")),
    });
  }
  return targets;
}

/**
 * Why a repository in a folder without a worktree keeps the folder's
 * installs; null when it and every checked-out submodule in it are clean and
 * pushed.
 */
async function unsavedWorkIn(repository: string): Promise<string | null> {
  const own = await unsavedWorkOf(repository);
  if (own !== null) return own;
  // A submodule's own commits and stashes show in no status of the
  // repository around it. Submodules that are not checked out are skipped.
  const submodules = await git(repository, [
    "submodule",
    "foreach",
    "--recursive",
    "--quiet",
    "printf '%s\\0' \"$displaypath\"",
  ]);
  if (submodules === null) return "Git gave no answer";
  for (const relative of submodules.split("\0").filter((entry) => entry !== "")) {
    const unsaved = await unsavedWorkOf(NodePath.join(repository, ...relative.split("/")));
    if (unsaved !== null) return `has a submodule, ${relative}, that ${unsaved}`;
  }
  return null;
}

async function unsavedWorkOf(repository: string): Promise<string | null> {
  // Submodules count too: an edit or a new commit in one is listed as a change.
  const status = await git(repository, ["status", "--porcelain=v1", "-z"]);
  if (status === null) return "Git gave no answer";
  if (status !== "") return "has changes that are not committed";
  const remotes = await git(repository, ["remote"]);
  if (remotes === null) return "Git gave no answer";
  // With no remote its commits exist nowhere else.
  if (remotes.trim() === "") return "has no remote";
  // Every local branch and tag, and HEAD for a detached checkout: work on
  // another branch, or kept only by a tag, is as unsaved as work on the
  // current one.
  const unpushed = await git(repository, [
    "rev-list",
    "--count",
    "--branches",
    "--tags",
    "HEAD",
    "--not",
    "--remotes",
  ]);
  if (unpushed === null || !/^\d+$/.test(unpushed.trim())) return "Git gave no answer";
  if (unpushed.trim() !== "0") return "has commits on no remote";
  const stash = await git(repository, ["stash", "list"]);
  if (stash === null) return "Git gave no answer";
  return stash.trim() === "" ? null : "has a stash";
}

/** Whether a set manifest beside the folder names a member that still exists there. */
async function hasLivingSetMember(folder: string): Promise<boolean | null> {
  const manifest = NodePath.join(
    NodePath.dirname(folder),
    `.${NodePath.basename(folder)}.worktree-set.json`,
  );
  let text: string;
  try {
    text = await NodeFSP.readFile(manifest, "utf8");
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  try {
    const members = (JSON.parse(text) as { members?: ReadonlyArray<{ relativePath?: unknown }> })
      .members;
    if (!Array.isArray(members)) return null;
    for (const member of members) {
      if (typeof member.relativePath !== "string") return null;
      const target = NodePath.join(folder, member.relativePath);
      if ((await NodeFSP.lstat(NodePath.join(target, ".git")).catch(() => null)) !== null)
        return true;
    }
    return false;
  } catch {
    return null;
  }
}

/**
 * Folders the rule looks at: direct children of a managed worktree folder, or
 * one level down (`<project>/<name>`), as the orphan pass walks them. A child
 * with a `.git` file is a linked worktree; one without is looked at as a
 * chat's folder when it sits one level down, or when it holds no folders of
 * its own to look into.
 */
export interface IdleRebuildableCandidate {
  readonly folder: string;
  readonly root: string;
  /** In a scratch folder, where a folder without `.git` is an agent's own and never looked at. */
  readonly scratch?: boolean;
}

async function candidateFolders(
  roots: ReadonlyArray<string>,
  scratch: boolean,
): Promise<ReadonlyArray<IdleRebuildableCandidate>> {
  const found: Array<IdleRebuildableCandidate> = [];
  const visit = async (root: string, directory: string, depth: number): Promise<void> => {
    let names: ReadonlyArray<string>;
    try {
      names = await NodeFSP.readdir(directory);
    } catch {
      return;
    }
    for (const name of names.toSorted()) {
      // A folder another pass has set aside, or one of ours.
      if (name.startsWith(".")) continue;
      const target = NodePath.join(directory, name);
      const stat = await NodeFSP.lstat(target).catch(() => null);
      if (stat === null || !stat.isDirectory()) continue;
      const dotGit = await NodeFSP.lstat(NodePath.join(target, ".git")).catch(() => null);
      if (dotGit !== null ? !scratch || dotGit.isFile() : depth === 1 && !scratch)
        found.push(scratch ? { folder: target, root, scratch } : { folder: target, root });
      else if (dotGit === null && depth === 0) await visit(root, target, 1);
    }
  };
  for (const root of roots) await visit(root, root, 0);
  return found;
}

/** Decides one folder. Never changes anything on disk. */
export async function decideIdleRebuildable(
  candidate: IdleRebuildableCandidate,
  context: IdleRebuildableContext,
  options: { readonly measure?: boolean } = {},
): Promise<IdleRebuildableDecision> {
  const { folder, root } = candidate;
  const idleMs = context.idleMs ?? IDLE_REBUILDABLE_MS;
  const deviceOf = context.deviceOf ?? defaultDeviceOf;
  const timeOf = context.changedAt ?? defaultChangedAt;
  const ownGit = await gitDirOf(folder);
  const use = await context.usage(folder);
  const recorded = use.chatActivityAt !== undefined;
  const hasDotGit = (await NodeFSP.lstat(NodePath.join(folder, ".git")).catch(() => null)) !== null;
  const living = hasDotGit ? false : await hasLivingSetMember(folder);
  const rule: IdleRebuildableRule =
    candidate.scratch === true
      ? "scratch-worktree"
      : hasDotGit
        ? recorded
          ? "chat-worktree"
          : "orphan-worktree"
        : living === true
          ? "chat-worktree"
          : "folder-without-git";

  // Canonical roots: a folder reached through a link, or on another volume, is not ours to judge.
  const real = await NodeFSP.realpath(folder).catch(() => null);
  if (real === null || real !== folder || !inside(root, real) || real === root)
    return keep(candidate, rule, "It is reached through a symbolic link, or could not be read.");
  const [folderDevice, rootDevice] = await Promise.all([deviceOf(folder), deviceOf(root)]);
  if (folderDevice === null || rootDevice === null || folderDevice !== rootDevice)
    return keep(candidate, rule, "It is on another volume than its worktree folder.");
  if (hasDotGit && (ownGit === null || !ownGit.linked))
    return keep(candidate, rule, "It is a repository of its own, not a linked worktree.");
  if (living === null) return keep(candidate, rule, "Its worktree-set manifest could not be read.");
  if (rule === "chat-worktree" && context.includeChatWorktrees !== true)
    return keep(candidate, rule, "The chat worktree pass prunes it.");
  if (rule === "folder-without-git" && !recorded)
    return keep(candidate, rule, "No chat records it, so it is only offered in Reclaim.");
  if (use.blocker !== null) return keep(candidate, rule, use.blocker);
  const cwds = await context.processCwds();
  if (cwds === null)
    return keep(candidate, rule, "The list of running processes could not be read.");
  if (cwds.some((cwd) => inside(folder, cwd)))
    return keep(candidate, rule, "A process works in it.");
  if (ownGit !== null) {
    const locked = await NodeFSP.lstat(NodePath.join(ownGit.gitDir, "locked")).catch(() => null);
    if (locked !== null) return keep(candidate, rule, "It is locked (git worktree lock).");
  }

  // The cheap clocks first: a folder in use is kept before anything in it is walked.
  const recentlyUsed = (at: number | null | undefined) =>
    at !== undefined && at !== null && !olderThan(at, idleMs, context.now);
  const ownActivityAt = ownGit === null ? undefined : await gitActivityAt(ownGit.gitDir, timeOf);
  const early = [use.chatActivityAt, ownActivityAt].find(recentlyUsed);
  if (early !== undefined && early !== null) return keep(candidate, rule, USED_RECENTLY, early);

  const nested =
    ownGit === null ? await findNestedRepositories(folder) : await findWorktreeRepositories(folder);
  if (!nested.complete)
    return keep(candidate, rule, "It is too large to check, or part of it could not be read.");
  const repositories = [...(ownGit === null ? [] : [folder]), ...nested.repositories];

  const readings: Array<number | null> = [];
  if (recorded) readings.push(use.chatActivityAt ?? null);
  const targets: Array<Omit<IdleRebuildableTarget, "apparentBytes">> = [];
  for (const repository of repositories) {
    const gitDir = repository === folder ? ownGit : await gitDirOf(repository);
    if (gitDir === null)
      return keep(
        candidate,
        rule,
        `${posix(NodePath.relative(folder, repository)) || "It"}: its Git folder could not be read.`,
      );
    readings.push(
      repository === folder ? (ownActivityAt ?? null) : await gitActivityAt(gitDir.gitDir, timeOf),
      await changedFilesActivityAt(repository, timeOf),
    );
    if (rule === "folder-without-git") {
      const unsaved = await unsavedWorkIn(repository);
      if (unsaved !== null)
        return keep(
          candidate,
          rule,
          `A repository in it, ${posix(NodePath.relative(folder, repository))}, ${unsaved}.`,
        );
    }
    const inner = repositories.filter((other) => other !== repository && inside(repository, other));
    const listed = await listIdleRebuildable(repository, inner);
    if (listed === null)
      return keep(
        candidate,
        rule,
        `${posix(NodePath.relative(folder, repository)) || "It"}: Git gave no answer.`,
      );
    // Without a worktree only installs go: what else Git ignores there may be the chat's output.
    targets.push(
      ...(rule === "folder-without-git"
        ? listed.filter((target) => target.kind === "dependencies")
        : listed),
    );
  }
  const newerThan = context.now - idleMs;
  // One entry budget for every recency walk of this folder, however many targets it has.
  const budget: WalkBudget = { left: RECENCY_WALK_LIMIT };
  if (ownGit === null) {
    for (const install of nested.looseInstalls)
      targets.push({
        member: folder,
        relative: posix(NodePath.relative(folder, install)),
        kind: "dependencies",
        path: install,
      });
    // What lies in it outside any repository belongs to no Git clock: the
    // newest change anywhere in it counts as use. Repositories and the
    // targets have clocks of their own.
    readings.push(
      await newestChangeUnder(folder, {
        includeRoot: false,
        skip: new Set([...nested.repositories, ...nested.looseInstalls]),
        newerThan,
        timeOf,
        budget,
      }),
    );
  }

  // An install or a build run by hand moves no Git clock: the targets' own changes count as use.
  if (targets.length > 0)
    readings.push(await targetsLastChangedAt(targets, newerThan, timeOf, budget));

  if (readings.length === 0 || readings.includes(null))
    return keep(candidate, rule, "When it was last used is unknown.");
  const lastUsedAt = Math.max(...(readings as Array<number>));
  if (!olderThan(lastUsedAt, idleMs, context.now))
    return keep(candidate, rule, USED_RECENTLY, lastUsedAt);
  if (targets.length === 0) return keep(candidate, rule, "Nothing rebuildable in it.", lastUsedAt);

  const measured: Array<IdleRebuildableTarget> = [];
  for (const target of targets) {
    const size = options.measure === true ? await measureRebuildable(target.path) : null;
    measured.push({
      ...target,
      apparentBytes: size?.apparentBytes ?? null,
      ...(options.measure === true ? { unsharedBytes: size?.unsharedBytes ?? null } : {}),
    });
  }
  return {
    folder,
    candidate,
    rule,
    action: "prune",
    reason: `Idle for ${Math.floor((context.now - lastUsedAt) / 86_400_000)} days.`,
    lastUsedAt,
    targets: measured,
  };
}

/** Files a package manager rewrites on every install, inside `node_modules`. */
const INSTALL_MARKERS = [
  ".modules.yaml",
  ".package-lock.json",
  ".yarn-integrity",
  ".yarn-state.yml",
];

const vanished = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT";

/** Entries recency walks may still read; shared by every walk of one folder. */
interface WalkBudget {
  left: number;
}

/**
 * The newest change of anything under `root` (and of `root` itself with
 * `includeRoot`), read with lstat so no link is followed. Paths in `skip` are
 * neither dated nor walked. It stops at the first change newer than
 * `newerThan`, so a folder in use costs little. With `depth` it reads that
 * many levels (1: the direct entries). Every entry read counts against
 * `budget`. Zero for an empty folder; null when something cannot be read, a
 * time is not finite, or the budget runs out.
 */
async function newestChangeUnder(
  root: string,
  options: {
    readonly includeRoot: boolean;
    readonly skip?: ReadonlySet<string>;
    readonly newerThan: number;
    readonly timeOf: ChangedAt;
    readonly budget: WalkBudget;
    readonly depth?: number;
  },
): Promise<number | null> {
  const { budget } = options;
  const maxDepth = options.depth ?? Number.POSITIVE_INFINITY;
  let newest = 0;
  const note = (stat: NodeFS.Stats): boolean | null => {
    const at = options.timeOf(stat);
    if (!Number.isFinite(at)) return null;
    newest = Math.max(newest, at);
    return newest > options.newerThan;
  };
  if (options.includeRoot) {
    const stat = await NodeFSP.lstat(root).catch(() => null);
    if (stat === null) return null;
    const recent = note(stat);
    if (recent === null) return null;
    if (recent || !stat.isDirectory()) return newest;
  }
  const pending: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: root, depth: 0 },
  ];
  while (pending.length > 0) {
    const { dir, depth } = pending.pop()!;
    let names: ReadonlyArray<string>;
    try {
      names = await NodeFSP.readdir(dir);
    } catch (cause) {
      // A subfolder removed while walking has nothing left to date.
      if (dir !== root && vanished(cause)) continue;
      return null;
    }
    for (const name of names) {
      if (name === ".DS_Store") continue;
      const target = NodePath.join(dir, name);
      if (options.skip?.has(target) === true) continue;
      budget.left -= 1;
      if (budget.left < 0) return null;
      let stat: NodeFS.Stats;
      try {
        stat = await NodeFSP.lstat(target);
      } catch (cause) {
        if (vanished(cause)) continue;
        return null;
      }
      const recent = note(stat);
      if (recent === null) return null;
      if (recent) return newest;
      if (stat.isDirectory() && depth + 1 < maxDepth)
        pending.push({ dir: target, depth: depth + 1 });
    }
  }
  return newest;
}

/**
 * When an install last changed, cheaply: the folder itself, the records a
 * package manager rewrites on every install, and the direct entries of the
 * folder and of pnpm's `.pnpm` store in it. A full walk of an install is too
 * slow. Null when the folder or one of those listings cannot be read.
 */
async function installLastChangedAt(
  install: string,
  newerThan: number,
  timeOf: ChangedAt,
  budget: WalkBudget,
): Promise<number | null> {
  let newest: number;
  try {
    const stat = await NodeFSP.lstat(install);
    // A linked install is never removed through the link: its own time is all there is to read.
    if (stat.isSymbolicLink()) return timeOf(stat);
    newest = timeOf(stat);
  } catch {
    return null;
  }
  for (const name of INSTALL_MARKERS) {
    try {
      newest = Math.max(newest, timeOf(await NodeFSP.lstat(NodePath.join(install, name))));
    } catch (cause) {
      if (!vanished(cause)) return null;
    }
  }
  if (!Number.isFinite(newest)) return null;
  if (newest > newerThan) return newest;
  const store = NodePath.join(install, ".pnpm");
  const storeStat = await NodeFSP.lstat(store).catch(() => null);
  const listings = [{ folder: install, includeRoot: false }];
  // `.pnpm` is left out of the first listing and dated with its own entries.
  if (storeStat?.isDirectory() === true) listings.push({ folder: store, includeRoot: true });
  for (const { folder, includeRoot } of listings) {
    const reading = await newestChangeUnder(folder, {
      includeRoot,
      skip: new Set([store]),
      newerThan,
      timeOf,
      budget,
      depth: 1,
    });
    if (reading === null) return null;
    newest = Math.max(newest, reading);
    if (newest > newerThan) return newest;
  }
  return newest;
}

/**
 * The newest change among rebuildable targets, which no Git clock sees: an
 * install's folder, its install records and the direct entries of it and of
 * `.pnpm`; for generated output, everything in it up to a limit, so a build
 * that rewrote its files in place still counts. It may stop once it finds a
 * change newer than `newerThan`. All targets share one entry limit, so many
 * targets cost no more than one large one. Zero for no targets; null when
 * any reading is unknown or the limit runs out.
 */
export async function rebuildableTargetsLastChangedAt(
  targets: ReadonlyArray<{ readonly path: string; readonly kind: "dependencies" | "generated" }>,
  options: {
    readonly newerThan: number;
    readonly changedAt?: ChangedAt;
    /** Entries read across all targets; the default fits one folder's targets. */
    readonly limit?: number;
  },
): Promise<number | null> {
  return targetsLastChangedAt(targets, options.newerThan, options.changedAt ?? defaultChangedAt, {
    left: options.limit ?? RECENCY_WALK_LIMIT,
  });
}

async function targetsLastChangedAt(
  targets: ReadonlyArray<{ readonly path: string; readonly kind: "dependencies" | "generated" }>,
  newerThan: number,
  timeOf: ChangedAt,
  budget: WalkBudget,
): Promise<number | null> {
  let newest = 0;
  for (const target of targets) {
    const reading =
      target.kind === "dependencies"
        ? await installLastChangedAt(target.path, newerThan, timeOf, budget)
        : await newestChangeUnder(target.path, { includeRoot: true, newerThan, timeOf, budget });
    if (reading === null) return null;
    newest = Math.max(newest, reading);
    if (newest > newerThan) return newest;
  }
  return newest;
}

/** What a pass would do with every folder under the managed worktree folders. Removes nothing. */
export async function planIdleRebuildable(
  context: IdleRebuildableContext,
  options: {
    readonly measure?: boolean;
    /** Decide this one folder only (its real path). */
    readonly only?: string;
  } = {},
): Promise<ReadonlyArray<IdleRebuildableDecision>> {
  const decisions: Array<IdleRebuildableDecision> = [];
  for (const candidate of [
    ...(await candidateFolders(context.roots, false)),
    ...(await candidateFolders(context.scratchRoots ?? [], true)),
  ]) {
    if (options.only !== undefined && candidate.folder !== options.only) continue;
    decisions.push(
      await decideIdleRebuildable(candidate, context, options).catch(() =>
        keep(candidate, "folder-without-git", "It could not be checked."),
      ),
    );
  }
  return decisions;
}

export interface IdleRebuildablePruneResult {
  readonly removed: ReadonlyArray<CleanupRemoval>;
  /** Why the folder, or something in it, stayed; empty when everything planned went. */
  readonly skipped: ReadonlyArray<string>;
}

/**
 * Applies one decision: decides the folder again from scratch, then removes
 * each target through the staged removals, a repository at a time, installs
 * first. Each removal reads the folder's use and the process list again.
 */
export const pruneIdleRebuildable = (
  decision: IdleRebuildableDecision,
  context: IdleRebuildableContext,
  services: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
): Effect.Effect<IdleRebuildablePruneResult> =>
  Effect.gen(function* () {
    const skipped: Array<string> = [];
    const removed: Array<CleanupRemoval> = [];
    if (decision.action !== "prune") return { removed, skipped: [decision.reason] };
    const again = yield* Effect.promise(() =>
      decideIdleRebuildable(decision.candidate, context, { measure: true }).catch(() =>
        keep(decision.candidate, decision.rule, "It could not be checked."),
      ),
    );
    if (again.action !== "prune") return { removed, skipped: [again.reason] };
    const stillSafe = Effect.promise(async () => {
      const use = await context.usage(decision.folder);
      if (use.blocker !== null) return false;
      const cwds = await context.processCwds();
      return cwds !== null && !cwds.some((cwd) => inside(decision.folder, cwd));
    });
    const probe =
      context.probeOpenFiles === undefined ? {} : { probeOpenFiles: context.probeOpenFiles };
    const members = [...new Set(again.targets.map((target) => target.member))].toSorted(
      (left, right) => right.length - left.length,
    );
    for (const member of members) {
      const targets = again.targets.filter((target) => target.member === member);
      const installs = targets.filter((target) => target.kind === "dependencies");
      const installsRemoved =
        installs.length === 0
          ? 0
          : yield* pruneStagedDependencyInstalls({
              realMember: member,
              installs: installs.map((target) => target.relative),
              fs: services.fs,
              path: services.path,
              platform: context.platform,
              inside,
              stillSafe,
              onSkip: (why) => skipped.push(why),
              ...probe,
            });
      const generatedRemoved = yield* pruneStagedGeneratedFolders({
        realMember: member,
        folders: targets.flatMap((target) =>
          target.kind === "generated" && target.media !== undefined
            ? [{ relative: target.relative, media: target.media }]
            : [],
        ),
        fs: services.fs,
        platform: context.platform,
        stillSafe,
        onSkip: (relative, why) => skipped.push(`${relative}: ${why}`),
        ...probe,
      });
      // Only what the staged removals report: a folder set aside and left behind is not gone.
      for (const target of targets) {
        if (target.kind === "generated") {
          if (generatedRemoved.includes(target.relative))
            removed.push({
              rule: "idle-generated-output",
              path: target.path,
              apparentBytes: target.apparentBytes,
            });
          continue;
        }
        if (installsRemoved === 0) continue;
        const gone = yield* Effect.promise(() =>
          NodeFSP.lstat(target.path).then(
            () => false,
            (cause) => (cause as NodeJS.ErrnoException).code === "ENOENT",
          ),
        );
        if (gone)
          removed.push({
            rule: "idle-dependencies",
            path: target.path,
            // Some of the installs stayed: which bytes went is not known.
            apparentBytes: installsRemoved === installs.length ? target.apparentBytes : null,
          });
      }
    }
    return { removed, skipped };
  }).pipe(Effect.withSpan("IdleRebuildablePrune.prune"));

/** One chat that records a folder, as the caller reads it. */
export interface IdleChatReading {
  readonly title: string | null;
  /** Finished and waiting for nothing: `storageCleanupThreadIdle`, and no stored run in progress. */
  readonly idle: boolean;
  /** `storageCleanupActivityAt`; null when unknown. */
  readonly activityAt: number | null;
  /** Deleted, with cleanup effects still to run. */
  readonly cleanupPending: boolean;
}

/**
 * How a folder is used, from what its caller read: the chats whose folder is
 * it, inside it or around it, the sessions and terminals in it, and what else
 * claims it. Pure, so the worker and the dry run decide alike.
 */
export function idleFolderUse(input: {
  readonly chats: ReadonlyArray<IdleChatReading>;
  /** An agent session in it that is not at rest between turns. */
  readonly workingSession: boolean;
  readonly terminalOpen: boolean;
  /** A project's own folder is it or inside it. */
  readonly holdsProject: boolean;
  /** Another account on this computer, or another copy of the app, uses it. */
  readonly usedElsewhere: boolean;
  /** Worktree cleanup is off for a project it belongs to. */
  readonly cleanupOff: boolean;
}): IdleFolderUse {
  const chatActivityAt =
    input.chats.length === 0
      ? undefined
      : input.chats.some((chat) => chat.activityAt === null)
        ? null
        : Math.max(...input.chats.map((chat) => chat.activityAt as number));
  const blocked = (blocker: string): IdleFolderUse => ({ blocker, chatActivityAt });
  if (input.cleanupOff) return blocked("Worktree cleanup is off for its project.");
  if (input.usedElsewhere) return blocked("Another account or another copy of the app uses it.");
  if (input.holdsProject) return blocked("A project's folder is inside it.");
  if (input.terminalOpen) return blocked("A terminal is open in it.");
  if (input.workingSession) return blocked("An agent session works in it.");
  const pending = input.chats.find((chat) => chat.cleanupPending);
  if (pending !== undefined) return blocked("Its deleted chat's cleanup has not finished.");
  const busy = input.chats.find((chat) => !chat.idle);
  if (busy !== undefined) return blocked(`${busy.title ?? "A chat using it"} is not finished.`);
  return { blocker: null, chatActivityAt };
}

/**
 * When the repositories of a folder were last worked in: the newest of each
 * one's Git activity and, with `changedFiles`, of the files Git status lists
 * as changed. Null when any reading is unknown.
 */
export async function repositoriesLastUsedAt(
  repositories: ReadonlyArray<{ readonly path: string; readonly gitDir: string | null }>,
  options: { readonly changedFiles: boolean; readonly changedAt?: ChangedAt },
): Promise<number | null> {
  const timeOf = options.changedAt ?? defaultChangedAt;
  let newest = 0;
  for (const repository of repositories) {
    if (repository.gitDir === null) return null;
    const readings = [
      await gitActivityAt(repository.gitDir, timeOf),
      options.changedFiles ? await changedFilesActivityAt(repository.path, timeOf) : 0,
    ];
    for (const reading of readings) {
      if (reading === null) return null;
      newest = Math.max(newest, reading);
    }
  }
  return newest;
}
