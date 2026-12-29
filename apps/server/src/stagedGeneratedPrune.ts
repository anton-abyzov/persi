// @effect-diagnostics nodeBuiltinImport:off - renames and stats one folder without following links, as worktreeCleanupRemoval.ts does.
/**
 * Generated output a rule may remove from a worktree that stays, and its
 * staged removal. Used by the chat worktree pass (worktreeCleanupRemoval.ts)
 * and the idle pass for worktrees no chat records (idleRebuildablePrune.ts).
 *
 * @module stagedGeneratedPrune
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

import {
  BUILD_OUTPUT_WALK_MAX_ENTRIES,
  isRebuildableBuildOutputDir,
  isSameDirectoryIdentity,
  type TreeStatEntry,
  verifyStagedGeneratedOutput,
  verifyTreeSnapshotUnchanged,
} from "./worktreeCleanupWalks.ts";
import { generatedOutputDir, type GeneratedOutputKind } from "./worktreeGeneratedOutput.ts";
import { openFilesUnder } from "./worktreeRemovalFailures.ts";

const STAGED_WALK_TIMEOUT = Duration.seconds(30);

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

/**
 * Names on the generated-output lists that a rule never removes from a folder
 * that stays: `build` and `out` hold what people save by hand, `.cache` may
 * hold local data, and a generated Xcode project (`Generated`, `*.xcodeproj`)
 * needs its generator run again before the checkout opens.
 */
const KEPT_BY_NAME: ReadonlySet<string> = new Set(["build", "out", ".cache", "Generated"]);
const BUILD_OUTPUT_NAME = /^(dist|dist-electron|\.astro|\.build|\.generated)$/;

/**
 * Whether a Git-ignored directory entry (Git's `--directory` listing, with
 * its trailing slash) is generated output this rule may remove from a folder
 * that stays, and how media in it counts: "checked" keeps the folder that
 * holds any, "opaque" is filled by a build alone.
 */
export function idleGeneratedKind(entry: string): GeneratedOutputKind | null {
  if (!entry.endsWith("/") || entry.includes("\\")) return null;
  const name = entry.slice(0, -1).split("/").pop() ?? "";
  if (KEPT_BY_NAME.has(name) || name.endsWith(".xcodeproj")) return null;
  if (BUILD_OUTPUT_NAME.test(name)) {
    if (!isRebuildableBuildOutputDir(entry)) return null;
    // A Swift build folder is filled by the build alone. A `dist` may hold a
    // render or an export somebody made, so media in it keeps it.
    return name === ".build" ? "opaque" : "checked";
  }
  return generatedOutputDir(entry);
}

async function verifiedGeneratedFolder(
  realMember: string,
  memberDevice: bigint,
  relative: string,
): Promise<{ readonly real: string; readonly dev: bigint; readonly ino: bigint } | null> {
  if (relative === "" || NodePath.isAbsolute(relative) || relative.includes("\\")) return null;
  const segments = relative.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return null;
  if (idleGeneratedKind(`${relative}/`) === null) return null;
  const expected = NodePath.join(realMember, ...segments);
  try {
    const stat = await NodeFSP.lstat(expected, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== memberDevice) return null;
    const real = await NodeFSP.realpath(expected);
    if (real !== expected || !inside(realMember, real) || real === realMember) return null;
    return { real, dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

/**
 * Removes generated-output folders from one repository that stays, each on
 * its own: it is set aside under a hidden name beside itself, so no process
 * can open a file in it by its path; open files are checked; it is walked
 * under the name Git listed it by (secrets, nested repositories, links out,
 * protected folders and, for a "checked" kind, media all keep it); and it is
 * removed only if it is still the same directory with the same content. A
 * folder that fails a check gets its name back, and the others go on. A
 * folder never contains another one here: Git lists an ignored directory
 * whole, without what is inside it.
 */
export const pruneStagedGeneratedFolders = <E = never, R = never>(input: {
  readonly realMember: string;
  readonly folders: ReadonlyArray<{
    readonly relative: string;
    readonly media: GeneratedOutputKind;
  }>;
  readonly fs: FileSystem.FileSystem;
  readonly platform: NodeJS.Platform;
  readonly stillSafe: Effect.Effect<boolean, E, R>;
  readonly probeOpenFiles?: typeof openFilesUnder;
  /** Told why one folder stayed, for the log. */
  readonly onSkip?: (relative: string, why: string) => void;
}): Effect.Effect<ReadonlyArray<string>, never, R> =>
  Effect.gen(function* () {
    const { realMember, fs, platform } = input;
    const removed: Array<string> = [];
    if (input.folders.length === 0) return removed;
    const probeOpenFiles = input.probeOpenFiles ?? openFilesUnder;
    const stillSafe = input.stillSafe.pipe(Effect.orElseSucceed(() => false));
    const holdersClear = Effect.promise(() =>
      probeOpenFiles(realMember, platform, { requireVerified: true }),
    ).pipe(Effect.map((holders) => holders !== null && holders.length === 0));
    const memberStat = yield* Effect.promise(() =>
      NodeFSP.lstat(realMember, { bigint: true }).catch(() => null),
    );
    if (memberStat === null || !memberStat.isDirectory() || memberStat.isSymbolicLink())
      return removed;
    const paths = input.folders.map((folder) => folder.relative);
    // One folder inside another would move with it and lose its own identity check.
    const overlapping = (relative: string) =>
      paths.some(
        (other) =>
          other !== relative &&
          (other.startsWith(`${relative}/`) || relative.startsWith(`${other}/`)),
      );

    for (const folder of input.folders) {
      const skip = (why: string) => input.onSkip?.(folder.relative, why);
      if (overlapping(folder.relative)) {
        skip("It holds, or lies in, another folder on the list.");
        continue;
      }
      if (!(yield* holdersClear)) {
        skip("Open-file holders could not be verified, or a process holds a file in it.");
        // Nothing else in this repository can be verified either.
        break;
      }
      const identity = yield* Effect.promise(() =>
        verifiedGeneratedFolder(realMember, memberStat.dev, folder.relative),
      );
      if (identity === null) {
        skip("It is a link, on another volume, outside the worktree, or not on the list.");
        continue;
      }
      if (!(yield* stillSafe)) {
        skip("Its use changed right before pruning.");
        break;
      }
      const hi = yield* Random.nextIntBetween(0, 0x1_0000_0000);
      const lo = yield* Random.nextIntBetween(0, 0x1_0000_0000);
      const token = `${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
      const stagedPath = NodePath.join(
        NodePath.dirname(identity.real),
        `.specwithcode-prune-${token}`,
      );
      const state = { staged: false, removalStarted: false };
      const restore = Effect.promise(async () => {
        if (!state.staged || state.removalStarted) return;
        const vacant = await NodeFSP.lstat(identity.real).then(
          () => false,
          () => true,
        );
        if (!vacant || !(await isSameDirectoryIdentity(stagedPath, identity))) return;
        await NodeFSP.rename(stagedPath, identity.real).catch(() => undefined);
      });
      const outcome = yield* Effect.gen(function* () {
        const renamed = yield* Effect.uninterruptible(
          Effect.promise(async () => {
            const ok = await NodeFSP.rename(identity.real, stagedPath).then(
              () => true,
              () => false,
            );
            // A rename that reported failure may still have happened.
            state.staged = ok || (await isSameDirectoryIdentity(stagedPath, identity));
            return ok;
          }),
        );
        if (!renamed) return "It could not be set aside.";
        if (!(yield* holdersClear))
          return "Open-file holders could not be verified, or a process holds a file in it.";
        if (!(yield* Effect.promise(() => isSameDirectoryIdentity(stagedPath, identity))))
          return "It changed while it was set aside.";
        const walked = yield* Effect.promise((signal) =>
          verifyStagedGeneratedOutput({
            root: realMember,
            stagedDir: posix(NodePath.relative(realMember, stagedPath)),
            listedDir: `${folder.relative}/`,
            kind: folder.media,
            budget: { remaining: BUILD_OUTPUT_WALK_MAX_ENTRIES },
            signal,
          }).catch(() => "blocked" as const),
        ).pipe(
          Effect.timeoutOption(STAGED_WALK_TIMEOUT),
          Effect.map((result) => (Option.isSome(result) ? result.value : ("blocked" as const))),
        );
        if (walked === "media") return "It holds media or test results.";
        if (walked === "blocked")
          return "It holds a repository, a secret, a protected folder or a link out, or its walk ran out.";
        const snapshot: ReadonlyArray<TreeStatEntry> = walked;
        if (!(yield* holdersClear))
          return "Open-file holders could not be verified, or a process holds a file in it.";
        if (!(yield* stillSafe)) return "Its use changed right before pruning.";
        if (!(yield* Effect.promise(() => isSameDirectoryIdentity(stagedPath, identity))))
          return "It changed while it was set aside.";
        const unchanged = yield* Effect.promise((signal) =>
          verifyTreeSnapshotUnchanged(snapshot, signal).catch(() => false),
        ).pipe(
          Effect.timeoutOption(STAGED_WALK_TIMEOUT),
          Effect.map((result) => Option.isSome(result) && result.value),
        );
        if (!unchanged) return "It changed while it was checked.";
        const gone = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            state.removalStarted = true;
            return yield* fs.remove(stagedPath, { recursive: true }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          }),
        );
        return gone ? null : "It could not be removed.";
      }).pipe(Effect.ensuring(restore));
      if (outcome === null) removed.push(folder.relative);
      else skip(outcome);
    }
    return removed;
  }).pipe(Effect.withSpan("IdleRebuildablePrune.pruneStagedGeneratedFolders"));
