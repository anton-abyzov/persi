/**
 * Where a project's turns run when its attached folder may be gone.
 *
 * A project's folder can disappear without the project being wrong: it was deleted, it
 * is a link onto a drive that is not connected, or something else sits at its path. Its
 * threads then run in the project's app-managed folder, as a project with no folder
 * does, and are told so. The stored path is never created or written: an empty folder
 * there would hide a returning drive or shadow the repository. The folder is checked on
 * every call, so work goes back to it by itself once it returns.
 *
 * This is opt-in. `runtimeRootOf` and `ensureProjectRuntimeRoot` stay strict: their
 * callers (repository clones, plan checks, reports, designs) must not silently move to
 * an empty folder.
 *
 * A folder the server cannot read (permission denied, I/O error) is not missing. It
 * keeps its path so the failure names the real cause.
 *
 * @module ProjectRunFolder
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - plain helpers shared by promise and Effect callers.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - plain helpers shared by promise and Effect callers.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";

import { ensureProjectRuntimeRoot } from "./ProjectRuntimeRoot.ts";

export type MissingProjectFolderReason = "deleted" | "dangling_link" | "not_a_folder";

/** Why a project's folder cannot be used, in terms a person can act on. */
export interface MissingProjectFolderFact {
  /** The stored project folder. */
  readonly path: string;
  readonly reason: MissingProjectFolderReason;
  /** For a link: where it points, resolved against the link's own folder. */
  readonly linkTarget?: string;
  /** The highest path that does not exist, such as an absent drive's mount point. */
  readonly firstMissing?: string;
  /** The drive's name when `firstMissing` is a mount point under `/Volumes`. */
  readonly volume?: string;
}

/** {@link MissingProjectFolderFact} plus the app-managed folder the turn runs in. */
export interface MissingProjectFolder extends MissingProjectFolderFact {
  readonly runFolder: string;
}

export type ProjectFolderState =
  | { readonly kind: "present" }
  | ({ readonly kind: "absent" } & MissingProjectFolderFact)
  | { readonly kind: "unreadable"; readonly path: string; readonly code: string };

export interface RunFolder {
  readonly cwd: string;
  readonly missingProjectFolder?: MissingProjectFolder;
}

/** A folder check never waits on a hung mount longer than this. */
const INSPECT_TIMEOUT_MS = 3_000;
const MAX_LINK_HOPS = 16;

const errorCode = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : "UNKNOWN";

const isAbsentCode = (code: string): boolean => code === "ENOENT" || code === "ENOTDIR";

const volumeOf = (path: string | undefined): string | undefined => {
  if (path === undefined) return undefined;
  const match = /^\/Volumes\/([^/]+)$/.exec(path);
  return match?.[1];
};

type Walked =
  | { readonly kind: "absent"; readonly fact: Omit<MissingProjectFolderFact, "path"> }
  | { readonly kind: "unreadable"; readonly code: string };

/**
 * Walks up from a path that does not resolve to the reason: a dangling link on the way,
 * or the highest path that is simply not there.
 */
const walkAbsent = async (start: string, hops: number): Promise<Walked> => {
  let child: string | undefined;
  let current = NodePath.resolve(start);
  for (;;) {
    let entry: Awaited<ReturnType<typeof NodeFSP.lstat>> | null;
    try {
      entry = await NodeFSP.lstat(current);
    } catch (cause) {
      const code = errorCode(cause);
      if (!isAbsentCode(code)) return { kind: "unreadable", code };
      entry = null;
    }
    if (entry !== null) {
      const linkedFolder =
        entry.isSymbolicLink() &&
        (await NodeFSP.stat(current).then(
          (stats) => stats.isDirectory(),
          () => false,
        ));
      if (entry.isSymbolicLink() && !linkedFolder) {
        let raw: string;
        try {
          raw = await NodeFSP.readlink(current);
        } catch (cause) {
          return { kind: "unreadable", code: errorCode(cause) };
        }
        // Against the link's real folder, as the system resolves it.
        const linkFolder = await NodeFSP.realpath(NodePath.dirname(current)).catch(() =>
          NodePath.dirname(current),
        );
        const linkTarget = NodePath.resolve(linkFolder, raw);
        if (hops >= MAX_LINK_HOPS) return { kind: "unreadable", code: "ELOOP" };
        const beyond = await walkAbsent(linkTarget, hops + 1);
        if (beyond.kind === "unreadable") return beyond;
        const firstMissing = beyond.fact.firstMissing ?? linkTarget;
        const volume = volumeOf(firstMissing);
        return {
          kind: "absent",
          fact: {
            reason: "dangling_link",
            linkTarget,
            firstMissing,
            ...(volume === undefined ? {} : { volume }),
          },
        };
      }
      if (child === undefined || (!entry.isDirectory() && !linkedFolder)) {
        // Something that is not a folder sits at the path, or on the way to it.
        return { kind: "absent", fact: { reason: "not_a_folder" } };
      }
      const volume = volumeOf(child);
      return {
        kind: "absent",
        fact: {
          reason: "deleted",
          firstMissing: child,
          ...(volume === undefined ? {} : { volume }),
        },
      };
    }
    const parent = NodePath.dirname(current);
    if (parent === current)
      return { kind: "absent", fact: { reason: "deleted", firstMissing: current } };
    child = current;
    current = parent;
  }
};

const inspectNow = async (root: string): Promise<ProjectFolderState> => {
  try {
    const stats = await NodeFSP.stat(root);
    if (stats.isDirectory()) return { kind: "present" };
    return { kind: "absent", path: root, reason: "not_a_folder" };
  } catch (cause) {
    const code = errorCode(cause);
    if (!isAbsentCode(code)) return { kind: "unreadable", path: root, code };
  }
  const walked = await walkAbsent(root, 0);
  return walked.kind === "unreadable"
    ? { kind: "unreadable", path: root, code: walked.code }
    : { kind: "absent", path: root, ...walked.fact };
};

/**
 * Whether a project folder is there. Reads only (`stat`, `lstat`, `readlink`): nothing
 * is created, and no result is cached.
 */
export const inspectProjectFolder = (root: string): Promise<ProjectFolderState> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ProjectFolderState>((resolve) => {
    // @effect-diagnostics-next-line globalTimers:off - a plain promise helper, no Effect runtime here.
    timer = setTimeout(
      () => resolve({ kind: "unreadable", path: root, code: "ETIMEDOUT" }),
      INSPECT_TIMEOUT_MS,
    );
  });
  return Promise.race([inspectNow(root), timedOut]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
};

/**
 * The folder a project-folder thread runs in now: the attached folder when it is there
 * (or cannot be read), else the app-managed folder with the reason. A project with no
 * folder runs in its app-managed folder, as before.
 */
export const resolveRunFolder = async (
  baseDir: string,
  project: { readonly id: string; readonly workspaceRoot: string | null },
): Promise<RunFolder> => {
  if (project.workspaceRoot === null)
    return { cwd: await ensureProjectRuntimeRoot(baseDir, project) };
  const state = await inspectProjectFolder(project.workspaceRoot);
  if (state.kind !== "absent") return { cwd: project.workspaceRoot };
  const { kind: _kind, ...fact } = state;
  let runFolder: string;
  try {
    runFolder = await ensureProjectRuntimeRoot(baseDir, { id: project.id, workspaceRoot: null });
  } catch {
    // No app folder either: keep the stored path, so the session-open check refuses it.
    return { cwd: project.workspaceRoot };
  }
  return { cwd: runFolder, missingProjectFolder: { ...fact, runFolder } };
};

/**
 * {@link resolveRunFolder} for Effect callers, with the data folder read from
 * ServerConfig. Without it (layers built for tests) the stored folder is returned
 * unchecked, and `cwd` is null for a project with no folder.
 */
export const runFolderOf = (project: {
  readonly id: string;
  readonly workspaceRoot: string | null;
}): Effect.Effect<{
  readonly cwd: string | null;
  readonly missingProjectFolder?: MissingProjectFolder;
}> =>
  Effect.gen(function* () {
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isNone(config)) return { cwd: project.workspaceRoot };
    return yield* Effect.tryPromise(() => resolveRunFolder(config.value.baseDir, project)).pipe(
      Effect.orElseSucceed(() => ({ cwd: project.workspaceRoot })),
    );
  });

/** One sentence saying why the folder is unavailable, naming the link target or drive. */
export const describeMissingProjectFolder = (fact: MissingProjectFolderFact): string => {
  if (fact.reason === "dangling_link") {
    const where =
      fact.volume !== undefined
        ? `the drive "${fact.volume}" is not connected`
        : fact.firstMissing !== undefined && fact.firstMissing !== fact.linkTarget
          ? `${fact.firstMissing} is not there`
          : "that folder is not there";
    return `Project folder ${fact.path} is a link to ${fact.linkTarget ?? "another folder"}, and ${where}.`;
  }
  if (fact.reason === "not_a_folder") return `Project folder ${fact.path} is not a folder.`;
  if (fact.volume !== undefined)
    return `Project folder ${fact.path} is on the drive "${fact.volume}", which is not connected.`;
  return fact.firstMissing !== undefined && fact.firstMissing !== fact.path
    ? `Project folder ${fact.path} is missing: ${fact.firstMissing} is not there.`
    : `Project folder ${fact.path} is missing.`;
};
