// @effect-diagnostics nodeBuiltinImport:off -- hard-links Git object files between two folders on disk, synchronously, inside `checks copy`.
/**
 * Lets a checks copy share Git objects with its source repository after it
 * was cloned, not only at the clone.
 *
 * `git clone <local path>` hard-links the source's objects, but each later
 * `git fetch` from the source writes the new objects into packs of the
 * copy's own: one copy reached 30 GB that way. Before each fetch,
 * `shareSourceObjects` hard-links into the copy every complete pack the
 * source has and the copy lacks, and loose objects up to a bound, so the
 * fetch finds the commit already present and downloads nothing.
 *
 * Alternates (`clone --shared` or `--reference`) are not used: the source may
 * delete branches and collect garbage, or be removed, and the copy would
 * lose objects. A hard link keeps the file's data for as long as either name
 * exists, so the copy stays whole whatever the source does later.
 *
 * Only finished object files are linked: `pack-<hash>.pack`, then its `.rev`
 * when present, then its `.idx` last, so Git never sees an index without its
 * pack. Git's temporary names (`tmp_pack_*`, `tmp_obj_*`, `.tmp-*`), bitmaps,
 * cruft packs (`.mtimes`) and promisor packs are never linked, and an
 * existing file is never replaced. Every failure is quiet: another volume
 * (`EXDEV`), a refusal (`EPERM`), a pack that a repack in the source removed
 * meanwhile. The fetch then copies the objects as it did before.
 *
 * Linking alone would let a long-lived copy grow: when the source repacks,
 * the packs the copy linked earlier lose their name in the source and keep
 * their data only in the copy, next to the source's new pack the copy links
 * next. `dropRedundantPacks` removes a pack of the copy that only the copy
 * holds (one link) once every object in it is in another pack the copy keeps,
 * which `git repack -d` does for its own packs. It runs under the heavy-check
 * gate, so two callers never drop each other's covering pack. Anything it
 * cannot read keeps every pack.
 *
 * @module verificationCopyObjects
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Loose objects linked per call at most; a source with more is mostly packed after its next gc. */
export const SHARE_LOOSE_OBJECT_LIMIT = 20_000;

const PACK_INDEX = /^pack-[0-9a-f]{40,64}\.idx$/;
const LOOSE_DIR = /^[0-9a-f]{2}$/;
const LOOSE_NAME = /^[0-9a-f]{38,62}$/;

/** Errors after which no further link in this call can work. */
const STOP_CODES = new Set(["EXDEV", "EPERM", "EACCES", "EROFS", "ENOSPC", "EMLINK", "ENOTSUP"]);

export interface ShareObjectsResult {
  readonly packs: number;
  readonly looseObjects: number;
  /** Why linking stopped early, such as `EXDEV`; null when it ran to the end. */
  readonly stopped: string | null;
}

export interface ShareObjectsOptions {
  /** Creates a hard link; tests replace it to stand in for another volume. */
  readonly link?: (existing: string, created: string) => void;
  readonly looseLimit?: number;
}

const errorCode = (cause: unknown) => String((cause as NodeJS.ErrnoException).code ?? "unknown");

function isRealDirectory(path: string): boolean {
  try {
    const stat = NodeFS.lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return NodeFS.lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try {
    NodeFS.lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function readNames(dir: string): ReadonlyArray<string> {
  try {
    return NodeFS.readdirSync(dir).toSorted();
  } catch {
    return [];
  }
}

/**
 * The object folders a local source reads from: its own (for a linked
 * worktree, the common Git folder's) and each folder its alternates file
 * names. Empty when Git cannot answer, so nothing is linked.
 */
export function sourceObjectDirs(source: string, env?: NodeJS.ProcessEnv): ReadonlyArray<string> {
  let common: string;
  try {
    common = NodeChildProcess.execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: source,
      encoding: "utf8",
      env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return [];
  }
  if (common.length === 0) return [];
  const objects = NodePath.resolve(source, common, "objects");
  if (!isRealDirectory(objects)) return [];
  const dirs = [objects];
  let alternates = "";
  try {
    alternates = NodeFS.readFileSync(NodePath.join(objects, "info", "alternates"), "utf8");
  } catch {
    // Most repositories have none.
  }
  for (const line of alternates.split("\n")) {
    const entry = line.trim();
    // Quoted entries (C-style escapes) and comments are rare; leaving them out only links less.
    if (entry.length === 0 || entry.startsWith("#") || entry.startsWith('"')) continue;
    const dir = NodePath.resolve(objects, entry);
    if (isRealDirectory(dir) && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

class StopLinking extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Hard-links the source's finished packs and loose objects into
 * `copyObjects` (the copy's `.git/objects`). Never throws and never replaces
 * a file; see the module comment for what is linked.
 */
export function shareSourceObjects(
  sourceDirs: ReadonlyArray<string>,
  copyObjects: string,
  options: ShareObjectsOptions = {},
): ShareObjectsResult {
  const link = options.link ?? NodeFS.linkSync;
  const looseLimit = options.looseLimit ?? SHARE_LOOSE_OBJECT_LIMIT;
  let packs = 0;
  let looseObjects = 0;
  /** Links one file; false when it could not (already there, gone). Throws StopLinking. */
  const linkOne = (from: string, to: string): boolean => {
    try {
      link(from, to);
      return true;
    } catch (cause) {
      const code = errorCode(cause);
      if (STOP_CODES.has(code)) throw new StopLinking(code);
      return false;
    }
  };
  const copyPack = NodePath.join(copyObjects, "pack");
  try {
    if (!isRealDirectory(copyObjects) || !isRealDirectory(copyPack)) return result(0, 0, null);
    const realCopy = NodeFS.realpathSync(copyObjects);
    for (const sourceDir of sourceDirs) {
      if (!isRealDirectory(sourceDir)) continue;
      if (NodeFS.realpathSync(sourceDir) === realCopy) continue;
      packs += sharePacks(NodePath.join(sourceDir, "pack"), copyPack, linkOne);
      looseObjects += shareLoose(sourceDir, copyObjects, looseLimit - looseObjects, linkOne);
    }
    return result(packs, looseObjects, null);
  } catch (cause) {
    return result(packs, looseObjects, cause instanceof StopLinking ? cause.code : "unreadable");
  }
}

const result = (packs: number, looseObjects: number, stopped: string | null) => ({
  packs,
  looseObjects,
  stopped,
});

function sharePacks(
  sourcePack: string,
  copyPack: string,
  linkOne: (from: string, to: string) => boolean,
): number {
  if (!isRealDirectory(sourcePack)) return 0;
  const names = new Set(readNames(sourcePack));
  let linked = 0;
  for (const idx of names) {
    if (!PACK_INDEX.test(idx)) continue;
    const stem = idx.slice(0, -".idx".length);
    // Cruft and promisor packs mean something only with their marker file; bitmaps allow one per repository.
    if (names.has(`${stem}.mtimes`) || names.has(`${stem}.promisor`)) continue;
    const parts = [`${stem}.pack`, ...(names.has(`${stem}.rev`) ? [`${stem}.rev`] : []), idx];
    if (!parts.every((part) => isRegularFile(NodePath.join(sourcePack, part)))) continue;
    if (parts.some((part) => exists(NodePath.join(copyPack, part)))) continue;
    const made: Array<string> = [];
    let complete = true;
    try {
      // The index goes last: without it Git does not look at the pack at all.
      for (const part of parts) {
        const target = NodePath.join(copyPack, part);
        if (!linkOne(NodePath.join(sourcePack, part), target)) {
          complete = false;
          break;
        }
        made.push(target);
      }
    } finally {
      // A pack the source removed midway, or a stop: take back only this call's own links.
      if (!complete || made.length < parts.length)
        for (const target of made.toReversed()) NodeFS.rmSync(target, { force: true });
    }
    if (complete) linked += 1;
  }
  return linked;
}

function shareLoose(
  sourceObjects: string,
  copyObjects: string,
  limit: number,
  linkOne: (from: string, to: string) => boolean,
): number {
  let linked = 0;
  for (const dir of readNames(sourceObjects)) {
    if (linked >= limit) break;
    if (!LOOSE_DIR.test(dir)) continue;
    const from = NodePath.join(sourceObjects, dir);
    if (!isRealDirectory(from)) continue;
    const to = NodePath.join(copyObjects, dir);
    for (const name of readNames(from)) {
      if (linked >= limit) break;
      if (!LOOSE_NAME.test(name)) continue;
      const target = NodePath.join(to, name);
      if (exists(target) || !isRegularFile(NodePath.join(from, name))) continue;
      if (!isRealDirectory(to)) {
        try {
          NodeFS.mkdirSync(to);
        } catch (cause) {
          if (errorCode(cause) !== "EEXIST" || !isRealDirectory(to)) return linked;
        }
      }
      if (linkOne(NodePath.join(from, name), target)) linked += 1;
    }
  }
  return linked;
}

// ---------------------------------------------------------------------------
// Redundant packs
// ---------------------------------------------------------------------------

/** Objects read from all of a copy's indexes at most; a larger copy keeps every pack. */
export const REDUNDANT_PACK_OBJECT_LIMIT = 20_000_000;
const IDX_MAGIC = 0xff744f63;
const IDX_HEADER_BYTES = 8 + 256 * 4;

export interface DropRedundantPacksOptions {
  /** Hash length in bytes (20 for SHA-1, 32 for SHA-256); default asks Git, unknown drops nothing. */
  readonly hashBytes?: number;
}

/** The copy's hash length in bytes, or null when Git does not answer with a known format. */
function objectHashBytes(gitDir: string, env?: NodeJS.ProcessEnv): number | null {
  try {
    const format = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-object-format"], {
      cwd: gitDir,
      encoding: "utf8",
      env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return format === "sha1" ? 20 : format === "sha256" ? 32 : null;
  } catch {
    return null;
  }
}

/**
 * The sorted object names of a version 2 pack index, or null when the file
 * is not one or is not strictly sorted (then nothing is dropped).
 */
export function readPackIndexNames(idxPath: string, hashBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = NodeFS.openSync(idxPath, "r");
    const size = NodeFS.fstatSync(fd).size;
    const header = Buffer.alloc(IDX_HEADER_BYTES);
    if (NodeFS.readSync(fd, header, 0, IDX_HEADER_BYTES, 0) !== IDX_HEADER_BYTES) return null;
    if (header.readUInt32BE(0) !== IDX_MAGIC || header.readUInt32BE(4) !== 2) return null;
    const count = header.readUInt32BE(IDX_HEADER_BYTES - 4);
    // Names, CRCs and 4-byte offsets, then the two trailing hashes.
    if (size < IDX_HEADER_BYTES + count * (hashBytes + 8) + 2 * hashBytes) return null;
    const names = Buffer.alloc(count * hashBytes);
    if (NodeFS.readSync(fd, names, 0, names.length, IDX_HEADER_BYTES) !== names.length) return null;
    for (let index = 1; index < count; index += 1) {
      const previous = names.subarray((index - 1) * hashBytes, index * hashBytes);
      const current = names.subarray(index * hashBytes, (index + 1) * hashBytes);
      if (Buffer.compare(previous, current) >= 0) return null;
    }
    return names;
  } catch {
    return null;
  } finally {
    if (fd !== null) NodeFS.closeSync(fd);
  }
}

function holdsName(names: Buffer, name: Buffer, hashBytes: number): boolean {
  let low = 0;
  let high = names.length / hashBytes - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const order = Buffer.compare(
      names.subarray(middle * hashBytes, (middle + 1) * hashBytes),
      name,
    );
    if (order === 0) return true;
    if (order < 0) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

interface CopyPack {
  readonly stem: string;
  readonly names: Buffer;
  /** Only the copy holds the pack file: dropping it frees its space. */
  readonly ownOnly: boolean;
  /** `.keep`, `.promisor` or `.mtimes` beside it: Git gives it a meaning beyond its objects. */
  readonly marked: boolean;
  readonly mtimeMs: number;
}

/**
 * Removes packs of the copy (`copyObjects` is its `.git/objects`) that only
 * the copy holds and whose every object is in another pack it keeps, oldest
 * first, then loose objects that a pack holds (`git prune-packed`). Returns
 * the pack files removed. Never throws; unknown keeps everything. Call it
 * only under the heavy-check gate.
 */
export function dropRedundantPacks(
  copyObjects: string,
  env?: NodeJS.ProcessEnv,
  options: DropRedundantPacksOptions = {},
): ReadonlyArray<string> {
  const packDir = NodePath.join(copyObjects, "pack");
  if (!isRealDirectory(copyObjects) || !isRealDirectory(packDir)) return [];
  const hashBytes = options.hashBytes ?? objectHashBytes(NodePath.dirname(copyObjects), env);
  if (hashBytes === null) return [];
  const entries = new Set(readNames(packDir));
  const packs: Array<CopyPack> = [];
  let objects = 0;
  for (const idx of entries) {
    if (!PACK_INDEX.test(idx)) continue;
    const stem = idx.slice(0, -".idx".length);
    // An index without its pack serves no object, so it covers nothing.
    if (!entries.has(`${stem}.pack`)) continue;
    let pack: NodeFS.Stats;
    try {
      pack = NodeFS.lstatSync(NodePath.join(packDir, `${stem}.pack`));
    } catch {
      return [];
    }
    if (!pack.isFile()) return [];
    const names = readPackIndexNames(NodePath.join(packDir, idx), hashBytes);
    if (names === null) return [];
    objects += names.length / hashBytes;
    if (objects > REDUNDANT_PACK_OBJECT_LIMIT) return [];
    packs.push({
      stem,
      names,
      ownOnly: pack.nlink === 1,
      marked: [".keep", ".promisor", ".mtimes"].some((ext) => entries.has(`${stem}${ext}`)),
      mtimeMs: pack.mtimeMs,
    });
  }
  const dropped: Array<string> = [];
  const kept = new Set(packs);
  const candidates = packs
    .filter((pack) => pack.ownOnly && !pack.marked)
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs);
  for (const candidate of candidates) {
    const others = [...kept].filter((pack) => pack !== candidate);
    let covered = others.length > 0;
    for (let at = 0; covered && at < candidate.names.length; at += hashBytes) {
      const name = candidate.names.subarray(at, at + hashBytes);
      covered = others.some((pack) => holdsName(pack.names, name, hashBytes));
    }
    if (!covered) continue;
    try {
      // The index first: without it Git no longer looks at the pack.
      for (const ext of [".idx", ".rev", ".bitmap", ".pack"])
        NodeFS.rmSync(NodePath.join(packDir, `${candidate.stem}${ext}`), { force: true });
    } catch {
      // A partly removed pack has no index left, so Git ignores it; stop here.
      break;
    }
    kept.delete(candidate);
    dropped.push(NodePath.join(packDir, `${candidate.stem}.pack`));
  }
  try {
    NodeChildProcess.execFileSync("git", ["prune-packed", "--quiet"], {
      cwd: NodePath.dirname(copyObjects),
      env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
      stdio: "ignore",
    });
  } catch {
    // Loose objects that stay cost space only.
  }
  return dropped;
}
