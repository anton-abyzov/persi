// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- walks folders with lstat (links are never followed) and asks git and lsof as child processes, like mergedCloneSweep.
/**
 * Retires data in the app's data folder that the app makes again on demand,
 * once nothing has used it for a while. Four rules, each planned first and
 * applied one decision at a time:
 *
 * - `checks-copy`: a checks copy at `<home>/verify/<name>` idle for 14 days.
 *   `checks copy` clones it again when asked. It stays while the heavy-check
 *   gate is held or waited on, a process works or has a file open in it,
 *   another instance of the app shares the data folder, or it holds Git work:
 *   changes or untracked files Git does not ignore, ignored files that look
 *   like secrets or evidence, a stash, linked worktrees, submodule folders,
 *   nested checkouts, a reflog entry other than a clone, checkout, fetch,
 *   branch creation or reset (a commit made in the copy), a HEAD or branch
 *   that is on no remote-tracking ref and not reachable from the refs of its
 *   local `source` repository, or another checks copy borrowing its objects
 *   through `objects/info/alternates`. Removal takes the heavy-check lock
 *   without waiting and checks everything again under it.
 * - `tool-version`: an old version folder of a tool with a recorded current
 *   version, idle for 7 days, that no running process names, works in or has
 *   open, and no entry of `<home>/commands` points into. Only Codex records
 *   one (`tools/codex/active.json`, written by CodexInstallation). An install
 *   in progress (a `.install-` or `.active-` folder changed within a day)
 *   keeps every version. Tools without a recorded current version stay:
 *   `gh` and `specweave` (machineTools picks the newest folder when its own
 *   pin is missing), `antigravity-acp` (its own layout and leases),
 *   `antigravity-acp-external`, `gemini`, `github-copilot-cli`, `cloudflared`,
 *   `gcloud` and `chrome-headless-shell`. `expo-device-hub` prunes itself.
 * - `update-download`: a download a desktop update left in
 *   `<home>/backups/desktop-app-updates` (the `.zip`, `.deb`, `.deb.asc` and
 *   their `.part` names the update scripts write), older than 7 days, while no
 *   update holds its `.lock` folder and no `.part` file changed within a day.
 *   Other names and folders there are never touched.
 * - `temp-folder`: a `review-*` folder directly in the data folder (agents
 *   make them with mktemp), when every entry is older than 7 days, no process
 *   works or has a file open in it, the scratch inspection finds nothing
 *   (media, size, Git work or a failed check all keep it), and it holds only
 *   folders and package installs (`node_modules`, `.pnpm-store`, a Python
 *   virtual environment). Any other file (a report, source, a log, even one
 *   inside a cache or build output folder), link or `.git` folder keeps it:
 *   it may be the only copy. The walk runs again on the set-aside folder
 *   just before it is deleted.
 *
 * Transfers (`<home>/userdata/transfers`) have no rule. A received file's
 * final place is that folder and nothing records a confirmation at another
 * destination or which chats refer to a file, so "confirmed elsewhere and
 * referred to by nothing open" cannot be proven.
 *
 * Every rule fails closed: anything unknown, unreadable, a symbolic link, on
 * another volume than the data folder, or in use stays. Removal renames the
 * folder to a hidden sibling, checks open files (and for a checks copy its
 * Git state) again, and only then deletes it; a failed check renames it back.
 *
 * @module idleAppDataRetention
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";

import {
  releaseHeavyCheckLock,
  systemProcessProbe,
  tryAcquireHeavyCheckLock,
  type HeavyCheckPaths,
  type HeavyCheckRecord,
  type ProcessProbe,
} from "./cli/heavyCheckLock.ts";
import { VERIFY_LAST_USED_FILE } from "./cli/verificationCopy.ts";
import { changedAfter, hasOpenFilesIn, lsofListsFileInside } from "./mergedCloneSweep.ts";
import {
  changedAt,
  DAY_MS,
  errorText,
  isOpaqueFolder,
  pathInside,
  type ScratchLivePath,
} from "./scratchPrune.ts";
import { verificationCopyGitDirs } from "./staleGitPacks.ts";
import type { CleanupRemoval } from "./storageCleanupState.ts";
import {
  findAnotherInstanceDatabaseSync,
  heavyCheckBusyReason,
  heavyCheckQueueBusyReason,
} from "./verifyDependencyPrune.ts";
import { folderBytes } from "./worktreeCleanupWalks.ts";

export const CHECKS_COPY_IDLE_MS = 14 * DAY_MS;
export const TOOL_VERSION_IDLE_MS = 7 * DAY_MS;
export const UPDATE_DOWNLOAD_IDLE_MS = 7 * DAY_MS;
/** A `.part` file written to within this time is a download that may still run. */
export const UPDATE_PART_ACTIVE_MS = DAY_MS;
export const TEMP_FOLDER_IDLE_MS = 7 * DAY_MS;
const INSTALL_ACTIVE_MS = DAY_MS;
const COMMAND_TIMEOUT_MS = 30_000;
const NESTED_GIT_WALK_LIMIT = 200_000;
const SMALL_FILE_BYTES = 64 * 1024;
const MEASURE_TIMEOUT_MS = 120_000;

export type IdleAppDataRule = "checks-copy" | "tool-version" | "update-download" | "temp-folder";

export interface IdleAppDataDecision {
  readonly rule: IdleAppDataRule;
  readonly path: string;
  readonly action: "remove" | "keep";
  readonly reason: string;
  /** Size before removal as `folderBytes` reports it; null when unmeasured (every kept item). */
  readonly apparentBytes: number | null;
}

/** What the scratch inspection (`inspectScratchFolder`) found; empty `reasons` means nothing to offer. */
export interface IdleFolderInspection {
  readonly reasons: ReadonlyArray<string>;
  readonly detail: string;
}

export interface IdleAppDataContext {
  /** The data folder root, such as `~/.specwithcode`. */
  readonly home: string;
  /** This instance's state folder; default `<home>/userdata`. */
  readonly stateDir?: string;
  readonly now: number;
  /** Projects, threads, sessions and terminals with their folders, as the merged-clone sweep reads them. */
  readonly livePaths?: ReadonlyArray<ScratchLivePath>;
  /** Working folders of running processes; null (unknown) keeps everything. */
  readonly processCwds: ReadonlyArray<string> | null;
  /** Command lines of running processes; null (unknown) keeps every tool version. */
  readonly processCommandLines: () => Promise<ReadonlyArray<string> | null>;
  readonly openFilesIn?: (folder: string) => Promise<boolean | null>;
  /** Whether a process has one file open (an update download); default `hasFileOpen`. */
  readonly openFile?: (file: string) => Promise<boolean | null>;
  readonly foldCase: boolean;
  /** The machine's default heavy-check lane (`machineHeavyCheckPaths()`). */
  readonly heavyCheckPaths: HeavyCheckPaths;
  readonly probe?: ProcessProbe;
  /** `inspectScratchFolder` for one `review-*` folder; absent or null keeps it. */
  readonly inspectFolder?: (folder: string) => Promise<IdleFolderInspection | null>;
  /** The volume a path is on; tests replace it. Null keeps the path. */
  readonly deviceOf?: (path: string) => bigint | null;
  /** Tests set times with utimes, which cannot move ctime. */
  readonly changedAt?: (stat: NodeFS.Stats) => number;
}

const days = (ms: number) => `${Math.max(0, Math.round(ms / DAY_MS))} d`;

const defaultDeviceOf = (path: string): bigint | null => {
  try {
    return NodeFS.lstatSync(path, { bigint: true }).dev;
  } catch {
    return null;
  }
};

function lstatOrNull(path: string): NodeFS.Stats | null {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return null;
  }
}

const isRealDirectory = (path: string) => {
  const stat = lstatOrNull(path);
  return stat !== null && stat.isDirectory() && !stat.isSymbolicLink();
};

function readNames(dir: string): ReadonlyArray<string> | null {
  try {
    return NodeFS.readdirSync(dir).toSorted();
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

function realOrNull(path: string): string | null {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return null;
  }
}

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
}

function git(cwd: string, args: ReadonlyArray<string>): Promise<CommandResult> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      [...args],
      {
        cwd,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        // Reading must not change anything: `git status` would otherwise rewrite the index.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout) => {
        if (error === null) return resolve({ code: 0, stdout: stdout.trim() });
        const code = (error as { code?: unknown }).code;
        resolve({ code: typeof code === "number" ? code : null, stdout: stdout.trim() });
      },
    );
  });
}

/**
 * Why `path` (a direct child of `parent`) is not a plain folder or file of
 * the data folder's volume, or null when it is.
 */
function placeReason(
  path: string,
  parent: string,
  context: IdleAppDataContext,
  kind: "folder" | "file",
): string | null {
  const stat = lstatOrNull(path);
  if (stat === null) return "cannot read it";
  if (stat.isSymbolicLink()) return "a symbolic link";
  if (kind === "folder" ? !stat.isDirectory() : !stat.isFile())
    return kind === "folder" ? "not a folder" : "not a regular file";
  const realParent = realOrNull(parent);
  if (
    realParent === null ||
    realOrNull(path) !== NodePath.join(realParent, NodePath.basename(path))
  )
    return "reached through a symbolic link";
  const deviceOf = context.deviceOf ?? defaultDeviceOf;
  const homeDevice = deviceOf(context.home);
  const device = deviceOf(path);
  if (homeDevice === null || device === null) return "cannot read its volume";
  if (device !== homeDevice) return "on another volume than the data folder";
  return null;
}

/**
 * Whether any process has `file` open; null when that cannot be ruled out.
 * `hasOpenFilesIn` walks a folder for sockets too, which fails on a file.
 */
export async function hasFileOpen(file: string): Promise<boolean | null> {
  const real = realOrNull(file);
  if (real === null) return null;
  const stdout = await new Promise<string | null>((resolve) => {
    NodeChildProcess.execFile(
      "lsof",
      ["-n", "-P", "-w", "-Fn"],
      { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 },
      (error, out) => resolve(error === null && out.length > 0 ? out : null),
    );
  });
  if (stdout === null) return null;
  return lsofListsFileInside(
    stdout,
    real === file ? [file] : [file, real],
    HostProcessPlatform.defaultValue() === "darwin",
  );
}

async function useReason(path: string, context: IdleAppDataContext): Promise<string | null> {
  const owner = context.livePaths?.find((live) =>
    live.paths.some((livePath) => pathInside(path, livePath, context.foldCase)),
  );
  if (owner !== undefined) return `in use by ${owner.owner}`;
  if (context.processCwds === null) return "cannot list running processes";
  const cwd = context.processCwds.find((dir) => pathInside(path, dir, context.foldCase));
  if (cwd !== undefined) return `a process is working in ${cwd}`;
  const open = await (context.openFilesIn ?? hasOpenFilesIn)(path);
  if (open === false) return null;
  return open === null ? "cannot check for open files" : "a process has a file open in it";
}

/** Null when every entry is older than `idleMs`, otherwise why it stays. */
async function idleReason(
  path: string,
  idleMs: number,
  context: IdleAppDataContext,
): Promise<string | null> {
  const age = await changedAfter(path, context.now - idleMs, context.changedAt ?? changedAt);
  if (age.state === "unknown") return `age unknown: ${age.reason}`;
  if (age.state === "changed")
    return `changed ${days(context.now - age.at)} ago, inside the ${days(idleMs)} idle period`;
  return null;
}

async function measure(path: string): Promise<number | null> {
  const stat = lstatOrNull(path);
  if (stat === null) return null;
  if (!stat.isDirectory()) return stat.blocks > 0 ? stat.blocks * 512 : stat.size;
  // Installs count too: in a checks copy they are most of the size.
  return folderBytes(path, AbortSignal.timeout(MEASURE_TIMEOUT_MS), true).catch(() => null);
}

const keep = (rule: IdleAppDataRule, path: string, reason: string): IdleAppDataDecision => ({
  rule,
  path,
  action: "keep",
  reason,
  apparentBytes: null,
});

// ---------------------------------------------------------------------------
// Checks copies
// ---------------------------------------------------------------------------

/** Reflog entries that write no commit of the copy's own. */
const SETTLED_REFLOG = /^(?:clone: |checkout: |fetch|branch: Created from |reset: moving to )/;
const SECRET_NAME =
  /^(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx|keystore|jks|mobileprovision)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\..+)?|\.npmrc|\.netrc|\.pgpass)$/i;
const SAFE_SECRET_NAME = /^\.env\.(?:example|sample|template|defaults)$/i;
const EVIDENCE_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|heic|mp4|mov|webm|mkv|wav|mp3|m4a|pdf|psd|blend|zip|tar|gz|tgz|7z|dmg|sqlite3?|db|xcresult|xcarchive|ipa|apk|aab)$/i;

function readLastUsed(
  copy: string,
):
  | { readonly ok: true; readonly usedAtMs: number | null }
  | { readonly ok: false; reason: string } {
  const file = NodePath.join(copy, ".git", VERIFY_LAST_USED_FILE);
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(file);
  } catch (cause) {
    // Copies made before the stamp existed have none; the walk still dates them.
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, usedAtMs: null };
    return { ok: false, reason: `cannot read ${VERIFY_LAST_USED_FILE}: ${errorText(cause)}` };
  }
  if (!stat.isFile() || stat.size > SMALL_FILE_BYTES)
    return { ok: false, reason: `${VERIFY_LAST_USED_FILE} is not a small regular file` };
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8")) as { usedAtMs?: unknown };
    if (typeof parsed.usedAtMs !== "number" || !Number.isFinite(parsed.usedAtMs))
      return { ok: false, reason: `invalid ${VERIFY_LAST_USED_FILE}` };
    return { ok: true, usedAtMs: parsed.usedAtMs };
  } catch (cause) {
    return { ok: false, reason: `cannot read ${VERIFY_LAST_USED_FILE}: ${errorText(cause)}` };
  }
}

/** A `.git` anywhere below the copy's root, outside rebuildable folders; unknown keeps it. */
function nestedGitReason(copy: string): string | null {
  const pending = [copy];
  let seen = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    seen += 1;
    if (seen > NESTED_GIT_WALK_LIMIT)
      return `cannot check for nested checkouts: more than ${NESTED_GIT_WALK_LIMIT} folders`;
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch (cause) {
      return `cannot check for nested checkouts: ${errorText(cause)}`;
    }
    for (const entry of entries) {
      if (current === copy && entry.name === ".git") continue;
      const child = NodePath.join(current, entry.name);
      if (entry.name === ".git")
        return `contains a nested checkout (${NodePath.relative(copy, current)})`;
      if (entry.isDirectory() && !isOpaqueFolder(child)) pending.push(child);
    }
  }
  return null;
}

/** Another checks copy whose alternates file names a folder inside `copy`; unreadable keeps it. */
function borrowedObjectsReason(
  copy: string,
  home: string,
  foldCase: boolean,
  /** The name the copy had before it was set aside, which alternates still name. */
  formerPath?: string,
): string | null {
  const verify = NodePath.join(home, "verify");
  const names = readNames(verify);
  if (names === null) return "cannot list the checks copies";
  const realCopy = realOrNull(copy);
  if (realCopy === null) return "cannot read its real path";
  for (const name of names) {
    const other = NodePath.join(verify, name);
    if (realOrNull(other) === realCopy) continue;
    const objects = NodePath.join(other, ".git", "objects");
    const alternates = NodePath.join(objects, "info", "alternates");
    let text: string;
    try {
      text = NodeFS.readFileSync(alternates, "utf8");
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return `cannot read ${alternates}`;
    }
    for (const line of text.split("\n")) {
      const entry = line.trim();
      if (entry.length === 0 || entry.startsWith("#")) continue;
      if (entry.startsWith('"'))
        return `${name} borrows objects through an alternates line it cannot read`;
      const target = NodePath.resolve(objects, entry);
      const realTarget = realOrNull(target) ?? target;
      if (
        pathInside(realCopy, realTarget, foldCase) ||
        pathInside(copy, target, foldCase) ||
        (formerPath !== undefined && pathInside(formerPath, target, foldCase))
      )
        return `${name} borrows its objects`;
    }
  }
  return null;
}

/**
 * Whether every tip is reachable from the refs of the copy's local `source`
 * repository; null when that is proven, otherwise why it stays.
 */
async function sourceHoldsReason(
  copy: string,
  tips: ReadonlyArray<string>,
  home: string,
  foldCase: boolean,
): Promise<string | null> {
  const unsettled = "has commits on no remote";
  const url = await git(copy, ["remote", "get-url", "source"]);
  if (url.code !== 0 || url.stdout.length === 0) return unsettled;
  const source = url.stdout;
  if (!NodePath.isAbsolute(source) || !isRealDirectory(source))
    return `${unsettled} (its source is gone)`;
  const realSource = realOrNull(source);
  const realCopy = realOrNull(copy);
  const realVerify = realOrNull(NodePath.join(home, "verify"));
  if (realSource === null || realCopy === null) return unsettled;
  if (
    pathInside(realCopy, realSource, foldCase) ||
    (realVerify !== null && pathInside(realVerify, realSource, foldCase))
  )
    return `${unsettled} (its source is a checks copy)`;
  const reach = await git(source, ["rev-list", "--count", ...tips, "--not", "--all"]);
  if (reach.code !== 0 || reach.stdout !== "0") return `${unsettled} or in its source's branches`;
  return null;
}

/** Why the copy's Git state holds work that exists nowhere else, or null. Never changes it. */
async function checksCopyGitReason(
  copy: string,
  home: string,
  foldCase: boolean,
): Promise<string | null> {
  const status = await git(copy, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status.code !== 0) return "git status failed";
  if (status.stdout.length > 0)
    return `uncommitted or untracked files (${status.stdout.split("\n").length})`;

  const stash = await git(copy, ["stash", "list"]);
  if (stash.code !== 0) return "cannot list stashes";
  if (stash.stdout.length > 0) return "has a stash";

  for (const sub of ["worktrees", "modules"]) {
    const names = readNames(NodePath.join(copy, ".git", sub));
    if (names === null) return `cannot read .git/${sub}`;
    if (names.length > 0) return sub === "worktrees" ? "has linked worktrees" : "has submodules";
  }

  const reflog = await git(copy, ["log", "-g", "--all", "--format=%gs"]);
  if (reflog.code !== 0) return "cannot read the reflog";
  const own = reflog.stdout
    .split("\n")
    .find((line) => line.length > 0 && !SETTLED_REFLOG.test(line));
  if (own !== undefined) return `the reflog records work made in the copy (${own})`;

  const heads = await git(copy, ["for-each-ref", "--format=%(objectname)", "refs/heads"]);
  const head = await git(copy, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (heads.code !== 0 || head.code !== 0) return "cannot read HEAD and branches";
  const tips = [...new Set([head.stdout, ...heads.stdout.split("\n").filter(Boolean)])];
  const ahead = await git(copy, ["rev-list", "--count", ...tips, "--not", "--remotes"]);
  if (ahead.code !== 0 || !/^\d+$/.test(ahead.stdout)) return "cannot count local commits";
  if (ahead.stdout !== "0") {
    const reason = await sourceHoldsReason(copy, tips, home, foldCase);
    if (reason !== null) return reason;
  }

  const nested = nestedGitReason(copy);
  if (nested !== null) return nested;

  // Ignored build output and installs are rebuildable; secrets and evidence Git ignores are not.
  const ignored = await git(copy, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    ":(exclude,glob)**/node_modules/**",
  ]);
  if (ignored.code !== 0) return "cannot list ignored files";
  for (const entry of ignored.stdout.split("\0")) {
    if (entry.length === 0) continue;
    const parts = entry.split("/");
    const name = parts.at(-1) ?? "";
    const insideRebuildable = parts
      .slice(0, -1)
      .some((_, index) => isOpaqueFolder(NodePath.join(copy, ...parts.slice(0, index + 1))));
    if (insideRebuildable) continue;
    if ((SECRET_NAME.test(name) && !SAFE_SECRET_NAME.test(name)) || EVIDENCE_EXTENSION.test(name))
      return `has an ignored file that may be a secret or evidence (${entry})`;
  }
  return null;
}

async function decideChecksCopy(
  copy: string,
  context: IdleAppDataContext,
  options: { readonly underLock?: boolean } = {},
): Promise<IdleAppDataDecision> {
  const rule = "checks-copy";
  const verify = NodePath.join(context.home, "verify");
  const place = placeReason(copy, verify, context, "folder");
  if (place !== null) return keep(rule, copy, place);
  if (!isRealDirectory(NodePath.join(copy, ".git")))
    return keep(rule, copy, ".git is not a folder");

  const stateDir = context.stateDir ?? NodePath.join(context.home, "userdata");
  const sibling = findAnotherInstanceDatabaseSync(context.home, stateDir, context.foldCase);
  if (!sibling.ok) return keep(rule, copy, sibling.reason);
  if (sibling.otherDb !== null)
    return keep(rule, copy, "another instance of the app uses this data folder");

  const busy = options.underLock
    ? heavyCheckQueueBusyReason(context.heavyCheckPaths, context.probe)
    : heavyCheckBusyReason(context.heavyCheckPaths, context.probe);
  if (busy !== null) return keep(rule, copy, busy);

  const use = await useReason(copy, context);
  if (use !== null) return keep(rule, copy, use);

  const lastUsed = readLastUsed(copy);
  if (!lastUsed.ok) return keep(rule, copy, `age unknown: ${lastUsed.reason}`);
  if (lastUsed.usedAtMs !== null && lastUsed.usedAtMs > context.now - CHECKS_COPY_IDLE_MS)
    return keep(
      rule,
      copy,
      `used ${days(context.now - lastUsed.usedAtMs)} ago, inside the ${days(CHECKS_COPY_IDLE_MS)} idle period`,
    );
  for (const name of ["HEAD", "index"]) {
    const stat = lstatOrNull(NodePath.join(copy, ".git", name));
    if (stat === null && name === "HEAD")
      return keep(rule, copy, "age unknown: cannot read .git/HEAD");
    if (stat !== null && stat.mtimeMs > context.now - CHECKS_COPY_IDLE_MS)
      return keep(rule, copy, `.git/${name} changed ${days(context.now - stat.mtimeMs)} ago`);
  }
  const idle = await idleReason(copy, CHECKS_COPY_IDLE_MS, context);
  if (idle !== null) return keep(rule, copy, idle);

  const work = await checksCopyGitReason(copy, context.home, context.foldCase);
  if (work !== null) return keep(rule, copy, work);
  const borrowed = borrowedObjectsReason(copy, context.home, context.foldCase);
  if (borrowed !== null) return keep(rule, copy, borrowed);

  return {
    rule,
    path: copy,
    action: "remove",
    reason: `unused for ${days(CHECKS_COPY_IDLE_MS)} or more and holds nothing Git does not have elsewhere`,
    apparentBytes: null,
  };
}

// ---------------------------------------------------------------------------
// Tool versions
// ---------------------------------------------------------------------------

/** CodexInstallation's version pattern. */
const CODEX_VERSION = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u;

function readCodexActiveVersion(root: string): string | null {
  const file = NodePath.join(root, "active.json");
  const stat = lstatOrNull(file);
  if (stat === null || !stat.isFile() || stat.size > 8192) return null;
  try {
    const version = (JSON.parse(NodeFS.readFileSync(file, "utf8")) as { version?: unknown })
      .version;
    return typeof version === "string" && CODEX_VERSION.test(version) ? version : null;
  } catch {
    return null;
  }
}

/** Why an entry of `<home>/commands` may lead into `versionDir`; unreadable keeps it. */
function commandsReason(home: string, versionDir: string, foldCase: boolean): string | null {
  const commands = NodePath.join(home, "commands");
  const names = readNames(commands);
  if (names === null) return "cannot read the commands folder";
  for (const name of names) {
    const entry = NodePath.join(commands, name);
    const stat = lstatOrNull(entry);
    if (stat === null) return `cannot read ${entry}`;
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = NodePath.resolve(commands, NodeFS.readlinkSync(entry));
      } catch {
        return `cannot read the link ${entry}`;
      }
      if (pathInside(versionDir, target, foldCase)) return `commands/${name} points into it`;
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > SMALL_FILE_BYTES) return `cannot check commands/${name}: too large`;
    try {
      if (NodeFS.readFileSync(entry, "utf8").includes(versionDir))
        return `commands/${name} names it`;
    } catch {
      return `cannot read ${entry}`;
    }
  }
  return null;
}

const namesFolder = (line: string, folder: string, foldCase: boolean) => {
  const text = foldCase ? line.toLowerCase() : line;
  const dir = foldCase ? folder.toLowerCase() : folder;
  let at = text.indexOf(dir);
  while (at !== -1) {
    const next = text[at + dir.length];
    if (next === undefined || next === NodePath.sep || next === "/" || /\s|"|'/.test(next))
      return true;
    at = text.indexOf(dir, at + 1);
  }
  return false;
};

async function decideToolVersions(
  context: IdleAppDataContext,
  commandLines: ReadonlyArray<string> | null,
  only?: string,
): Promise<ReadonlyArray<IdleAppDataDecision>> {
  const rule = "tool-version";
  const tools = NodePath.join(context.home, "tools");
  const root = NodePath.join(tools, "codex");
  if (!isRealDirectory(tools) || !isRealDirectory(root)) return [];
  const names = readNames(root);
  if (names === null) return [];
  const versions = names
    .filter((name) => CODEX_VERSION.test(name))
    .map((name) => NodePath.join(root, name))
    .filter((dir) => only === undefined || dir === only);
  const keepAll = (reason: string) => versions.map((dir) => keep(rule, dir, reason));
  if (placeReason(root, tools, context, "folder") !== null)
    return keepAll("the tool folder is a link or on another volume");
  const active = readCodexActiveVersion(root);
  if (active === null) return keepAll("the current version is unknown");
  if (!isRealDirectory(NodePath.join(root, active)))
    return keepAll("the current version's folder is missing");
  const timeOf = context.changedAt ?? changedAt;
  for (const name of names) {
    if (!name.startsWith(".install-") && !name.startsWith(".active-")) continue;
    const stat = lstatOrNull(NodePath.join(root, name));
    if (stat === null || timeOf(stat) > context.now - INSTALL_ACTIVE_MS)
      return keepAll("an install may be in progress");
  }
  if (commandLines === null) return keepAll("cannot list running processes");

  const decisions: Array<IdleAppDataDecision> = [];
  for (const dir of versions) {
    if (NodePath.basename(dir) === active) {
      decisions.push(keep(rule, dir, "the current version"));
      continue;
    }
    const place = placeReason(dir, root, context, "folder");
    if (place !== null) {
      decisions.push(keep(rule, dir, place));
      continue;
    }
    const real = realOrNull(dir) ?? dir;
    const named = commandLines.find(
      (line) =>
        namesFolder(line, dir, context.foldCase) || namesFolder(line, real, context.foldCase),
    );
    if (named !== undefined) {
      decisions.push(keep(rule, dir, "a running process uses it"));
      continue;
    }
    const linked = commandsReason(context.home, dir, context.foldCase);
    if (linked !== null) {
      decisions.push(keep(rule, dir, linked));
      continue;
    }
    const idle = await idleReason(dir, TOOL_VERSION_IDLE_MS, context);
    if (idle !== null) {
      decisions.push(keep(rule, dir, idle));
      continue;
    }
    const use = await useReason(dir, context);
    if (use !== null) {
      decisions.push(keep(rule, dir, use));
      continue;
    }
    decisions.push({
      rule,
      path: dir,
      action: "remove",
      reason: `not the current version (${active}) and unused for ${days(TOOL_VERSION_IDLE_MS)} or more`,
      apparentBytes: null,
    });
  }
  return decisions;
}

// ---------------------------------------------------------------------------
// Update downloads
// ---------------------------------------------------------------------------

/** The names desktop_app_update_remote.sh and desktop_app_update_linux.sh write. */
const UPDATE_DOWNLOAD =
  /^(?:SpecWithCode|Persi)-[0-9A-Za-z][0-9A-Za-z.+-]*(?:-arm64\.zip|\.deb|\.deb\.asc)(?:\.part)?$/;

/** Why no download there may go now (an update runs or may run), or null. */
function updateBusyReason(
  cache: string,
  context: IdleAppDataContext,
  names: ReadonlyArray<string>,
): string | null {
  const lock = NodePath.join(cache, ".lock");
  const lockStat = lstatOrNull(lock);
  if (lockStat !== null) {
    if (!lockStat.isDirectory() || lockStat.isSymbolicLink())
      return "something is in the update lock's place";
    let pid = Number.NaN;
    try {
      pid = Number(NodeFS.readFileSync(NodePath.join(lock, "pid"), "utf8").split("\n")[0]);
    } catch {
      return "an update holds the lock or is starting";
    }
    if (!Number.isInteger(pid) || pid <= 0) return "an update holds the lock or is starting";
    if ((context.probe ?? systemProcessProbe).isRunning(pid)) return `an update runs (pid ${pid})`;
  } else if (NodeFS.existsSync(lock)) return "cannot read the update lock";
  const timeOf = context.changedAt ?? changedAt;
  for (const name of names) {
    if (!name.endsWith(".part")) continue;
    const stat = lstatOrNull(NodePath.join(cache, name));
    if (stat === null || timeOf(stat) > context.now - UPDATE_PART_ACTIVE_MS)
      return "a download changed within a day";
  }
  return null;
}

function decideUpdateDownloads(
  context: IdleAppDataContext,
  only?: string,
): ReadonlyArray<IdleAppDataDecision> {
  const rule = "update-download";
  const backups = NodePath.join(context.home, "backups");
  const cache = NodePath.join(backups, "desktop-app-updates");
  if (!isRealDirectory(backups) || lstatOrNull(cache) === null) return [];
  const names = readNames(cache);
  const files = (names ?? [])
    .filter((name) => UPDATE_DOWNLOAD.test(name))
    .map((name) => NodePath.join(cache, name))
    .filter((file) => only === undefined || file === only);
  if (files.length === 0) return [];
  const place = placeReason(cache, backups, context, "folder");
  if (place !== null || names === null)
    return files.map((file) => keep(rule, file, `the update folder is ${place ?? "unreadable"}`));
  const busy = updateBusyReason(cache, context, names);
  if (busy !== null) return files.map((file) => keep(rule, file, busy));
  const timeOf = context.changedAt ?? changedAt;
  return files.map((file) => {
    const reason = placeReason(file, cache, context, "file");
    if (reason !== null) return keep(rule, file, reason);
    const stat = lstatOrNull(file)!;
    const at = timeOf(stat);
    if (!(at <= context.now - UPDATE_DOWNLOAD_IDLE_MS))
      return keep(
        rule,
        file,
        `written ${days(context.now - at)} ago, inside the ${days(UPDATE_DOWNLOAD_IDLE_MS)} period`,
      );
    return {
      rule,
      path: file,
      action: "remove" as const,
      reason: `left by an update ${days(context.now - at)} ago; the next update downloads it again`,
      apparentBytes: null,
    };
  });
}

// ---------------------------------------------------------------------------
// Leftover review folders
// ---------------------------------------------------------------------------

const TEMP_FOLDER = /^review-/;
/** Entries the content walk reads before it gives up and keeps the folder. */
const TEMP_FOLDER_WALK_LIMIT = 20_000;

/**
 * A package install the walk does not enter: `node_modules`, `.pnpm-store`,
 * or a Python virtual environment (`pyvenv.cfg`) with no `src` folder, where
 * pip puts editable checkouts that may hold commits. Caches and build output
 * are not on this list: a review folder has no Git ignore rule to prove they
 * are generated, so a hand-written file inside them must keep the folder.
 */
function isTempFolderInstall(folder: string, name: string): boolean {
  if (name === "node_modules" || name === ".pnpm-store") return true;
  if (name !== "venv" && name !== ".venv") return false;
  return (
    lstatOrNull(NodePath.join(folder, "pyvenv.cfg"))?.isFile() === true &&
    lstatOrNull(NodePath.join(folder, "src")) === null
  );
}

/**
 * Why a review folder holds something other than rebuildable content, or
 * null when it holds only folders (empty or not) and package installs (see
 * `isTempFolderInstall`). Review folders hold reports, logs and source that
 * may be the only copy, so any other file, link, `.git` folder or entry
 * keeps it, and so does a walk that cannot finish.
 */
function tempFolderContentReason(folder: string): string | null {
  const pending = [folder];
  let seen = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch (cause) {
      return `cannot read ${NodePath.relative(folder, current) || "it"}: ${errorText(cause)}`;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > TEMP_FOLDER_WALK_LIMIT)
        return `cannot read all of it: more than ${TEMP_FOLDER_WALK_LIMIT} entries`;
      const child = NodePath.join(current, entry.name);
      const relative = NodePath.relative(folder, child);
      if (entry.isSymbolicLink()) return `holds a symbolic link (${relative})`;
      if (!entry.isDirectory()) return `holds ${relative}`;
      // A Git folder may hold commits and stashes found nowhere else.
      if (entry.name === ".git") return `holds a Git folder (${relative})`;
      if (isTempFolderInstall(child, entry.name)) continue;
      pending.push(child);
    }
  }
  return null;
}

async function decideTempFolder(
  folder: string,
  context: IdleAppDataContext,
): Promise<IdleAppDataDecision> {
  const rule = "temp-folder";
  const place = placeReason(folder, context.home, context, "folder");
  if (place !== null) return keep(rule, folder, place);
  const idle = await idleReason(folder, TEMP_FOLDER_IDLE_MS, context);
  if (idle !== null) return keep(rule, folder, idle);
  const use = await useReason(folder, context);
  if (use !== null) return keep(rule, folder, use);
  if (context.inspectFolder === undefined)
    return keep(rule, folder, "its contents were not inspected");
  const inspection = await context.inspectFolder(folder).catch(() => null);
  if (inspection === null) return keep(rule, folder, "its contents could not be inspected");
  if (inspection.reasons.length > 0)
    return keep(
      rule,
      folder,
      `holds files that may be the only copy and stays (${inspection.reasons.join(", ")}). ${inspection.detail}`.trim(),
    );
  const content = tempFolderContentReason(folder);
  if (content !== null)
    return keep(rule, folder, `holds files that may be the only copy and stays: ${content}`);
  return {
    rule,
    path: folder,
    action: "remove",
    reason: `a leftover review folder unchanged for ${days(TEMP_FOLDER_IDLE_MS)} or more, holding only rebuildable folders`,
    apparentBytes: null,
  };
}

// ---------------------------------------------------------------------------
// Plan and apply
// ---------------------------------------------------------------------------

/** Every candidate of the four rules, decided. Changes nothing on disk. */
export async function planIdleAppData(
  context: IdleAppDataContext,
): Promise<ReadonlyArray<IdleAppDataDecision>> {
  const decisions: Array<IdleAppDataDecision> = [];
  if (!isRealDirectory(context.home)) return decisions;
  for (const gitDir of verificationCopyGitDirs(context.home)) {
    const copy = NodePath.dirname(gitDir);
    // Hidden names are copies this module or another sweep set aside.
    if (NodePath.basename(copy).startsWith(".")) continue;
    decisions.push(await decideChecksCopy(copy, context));
  }
  const toolsExist = isRealDirectory(NodePath.join(context.home, "tools", "codex"));
  decisions.push(
    ...(await decideToolVersions(context, toolsExist ? await context.processCommandLines() : null)),
  );
  decisions.push(...decideUpdateDownloads(context));
  for (const name of readNames(context.home) ?? []) {
    if (!TEMP_FOLDER.test(name)) continue;
    const folder = NodePath.join(context.home, name);
    if (lstatOrNull(folder)?.isDirectory() !== true) continue;
    decisions.push(await decideTempFolder(folder, context));
  }
  return decisions;
}

/** Decides one item again with the current state, as the plan did. */
async function decideAgain(
  decision: IdleAppDataDecision,
  context: IdleAppDataContext,
  underLock: boolean,
): Promise<IdleAppDataDecision> {
  const path = decision.path;
  const parent = NodePath.dirname(path);
  switch (decision.rule) {
    case "checks-copy":
      if (parent !== NodePath.join(context.home, "verify"))
        return keep(decision.rule, path, "not a checks copy");
      return decideChecksCopy(path, context, { underLock });
    case "tool-version": {
      if (parent !== NodePath.join(context.home, "tools", "codex"))
        return keep(decision.rule, path, "not a tool version folder");
      const [again] = await decideToolVersions(context, await context.processCommandLines(), path);
      return again ?? keep(decision.rule, path, "gone");
    }
    case "update-download": {
      if (parent !== NodePath.join(context.home, "backups", "desktop-app-updates"))
        return keep(decision.rule, path, "not an update download");
      return decideUpdateDownloads(context, path)[0] ?? keep(decision.rule, path, "gone");
    }
    case "temp-folder":
      if (parent !== context.home || !TEMP_FOLDER.test(NodePath.basename(path)))
        return keep(decision.rule, path, "not a review folder");
      return decideTempFolder(path, context);
  }
}

/**
 * Removes one item the plan marked "remove", after deciding it again with
 * `context` (read just before). A checks copy goes only under the
 * heavy-check lock, taken without waiting. Null when it stayed.
 */
export async function removeIdleAppData(
  decision: IdleAppDataDecision,
  context: IdleAppDataContext,
): Promise<CleanupRemoval | null> {
  if (decision.action !== "remove") return null;
  if (decision.rule !== "checks-copy") return removeChecked(decision, context, false);
  // Never touch an unreadable lock or queue: `tryAcquireHeavyCheckLock` could take it over.
  if (heavyCheckBusyReason(context.heavyCheckPaths, context.probe) !== null) return null;
  let lock: HeavyCheckRecord | null;
  try {
    lock = tryAcquireHeavyCheckLock({
      paths: context.heavyCheckPaths,
      label: "storage-cleanup",
      command: ["retire-checks-copy", decision.path],
      cwd: context.home,
      skipQueuePrune: true,
      ...(context.probe ? { probe: context.probe } : {}),
    });
  } catch {
    return null;
  }
  if (lock === null) return null;
  try {
    return await removeChecked(decision, context, true);
  } finally {
    releaseHeavyCheckLock(context.heavyCheckPaths, lock.id);
  }
}

async function removeChecked(
  decision: IdleAppDataDecision,
  context: IdleAppDataContext,
  underLock: boolean,
): Promise<CleanupRemoval | null> {
  const again = await decideAgain(decision, context, underLock);
  if (again.action !== "remove") return null;
  const path = decision.path;
  const apparentBytes = await measure(path);
  const before = lstatOrNull(path);
  if (before === null) return null;

  if (before.isFile()) {
    // A file has no inside to rename away from; its own open check is the last one.
    if ((await (context.openFile ?? hasFileOpen)(path)) !== false) return null;
    try {
      const now = NodeFS.lstatSync(path, { bigint: true });
      if (!now.isFile() || Number(now.ino) !== before.ino) return null;
      NodeFS.unlinkSync(path);
    } catch {
      return null;
    }
    return { rule: decision.rule, path, apparentBytes };
  }

  const staged = NodePath.join(
    NodePath.dirname(path),
    `.specwithcode-retire-${NodePath.basename(path)}-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  let pin: NodeFS.BigIntStats;
  try {
    pin = NodeFS.lstatSync(path, { bigint: true });
    if (pin.isSymbolicLink() || !pin.isDirectory() || Number(pin.ino) !== before.ino) return null;
    NodeFS.renameSync(path, staged);
  } catch {
    return null;
  }
  const samePin = () => {
    try {
      const now = NodeFS.lstatSync(staged, { bigint: true });
      return (
        now.isDirectory() && !now.isSymbolicLink() && now.dev === pin.dev && now.ino === pin.ino
      );
    } catch {
      return false;
    }
  };
  const restore = (): null => {
    try {
      if (samePin() && !NodeFS.existsSync(path)) NodeFS.renameSync(staged, path);
    } catch {
      // Left at `staged` for a person to find; nothing was deleted.
    }
    return null;
  };
  try {
    if (!samePin()) return restore();
    if ((await (context.openFilesIn ?? hasOpenFilesIn)(staged)) !== false) return restore();
    // A file written while the folder was measured or set aside keeps it. The
    // idle check is not repeated: the rename itself moves the folder's ctime.
    if (decision.rule === "temp-folder" && tempFolderContentReason(staged) !== null)
      return restore();
    if (decision.rule === "checks-copy") {
      if (heavyCheckQueueBusyReason(context.heavyCheckPaths, context.probe) !== null)
        return restore();
      if ((await checksCopyGitReason(staged, context.home, context.foldCase)) !== null)
        return restore();
      if (borrowedObjectsReason(staged, context.home, context.foldCase, path) !== null)
        return restore();
      if ((await (context.openFilesIn ?? hasOpenFilesIn)(staged)) !== false) return restore();
    }
    if (!samePin()) return restore();
  } catch {
    return restore();
  }
  try {
    await NodeFS.promises.rm(staged, { recursive: true });
  } catch {
    // Partly deleted: never put back under the name `checks copy` would reuse.
    return null;
  }
  return { rule: decision.rule, path, apparentBytes };
}
