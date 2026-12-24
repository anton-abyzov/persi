/**
 * The owner record of a thread's single worktree: which repository the
 * folder was made from, kept beside the folder
 * (`.<folder>.worktree-origin.json`) so it survives the folder being deleted
 * and restore can go straight back to that repository. A worktree set keeps
 * its members in its own manifest (worktreeSet.ts); this file is a separate
 * one because a set manifest changes how many modules treat the folder.
 *
 * @module worktreeOrigin
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

const WorktreeOrigin = Schema.Struct({
  version: Schema.Literal(1),
  /** The repository's main checkout, absolute. */
  repository: Schema.String,
  branch: Schema.String,
  /** The branch or ref the worktree was cut from, when known. */
  baseRef: Schema.optional(Schema.String),
  createdAt: Schema.String,
});
export type WorktreeOrigin = typeof WorktreeOrigin.Type;
/** Numbers this process's temporary files; the pid tells processes apart. */
let temporarySequence = 0;
const decodeOrigin = Schema.decodeUnknownEffect(Schema.fromJsonString(WorktreeOrigin));
const encodeOrigin = Schema.encodeEffect(Schema.fromJsonString(WorktreeOrigin));

/** The record beside the thread folder; dot-prefixed so folder scans skip it. */
export function worktreeOriginPath(
  threadFolder: string,
  path: Pick<Path.Path, "join" | "dirname" | "basename">,
): string {
  return path.join(
    path.dirname(threadFolder),
    `.${path.basename(threadFolder)}.worktree-origin.json`,
  );
}

/** The folder's owner record, or null when there is none or it can't be read. */
export const readWorktreeOrigin = Effect.fn("worktreeOrigin.read")(function* (
  threadFolder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = worktreeOriginPath(threadFolder, path);
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return null;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap((text) => decodeOrigin(text)),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * Records the repository the folder was made from. A record that already
 * names another repository is kept and the write is refused, unless the
 * caller passes `replace`: only one that just read git's own answer (it
 * added the worktree there, or the folder's registration names it) may, and
 * that answer outranks an older record. The same repository refreshes the
 * branch and base and keeps the original date. Written to a temporary file,
 * then renamed.
 */
export const writeWorktreeOrigin = Effect.fn("worktreeOrigin.write")(function* (
  threadFolder: string,
  origin: { readonly repository: string; readonly branch: string; readonly baseRef?: string },
  options?: { readonly replace?: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = worktreeOriginPath(threadFolder, path);
  const repository = path.resolve(origin.repository);
  const found = yield* readWorktreeOrigin(threadFolder);
  const other = found !== null && !(yield* sameFolder(found.repository, repository));
  if (other && options?.replace !== true) return "refused" as const;
  const existing = other ? null : found;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  // A refresh that names no base keeps the one the folder was made from.
  const baseRef = origin.baseRef ?? existing?.baseRef;
  const text = yield* encodeOrigin({
    version: 1,
    repository: existing?.repository ?? repository,
    branch: origin.branch,
    ...(baseRef ? { baseRef } : {}),
    createdAt: existing?.createdAt ?? DateTime.formatIso(yield* DateTime.now),
  });
  // Each writer its own temporary file: a cleanup, a restore and a folder
  // change can write the same record at once.
  temporarySequence += 1;
  const nonce = (yield* Random.nextInt).toString(36);
  const temporary = `${file}.${process.pid}.${temporarySequence}.${nonce}.tmp`;
  yield* fs.writeFileString(temporary, `${text}\n`).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.tapError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
  return other ? ("replaced" as const) : ("written" as const);
});

export const removeWorktreeOrigin = Effect.fn("worktreeOrigin.remove")(function* (
  threadFolder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(worktreeOriginPath(threadFolder, path), { force: true });
});

/** A folder spelled for comparison: Windows paths ignore case, others keep it. */
export function comparableFolder(
  folder: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? folder.toLowerCase() : folder;
}

/** Two spellings of one folder: equal once resolved, or once symlinks are followed. */
export const sameFolder = (left: string, right: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const key = (folder: string) => comparableFolder(path.resolve(folder));
    if (key(left) === key(right)) return true;
    const real = (folder: string) =>
      fs.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
    return key(yield* real(left)) === key(yield* real(right));
  });
