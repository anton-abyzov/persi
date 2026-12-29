// @effect-diagnostics nodeBuiltinImport:off -- the walks need lstat and device ids, which effect/FileSystem does not offer, so links are never followed.
/**
 * Two kinds of folders the Reclaim view only ever offers (increment 2102,
 * AC-10 and D-03). Nothing here is removed by a rule: a pass lists them in
 * `reclaim-offers.json` beside `scratch-offers.json`, and one goes only when a
 * person presses Remove and confirms (Settings > Machines > Storage > Reclaim).
 *
 * Leftover worktree folders: a chat's folder under a managed worktree folder
 * (`<root>/<name>` or `<root>/<project>/<name>`, the depth the orphan sweep
 * walks), known to be a chat's by a set or origin record beside it or a chat
 * that records it, with no Git worktree left in it: no `.git` at the folder
 * and, for a worktree set, no member worktree that still exists, nor a linked
 * worktree anywhere inside. A folder nothing names as a chat's is never
 * offered: a person may have made it. Git can restore nothing
 * in it. It is offered when every entry is older than three days, no running
 * process works inside, and no chat that is running, waiting or queued, no
 * agent session, terminal, project or other account's home uses it. A chat
 * that only records the folder does not keep it out, but is named.
 *
 * Unreal Engine build caches: `Intermediate` and `DerivedDataCache` folders
 * directly beside a `.uproject` file, found by a bounded walk that never
 * follows links. They are rebuildable, but a rebuild can take hours. One in a
 * chat's worktree stays while that chat runs, a session works or a terminal
 * is open there, or a process works in the chat's folder.
 *
 * Every check fails closed: a walk that stops early, a read that fails, an
 * owner list that cannot be read or a process list that is unknown offers
 * nothing and removes nothing. A removal looks the path up in the offers
 * file, measures it again and refuses when it changed, then under the
 * workspace lease checks again that it is a real folder in the same place,
 * on the same volume, and unused, before removing it.
 *
 * @module reclaimLeftoverOffers
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { TerminalSummary } from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { type OtherHomesLivePaths, otherHomeUses } from "./accountLivePaths.ts";
import {
  pathSpellings,
  type WorktreeBindings,
  type WorktreeOwners,
  worktreeOwnersOf,
  worktreeSessionAtRest,
  worktreeThreadState,
} from "./git/worktreeOwnership.ts";
import { inspectScratchFolder } from "./homeUsage/scratchOffers.ts";
import { hasOpenFilesIn } from "./mergedCloneSweep.ts";
import { isOpaqueFolder, pathInside } from "./scratchPrune.ts";
import type { CleanupRemoval } from "./storageCleanupState.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { worktreeOriginPath } from "./worktreeOrigin.ts";
import { worktreeSetManifestPath } from "./worktreeSet.ts";

/** In the state folder, beside `scratch-offers.json`. */
export const RECLAIM_OFFERS_FILE = "reclaim-offers.json";

const DAY_MS = 86_400_000;
/** Every entry of a leftover folder is older than this before it is offered. */
export const LEFTOVER_MIN_AGE_MS = 3 * DAY_MS;
/** A pass runs at most this often; each one walks every leftover folder in full. */
export const RECLAIM_OFFERS_INTERVAL_MS = 6 * 3_600_000;

/** The folder names Unreal Engine rebuilds beside a `.uproject` file. */
export const UNREAL_CACHE_NAMES: ReadonlyArray<string> = ["Intermediate", "DerivedDataCache"];
const UNREAL_REASON = "Unreal Engine rebuilds it; a rebuild can take hours.";
const NO_WORKTREE = "No Git worktree is left in it, so Git can restore nothing in it.";

/** The search for `.uproject` files stops here in each root. */
const UNREAL_MAX_DEPTH = 8;
const UNREAL_MAX_ENTRIES = 100_000;
/** The size walk of one folder stops here, and a stopped walk offers nothing. */
const MEASURE_MAX_ENTRIES = 1_000_000;
const MEASURE_TIMEOUT = Duration.minutes(5);
/** Direct children of the data folder that are the app's own, never a machine folder. */
const APP_FOLDERS: ReadonlySet<string> = new Set([
  "userdata",
  "runtime",
  "updates",
  "backups",
  "caches",
  "locks",
  "logs",
]);

export const ReclaimOfferKind = Schema.Literals(["leftover-worktree", "build-cache"]);
export type ReclaimOfferKind = typeof ReclaimOfferKind.Type;

export const ReclaimOfferReason = Schema.Literals([
  "git-work",
  "open-chat",
  "media",
  "large",
  "check-failed",
  "no-worktree",
  "slow-rebuild",
]);
export type ReclaimOfferReason = typeof ReclaimOfferReason.Type;

export const ReclaimOffer = Schema.Struct({
  kind: ReclaimOfferKind,
  /** The folder's real path. */
  path: Schema.String,
  label: Schema.String,
  /**
   * Leftover: the managed worktree folder it sits in. Build cache: the root
   * the search started from. Real paths.
   */
  root: Schema.String,
  /** Build cache: the `.uproject` file beside it. */
  uproject: Schema.optional(Schema.String),
  bytes: Schema.Number,
  newestMs: Schema.Number,
  reasons: Schema.Array(ReclaimOfferReason),
  detail: Schema.String,
});
export type ReclaimOffer = typeof ReclaimOffer.Type;

const ReclaimOffersState = Schema.Struct({
  checkedAt: Schema.String,
  offers: Schema.Array(ReclaimOffer),
});
type ReclaimOffersState = typeof ReclaimOffersState.Type;
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(ReclaimOffersState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(ReclaimOffersState));

/** Only what this module needs of a worktree set manifest; other fields are ignored. */
const decodeSetMembers = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      members: Schema.Array(Schema.Struct({ relativePath: Schema.String })),
    }),
  ),
);

/** What `read` returns; `checkedAt` is null when no pass recorded offers. */
export interface ReclaimOffersRead {
  readonly checkedAt: string | null;
  readonly offers: ReadonlyArray<ReclaimOffer>;
}

export interface ReclaimRemoveResult {
  readonly removed: boolean;
  readonly bytes: number;
  /** Why nothing was removed, a clause a person reads. */
  readonly reason?: string;
  /** What went, for the freed-space record. */
  readonly removal?: CleanupRemoval;
}

const changedMs = (stat: NodeFS.BigIntStats): number =>
  Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);

const lstatOrNull = (path: string) =>
  NodeFS.promises.lstat(path, { bigint: true }).catch(() => null);

/** Present, absent, or unknown (any error but "no such entry"). */
async function entryState(path: string): Promise<"present" | "absent" | "unknown"> {
  try {
    await NodeFS.promises.lstat(path);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

export interface FolderMeasure {
  /** Disk usage of every file, `node_modules` and `.git` included. */
  readonly bytes: number;
  /** Newest change of the folder and everything in it (`.DS_Store` aside). */
  readonly newestMs: number;
  /** A nested `.git` file whose linked worktree's Git folder exists, relative; null when none. */
  readonly nestedWorktree: string | null;
}

/**
 * Walks all of `root` without following links. Null when it could not see
 * everything: a read failed, a volume is mounted inside, or it hit its limit.
 * With `newerThan`, it stops at the first change after that time and answers
 * `"changed"`: a folder in use is not walked to its end.
 */
export async function measureFolder(
  root: string,
  signal: AbortSignal,
  newerThan?: number,
): Promise<FolderMeasure | "changed" | null> {
  const rootStat = await lstatOrNull(root);
  if (rootStat === null || !rootStat.isDirectory()) return null;
  let bytes = 0;
  let newestMs = changedMs(rootStat);
  if (newerThan !== undefined && newestMs > newerThan) return "changed";
  let nestedWorktree: string | null = null;
  let entries = 0;
  const pending = [root];
  while (pending.length > 0) {
    if (signal.aborted) return null;
    const dir = pending.pop()!;
    let names: Array<string>;
    try {
      names = await NodeFS.promises.readdir(dir);
    } catch {
      return null;
    }
    for (const name of names) {
      entries += 1;
      if (entries > MEASURE_MAX_ENTRIES) return null;
      const full = NodePath.join(dir, name);
      const stat = await lstatOrNull(full);
      if (stat === null || stat.dev !== rootStat.dev) return null;
      if (name !== ".DS_Store") newestMs = Math.max(newestMs, changedMs(stat));
      if (newerThan !== undefined && newestMs > newerThan) return "changed";
      if (stat.isDirectory()) {
        pending.push(full);
        continue;
      }
      bytes += Number(stat.blocks > 0n ? stat.blocks * 512n : stat.size);
      if (name === ".git" && stat.isFile() && nestedWorktree === null) {
        const gitDir = await linkedGitDir(full);
        if (gitDir === undefined) return null;
        if (gitDir !== null && (await entryState(gitDir)) !== "absent")
          nestedWorktree = NodePath.relative(root, dir);
      }
    }
  }
  return { bytes, newestMs, nestedWorktree };
}

/** The Git folder a `.git` file points at, null when it names none, undefined when unreadable. */
async function linkedGitDir(dotGit: string): Promise<string | null | undefined> {
  const text = await NodeFS.promises.readFile(dotGit, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  return match === null ? null : NodePath.resolve(NodePath.dirname(dotGit), match[1]!.trim());
}

/**
 * Whether a Git worktree is left in `folder`: a `.git` entry at it, or, for
 * a worktree set, any member with a `.git` entry. `unknown` when the folder or
 * its manifest cannot be read: such a folder is neither offered nor removed.
 */
export async function worktreeLeftIn(folder: string): Promise<"none" | "present" | "unknown"> {
  const dotGit = await entryState(NodePath.join(folder, ".git"));
  if (dotGit !== "absent") return dotGit === "present" ? "present" : "unknown";
  const manifest = worktreeSetManifestPath(folder, NodePath);
  const text = await NodeFS.promises
    .readFile(manifest, "utf8")
    .catch((error) => ((error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined));
  if (text === undefined) return "unknown";
  if (text === null) return "none";
  const set = decodeSetMembers(text);
  if (Option.isNone(set)) return "unknown";
  for (const member of set.value.members) {
    const memberPath = NodePath.resolve(folder, member.relativePath);
    // A member outside the folder is not this folder's to judge.
    if (!pathInside(folder, memberPath)) return "unknown";
    const state = await entryState(NodePath.join(memberPath, ".git"));
    if (state !== "absent") return state === "present" ? "present" : "unknown";
  }
  return "none";
}

const isHidden = (name: string) => name.startsWith(".");

/** A real folder (not a link) by `lstat`. */
const isRealDirectory = async (path: string) => (await lstatOrNull(path))?.isDirectory() === true;

/**
 * Whether `folder` is known to be a chat's folder: a set or origin record sits
 * beside it, or a chat records it as its worktree (`chatFolders`, real paths,
 * lower case when `foldCase`). A folder with neither may be something a person
 * made, so it is never offered.
 */
async function isChatFolder(
  folder: string,
  chatFolders: ReadonlySet<string>,
  foldCase: boolean,
): Promise<boolean> {
  if (chatFolders.has(foldCase ? folder.toLowerCase() : folder)) return true;
  return (
    (await entryState(worktreeSetManifestPath(folder, NodePath))) === "present" ||
    (await entryState(worktreeOriginPath(folder, NodePath))) === "present"
  );
}

/**
 * The chat folders in one managed worktree folder `root` (a real path), at
 * the two depths the orphan sweep walks: a direct child that is a chat folder
 * (`isChatFolder`), or a chat folder inside a direct child that is not one.
 * A folder holding a `.git`, a link, or a folder no record or chat names is
 * passed over: it may be a checkout of its own or something a person made.
 */
export async function leftoverCandidates(
  root: string,
  chatFolders: ReadonlySet<string>,
  foldCase: boolean,
): Promise<ReadonlyArray<string>> {
  const found: Array<string> = [];
  const childFolders = async (parent: string) => {
    const names = await NodeFS.promises.readdir(parent).catch(() => [] as Array<string>);
    const folders: Array<string> = [];
    for (const name of names) {
      if (isHidden(name)) continue;
      const child = NodePath.join(parent, name);
      if (!(await isRealDirectory(child))) continue;
      if ((await entryState(NodePath.join(child, ".git"))) !== "absent") continue;
      folders.push(child);
    }
    return folders;
  };
  for (const child of await childFolders(root)) {
    if (await isChatFolder(child, chatFolders, foldCase)) {
      found.push(child);
      continue;
    }
    for (const inner of await childFolders(child))
      if (await isChatFolder(inner, chatFolders, foldCase)) found.push(inner);
  }
  return found;
}

/**
 * The chat folder an Unreal cache under a managed worktree folder `root`
 * belongs to: the direct child of `root` when it is a chat folder, holds a
 * `.git` or is the project folder itself, else the folder inside it. Null when
 * `cache` sits directly in `root`.
 */
async function chatFolderOf(
  root: string,
  cache: string,
  chatFolders: ReadonlySet<string>,
  foldCase: boolean,
): Promise<string | null> {
  const parts = NodePath.relative(root, cache).split(NodePath.sep);
  if (parts.length < 2 || parts.some((part) => part === "" || part === "..")) return null;
  const first = NodePath.join(root, parts[0]!);
  if (
    (await entryState(NodePath.join(first, ".git"))) !== "absent" ||
    (await isChatFolder(first, chatFolders, foldCase))
  )
    return first;
  return parts.length < 3 ? first : NodePath.join(first, parts[1]!);
}

export interface UnrealCache {
  readonly cache: string;
  readonly uproject: string;
  readonly root: string;
}

/**
 * `Intermediate` and `DerivedDataCache` folders directly beside a `.uproject`
 * file under `root`, walking at most `UNREAL_MAX_DEPTH` folders down and
 * `UNREAL_MAX_ENTRIES` entries, never following links, never entering
 * `node_modules`, `.git` or another rebuildable folder, or another volume.
 */
export async function findUnrealCaches(root: string): Promise<ReadonlyArray<UnrealCache>> {
  const rootStat = await lstatOrNull(root);
  if (rootStat === null || !rootStat.isDirectory()) return [];
  const found: Array<UnrealCache> = [];
  let entries = 0;
  const pending: Array<[string, number]> = [[root, 0]];
  while (pending.length > 0) {
    const [dir, depth] = pending.pop()!;
    let dirents: Array<NodeFS.Dirent>;
    try {
      dirents = await NodeFS.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries += dirents.length;
    if (entries > UNREAL_MAX_ENTRIES) break;
    const uproject = dirents.find(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".uproject"),
    );
    for (const entry of dirents) {
      // A link is a symbolic link dirent, never a directory one: it is not followed.
      if (!entry.isDirectory()) continue;
      const full = NodePath.join(dir, entry.name);
      if (uproject !== undefined && UNREAL_CACHE_NAMES.includes(entry.name)) {
        found.push({ cache: full, uproject: NodePath.join(dir, uproject.name), root });
        continue;
      }
      if (entry.name === "node_modules" || entry.name === ".git" || isOpaqueFolder(full)) continue;
      if (depth + 1 > UNREAL_MAX_DEPTH) continue;
      const stat = await lstatOrNull(full);
      if (stat === null || stat.dev !== rootStat.dev) continue;
      pending.push([full, depth + 1]);
    }
  }
  return found;
}

/**
 * Direct children of the data folder `baseDir` that may hold work: not
 * hidden, not a link, not one of the app's own folders, and not an identity
 * home (a child holding a `userdata` folder or `statev2.sqlite`, looked at
 * for existence only).
 */
export async function machineFolders(baseDir: string): Promise<ReadonlyArray<string>> {
  const names = await NodeFS.promises.readdir(baseDir).catch(() => [] as Array<string>);
  const found: Array<string> = [];
  for (const name of names) {
    if (isHidden(name) || APP_FOLDERS.has(name)) continue;
    const child = NodePath.join(baseDir, name);
    if (!(await isRealDirectory(child))) continue;
    if ((await entryState(NodePath.join(child, "userdata"))) !== "absent") continue;
    if ((await entryState(NodePath.join(child, "statev2.sqlite"))) !== "absent") continue;
    found.push(child);
  }
  return found;
}

/** Why owners keep a leftover folder out, or null; and how many open chats still record it. */
export interface LeftoverOwnerVerdict {
  readonly blocked: string | null;
  readonly openChats: number;
}

/**
 * Judges a leftover folder's owners: `owners` holds the threads, sessions and
 * terminals overlapping it and the projects within it. A chat in any state
 * that merely records the folder keeps it in the offer; one with a run that
 * has not finished, a deleted one still cleaning up, any session or live
 * terminal, a project or another home keeps it out.
 */
export function leftoverOwnerVerdict(
  owners: WorktreeOwners,
  usedByAnotherHome: boolean,
): LeftoverOwnerVerdict {
  const openChats = owners.threads.filter(
    (thread) => worktreeThreadState(thread) === "open" || worktreeThreadState(thread) === "settled",
  ).length;
  const blocked = usedByAnotherHome
    ? "another Persi account on this computer uses it"
    : owners.terminals.length > 0
      ? "a terminal is open in it"
      : owners.sessions.length > 0
        ? "an agent session works in it"
        : owners.threads.some((thread) => thread.busy !== false)
          ? "a chat on it is running, waiting or queued"
          : owners.threads.some((thread) => thread.deleted)
            ? "a deleted chat on it is still being cleaned up"
            : owners.projects.length > 0
              ? "a project is rooted in it"
              : null;
  return { blocked, openChats };
}

/**
 * Why owners keep an Unreal cache, or null. `owners` overlap its project
 * folder, so a chat or session on the worktree around the project counts. A
 * live terminal, a session that is not at rest or a chat with a run that has
 * not finished keeps it: a build may be between steps. A chat or project that
 * only records the folder does not: the cache is rebuildable.
 */
export function buildCacheOwnerBlock(
  owners: WorktreeOwners,
  usedByAnotherHome: boolean,
): string | null {
  return usedByAnotherHome
    ? "another Persi account on this computer uses it"
    : owners.terminals.length > 0
      ? "a terminal is open in its project"
      : owners.sessions.some((session) => !worktreeSessionAtRest(session))
        ? "an agent session is working in its project"
        : owners.threads.some((thread) => thread.busy !== false)
          ? "a chat on its project is running, waiting or queued"
          : null;
}

/** The offer's reasons, Git work first (it names what would be lost). */
const REASON_ORDER: ReadonlyArray<ReclaimOfferReason> = [
  "git-work",
  "open-chat",
  "media",
  "large",
  "check-failed",
  "no-worktree",
  "slow-rebuild",
];

export interface ReclaimLeftoverOffersDeps<E> {
  readonly stateDir: string;
  /** The data folder; its direct children are searched for Unreal projects. */
  readonly baseDir: string;
  /**
   * The managed worktree folders, read for each pass and removal
   * (`managedWorktreesDirectories` passing `isSafeManagedWorktreeRoot`); a
   * missing one is skipped, the rest are used by their real paths.
   */
  readonly worktreeRoots: Effect.Effect<ReadonlyArray<string>>;
  /** The data folder's scratch folders, searched for Unreal projects; used by their real paths. */
  readonly scratchRoots: Effect.Effect<ReadonlyArray<string>>;
  readonly foldCase: boolean;
  /** Another instance's database in this folder, or null: its chats cannot be judged here. */
  readonly anotherInstance: Effect.Effect<string | null>;
  readonly processCwds: Effect.Effect<ReadonlyArray<string> | null>;
  readonly readBindings: Effect.Effect<WorktreeBindings, E>;
  readonly liveTerminals: () => ReadonlyArray<TerminalSummary>;
  readonly otherHomes: Effect.Effect<OtherHomesLivePaths>;
  /** Takes the workspace lease on one path (the lease the sweeps and turn starts take). */
  readonly guardRemoval: <A, E2>(
    path: string,
    effect: Effect.Effect<A, E2>,
  ) => Effect.Effect<A, E2>;
  /** Whether a process has a file open in a folder; null when unknown. Tests replace it. */
  readonly openFilesIn?: (folder: string) => Promise<boolean | null>;
}

export const makeReclaimLeftoverOffers = <E>(deps: ReclaimLeftoverOffersDeps<E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const statePath = path.join(deps.stateDir, RECLAIM_OFFERS_FILE);
    const openFilesIn = deps.openFilesIn ?? hasOpenFilesIn;
    // One writer of the offers file at a time: the pass or a removal on request.
    const lock = yield* Semaphore.make(1);

    const read: Effect.Effect<ReclaimOffersRead> = fs.readFileString(statePath).pipe(
      Effect.map((text) =>
        Option.match(decodeState(text), {
          onNone: (): ReclaimOffersRead => ({ checkedAt: null, offers: [] }),
          onSome: (state): ReclaimOffersRead => state,
        }),
      ),
      Effect.orElseSucceed((): ReclaimOffersRead => ({ checkedAt: null, offers: [] })),
    );

    const write = (state: ReclaimOffersState) =>
      Effect.gen(function* () {
        const temporary = `${statePath}.tmp`;
        yield* fs.makeDirectory(deps.stateDir, { recursive: true });
        yield* fs.writeFileString(temporary, encodeState(state));
        yield* fs.rename(temporary, statePath);
      }).pipe(
        // Unrecorded, the offers show after the next pass: nothing is removed meanwhile.
        Effect.catch((error) => Effect.logWarning("reclaim offers write failed", { error })),
      );

    const measure = (folder: string, newerThan?: number) =>
      Effect.tryPromise((signal) => measureFolder(folder, signal, newerThan)).pipe(
        Effect.timeoutOption(MEASURE_TIMEOUT),
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      );

    const promise = <A>(run: () => Promise<A>, fallback: A) =>
      Effect.tryPromise(run).pipe(Effect.orElseSucceed(() => fallback));

    interface OwnerSources {
      readonly bindings: WorktreeBindings;
      readonly others: OtherHomesLivePaths;
      /** Every chat's worktree folder, as `leftoverCandidates` compares them. */
      readonly chatFolders: ReadonlySet<string>;
    }

    /** Chats, sessions and other homes now; null when any cannot be read, which keeps everything. */
    const readOwnerSources: Effect.Effect<OwnerSources | null> = Effect.gen(function* () {
      const bindings = yield* deps.readBindings;
      const others = yield* deps.otherHomes;
      if (!others.ok) return null;
      const chatFolders = new Set(
        bindings.threads
          .flatMap((thread) => thread.paths)
          .map((each) => (deps.foldCase ? each.toLowerCase() : each)),
      );
      return { bindings, others, chatFolders } satisfies OwnerSources;
    }).pipe(Effect.option, Effect.map(Option.getOrNull));

    /** The threads, sessions and terminals overlapping `folder`, the projects within it, and other homes' use. */
    const ownersNow = (folder: string, sources: OwnerSources) =>
      Effect.gen(function* () {
        const spellings = yield* pathSpellings(folder);
        const users = yield* worktreeOwnersOf(sources.bindings, spellings, {
          match: "overlapping",
          terminals: deps.liveTerminals(),
        });
        // Projects only from inside: worktree roots may sit within a project folder.
        const within = yield* worktreeOwnersOf(sources.bindings, spellings, { match: "within" });
        return {
          owners: { ...users, projects: within.projects } satisfies WorktreeOwners,
          usedByAnotherHome: spellings.some((each) =>
            otherHomeUses(sources.others, each, deps.foldCase),
          ),
        };
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.option,
        Effect.map(Option.getOrNull),
      );

    /** A leftover folder's owners now, judged; null when they cannot be read (keeps it). */
    const ownersOf = (folder: string, sources: OwnerSources) =>
      ownersNow(folder, sources).pipe(
        Effect.map((found) =>
          found === null ? null : leftoverOwnerVerdict(found.owners, found.usedByAnotherHome),
        ),
      );

    const processInside = (cwds: ReadonlyArray<string>, folder: string) =>
      cwds.some((cwd) => pathInside(folder, cwd, deps.foldCase));

    /** One leftover folder judged for an offer; null when it is not offered. */
    const leftoverOffer = (
      root: string,
      folder: string,
      now: number,
      cwds: ReadonlyArray<string>,
      sources: OwnerSources,
    ) =>
      Effect.gen(function* () {
        if ((yield* promise(() => worktreeLeftIn(folder), "unknown" as const)) !== "none")
          return null;
        if (processInside(cwds, folder)) return null;
        const owners = yield* ownersOf(folder, sources);
        if (owners === null || owners.blocked !== null) return null;
        // Stops at the first entry changed in the last three days.
        const measured = yield* measure(folder, now - LEFTOVER_MIN_AGE_MS);
        if (measured === null || measured === "changed" || measured.nestedWorktree !== null)
          return null;
        const inspection = yield* inspectScratchFolder(git, folder);
        const reasons = new Set<ReclaimOfferReason>(inspection.reasons);
        reasons.add("no-worktree");
        const details: Array<string> = [];
        if (owners.openChats > 0) {
          reasons.add("open-chat");
          details.push(
            owners.openChats === 1
              ? "A chat that is not archived still records this folder."
              : `${owners.openChats} chats that are not archived still record this folder.`,
          );
        }
        if (inspection.detail !== "") details.push(inspection.detail);
        details.push(NO_WORKTREE);
        return {
          kind: "leftover-worktree",
          path: folder,
          label: path.basename(folder),
          root,
          bytes: measured.bytes,
          newestMs: measured.newestMs,
          reasons: REASON_ORDER.filter((reason) => reasons.has(reason)),
          detail: details.join(" "),
        } satisfies ReclaimOffer;
      });

    /** Each existing root as its real path, so every path under it compares with its real path. */
    const realRoots = (roots: Effect.Effect<ReadonlyArray<string>>) =>
      Effect.gen(function* () {
        const found: Array<string> = [];
        for (const root of yield* roots) {
          const real = yield* promise(() => NodeFS.promises.realpath(root), null);
          if (real !== null && !found.includes(real)) found.push(real);
        }
        return found;
      });
    const worktreeRoots = realRoots(deps.worktreeRoots);

    const leftoverOffers = (now: number) =>
      Effect.gen(function* () {
        const offers: Array<ReclaimOffer> = [];
        if ((yield* deps.anotherInstance) !== null) return offers;
        const cwds = yield* deps.processCwds;
        const sources = yield* readOwnerSources;
        if (cwds === null || sources === null) return offers;
        for (const root of yield* worktreeRoots)
          for (const folder of yield* promise(
            () => leftoverCandidates(root, sources.chatFolders, deps.foldCase),
            [],
          )) {
            const offer = yield* leftoverOffer(root, folder, now, cwds, sources);
            if (offer !== null) offers.push(offer);
          }
        return offers;
      });

    const unrealRoots = Effect.gen(function* () {
      const roots = [
        ...(yield* worktreeRoots),
        ...(yield* realRoots(deps.scratchRoots)),
        ...(yield* realRoots(promise(() => machineFolders(deps.baseDir), []))),
      ];
      return [...new Set(roots)];
    });

    const buildCacheOffers = Effect.gen(function* () {
      const offers: Array<ReclaimOffer> = [];
      const seen = new Set<string>();
      for (const root of yield* unrealRoots)
        for (const found of yield* promise(() => findUnrealCaches(root), [])) {
          if (seen.has(found.cache)) continue;
          seen.add(found.cache);
          const measured = yield* measure(found.cache);
          if (measured === null || measured === "changed") continue;
          offers.push({
            kind: "build-cache",
            path: found.cache,
            label: `${path.basename(path.dirname(found.cache))}/${path.basename(found.cache)}`,
            root: found.root,
            uproject: found.uproject,
            bytes: measured.bytes,
            newestMs: measured.newestMs,
            reasons: ["slow-rebuild"],
            detail: UNREAL_REASON,
          });
        }
      return offers;
    });

    // One pass at a time; a second request while one walks is dropped.
    const passLock = yield* Semaphore.make(1);

    /**
     * Looks again at every leftover folder and Unreal cache, and records the
     * offers. The walk holds no lock a removal waits on: only the write does,
     * and it leaves out any folder a removal took meanwhile.
     */
    const refresh = (now: number): Effect.Effect<void> =>
      passLock
        .withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            const leftovers = yield* leftoverOffers(now);
            const caches = yield* buildCacheOffers;
            const recorded = yield* lock.withPermits(1)(
              Effect.gen(function* () {
                const present: Array<ReclaimOffer> = [];
                for (const offer of [...leftovers, ...caches])
                  if (yield* promise(() => isRealDirectory(offer.path), false)) present.push(offer);
                yield* write({
                  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
                  offers: present,
                });
                return present;
              }),
            );
            const sum = (kind: ReclaimOfferKind) => recorded.filter((offer) => offer.kind === kind);
            yield* Effect.logInfo("reclaim offers checked", {
              leftoverFolders: sum("leftover-worktree").length,
              leftoverBytes: sum("leftover-worktree").reduce(
                (total, offer) => total + offer.bytes,
                0,
              ),
              buildCaches: sum("build-cache").length,
              buildCacheBytes: sum("build-cache").reduce((total, offer) => total + offer.bytes, 0),
            });
          }),
        )
        .pipe(Effect.asVoid);

    /** `refresh` when the last pass is older than `RECLAIM_OFFERS_INTERVAL_MS` (or in the future). */
    const refreshIfDue = (now: number) =>
      Effect.gen(function* () {
        const { checkedAt } = yield* read;
        const at = checkedAt === null ? Number.NaN : Date.parse(checkedAt);
        if (Number.isFinite(at) && at <= now && now - at < RECLAIM_OFFERS_INTERVAL_MS) return;
        yield* refresh(now);
      });

    const refuse = (reason: string): ReclaimRemoveResult => ({ removed: false, bytes: 0, reason });

    /** The lease on each folder's spelling and its real path, in a stable order. */
    const lease = <A, E2>(folders: ReadonlyArray<string>, effect: Effect.Effect<A, E2>) =>
      Effect.gen(function* () {
        const keys = new Set<string>();
        for (const folder of folders) {
          keys.add(folder);
          keys.add(yield* promise(() => NodeFS.promises.realpath(folder), folder));
        }
        return yield* [...keys]
          .toSorted()
          .reduceRight((inner, key) => deps.guardRemoval(key, inner), effect);
      });

    /** A real folder at exactly `folder` (no link anywhere on the way), on `root`'s volume. */
    const plainFolderOn = (folder: string, root: string) =>
      Effect.gen(function* () {
        const stat = yield* promise(() => lstatOrNull(folder), null);
        if (stat === null || !stat.isDirectory()) return "it is gone or is a link";
        const real = yield* promise(() => NodeFS.promises.realpath(folder), null);
        if (real !== folder) return "it is reached through a link";
        const rootStat = yield* promise(() => lstatOrNull(root), null);
        if (rootStat === null || rootStat.dev !== stat.dev) return "it is on another volume";
        return null;
      });

    const removeFolder = (folder: string) =>
      fs.remove(folder, { recursive: true }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("offered folder removal failed", { path: folder, error }).pipe(
            Effect.as(false),
          ),
        ),
      );

    const SOURCES_UNREAD = "its chats, sessions or other Persi accounts could not be read";

    const removeLeftover = (offer: ReclaimOffer) =>
      Effect.gen(function* () {
        if ((yield* deps.anotherInstance) !== null)
          return refuse("another copy of the app keeps its chats in this folder");
        const roots = yield* worktreeRoots;
        const parts = path.relative(offer.root, offer.path).split(path.sep);
        if (
          !roots.includes(offer.root) ||
          parts.length < 1 ||
          parts.length > 2 ||
          parts.some((part) => part === "" || part === "." || part === "..") ||
          path.join(offer.root, ...parts) !== offer.path
        )
          return refuse("it is not in a worktree folder the app manages");
        // Measured outside the lease: the walk of a large folder can take minutes.
        const fresh = yield* measure(offer.path, offer.newestMs);
        if (fresh === null) return refuse("its contents could not be read again");
        if (fresh === "changed" || fresh.nestedWorktree !== null)
          return refuse("it changed since it was offered");
        return yield* lease(
          [offer.path],
          Effect.gen(function* () {
            const place = yield* plainFolderOn(offer.path, offer.root);
            if (place !== null) return refuse(place);
            if ((yield* promise(() => worktreeLeftIn(offer.path), "unknown" as const)) !== "none")
              return refuse("a Git worktree is in it again");
            const cwds = yield* deps.processCwds;
            if (cwds === null) return refuse("running processes' folders are unknown");
            if (processInside(cwds, offer.path)) return refuse("a running process works in it");
            // Owners last, right before removal; an unreadable owner list keeps it.
            const sources = yield* readOwnerSources;
            if (sources === null) return refuse(SOURCES_UNREAD);
            const owners = yield* ownersOf(offer.path, sources);
            if (owners === null) return refuse(SOURCES_UNREAD);
            if (owners.blocked !== null) return refuse(owners.blocked);
            if (!(yield* removeFolder(offer.path))) return refuse("removing it failed");
            return {
              removed: true,
              bytes: fresh.bytes,
              removal: { rule: "reclaim-leftover", path: offer.path, apparentBytes: fresh.bytes },
            } satisfies ReclaimRemoveResult;
          }),
        );
      });

    const removeBuildCache = (offer: ReclaimOffer) =>
      Effect.gen(function* () {
        const project = path.dirname(offer.path);
        if (
          !UNREAL_CACHE_NAMES.includes(path.basename(offer.path)) ||
          offer.uproject === undefined ||
          path.dirname(offer.uproject) !== project
        )
          return refuse("it is not an Unreal Engine cache");
        const roots = yield* unrealRoots;
        if (!roots.includes(offer.root) || !pathInside(offer.root, offer.path, deps.foldCase))
          return refuse("it is no longer in a folder the app looks in");
        const fresh = yield* measure(offer.path, offer.newestMs);
        if (fresh === null) return refuse("its contents could not be read again");
        if (fresh === "changed") return refuse("it changed since it was offered");
        // In a chat's worktree, the chat's folder is where its agents and terminals work.
        const before = yield* readOwnerSources;
        if (before === null) return refuse(SOURCES_UNREAD);
        const chat = (yield* worktreeRoots).includes(offer.root)
          ? yield* promise(
              () => chatFolderOf(offer.root, offer.path, before.chatFolders, deps.foldCase),
              offer.root,
            )
          : null;
        const work = chat ?? project;
        const where = work === project ? "its project" : "the chat folder around it";
        return yield* lease(
          [offer.path, work],
          Effect.gen(function* () {
            const place = yield* plainFolderOn(offer.path, offer.root);
            if (place !== null) return refuse(place);
            const uproject = yield* promise(() => lstatOrNull(offer.uproject!), null);
            if (uproject === null || !uproject.isFile())
              return refuse("its .uproject file is gone, so it may not be a cache");
            const cwds = yield* deps.processCwds;
            if (cwds === null) return refuse("running processes' folders are unknown");
            if (processInside(cwds, work)) return refuse(`a running process works in ${where}`);
            const sources = yield* readOwnerSources;
            if (sources === null) return refuse(SOURCES_UNREAD);
            const found = yield* ownersNow(work, sources);
            if (found === null) return refuse(SOURCES_UNREAD);
            const blocked = buildCacheOwnerBlock(found.owners, found.usedByAnotherHome);
            if (blocked !== null) return refuse(blocked);
            const open = yield* promise(() => openFilesIn(offer.path), null);
            if (open === null) return refuse("open files in it could not be checked");
            if (open) return refuse("a process has a file open in it");
            if (!(yield* removeFolder(offer.path))) return refuse("removing it failed");
            return {
              removed: true,
              bytes: fresh.bytes,
              removal: {
                rule: "reclaim-build-cache",
                path: offer.path,
                apparentBytes: fresh.bytes,
              },
            } satisfies ReclaimRemoveResult;
          }),
        );
      });

    /**
     * Removes one offered folder a person asked for. `requested` is only
     * looked up in the offers file, under its kind; the path used is the
     * file's. Never fails: a refusal comes back with its reason.
     */
    const removeOffered = (kind: ReclaimOfferKind, requested: string) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const { offers } = yield* read;
          const offer = offers.find((entry) => entry.kind === kind && entry.path === requested);
          if (offer === undefined) return refuse("it is not offered");
          const result =
            kind === "leftover-worktree"
              ? yield* removeLeftover(offer)
              : yield* removeBuildCache(offer);
          if (!result.removed) return result;
          yield* Effect.logInfo("removed an offered folder on request", {
            kind,
            path: offer.path,
            bytes: result.bytes,
          });
          // Unrecorded, the next pass rewrites the file without it anyway.
          const latest = yield* read;
          yield* write({
            checkedAt:
              latest.checkedAt ??
              DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
            offers: latest.offers.filter((entry) => entry.path !== offer.path),
          });
          return result;
        }),
      );

    return { read, refresh, refreshIfDue, removeOffered };
  });
