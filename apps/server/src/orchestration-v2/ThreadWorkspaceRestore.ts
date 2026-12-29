/**
 * ThreadWorkspaceRestore - recreates a thread's deleted worktree folder from
 * its own branch, at the exact path the thread records.
 *
 * A removed folder may belong to a repository other than the project's: a
 * thread launched in a nested or sibling checkout keeps its worktree under
 * `<worktrees>/<repo>/<slug>`, and the project folder may have changed since.
 * The owning repository is the one in the folder's owner record
 * (worktreeOrigin.ts) when there is one, and nothing else is tried while it
 * can't be reached; otherwise it is searched for in the
 * folders next to it, the project folder, the project's former folders and a
 * sibling of the project folder named like the parent folder. The folder is
 * never recreated from another branch here; `recreateOnFreshBranch` makes a
 * new one for a caller that decided nothing can be lost. A worktree set
 * (worktreeSet.ts) recreates each missing member from its own repository.
 *
 * @module ThreadWorkspaceRestore
 */
import {
  GitCommandError,
  type ThreadId,
  type VcsRestoreThreadWorkspaceInput,
  type VcsRestoreThreadWorkspaceResult,
} from "@specweave-studio/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { withWorktreeFolderLease } from "../git/worktreeOwnership.ts";
import { restoreWorktreeSet } from "../git/worktreeSetGit.ts";
import {
  comparableFolder,
  readWorktreeOrigin,
  sameFolder,
  writeWorktreeOrigin,
} from "../worktreeOrigin.ts";
import { readWorktreeSet } from "../worktreeSet.ts";
import * as ProjectFormerRoots from "../project/ProjectFormerRoots.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Folders read next to the missing one; a worktrees folder can hold hundreds. */
const MAX_SIBLING_FOLDERS = 200;
const MAX_FAILURE_MESSAGE_LENGTH = 400;

const isGitCommandError = Schema.is(GitCommandError);

/**
 * GitWorkflowService routes each command to a VCS driver first; a folder with
 * no Git repository (a plain folder, or one that is gone) fails that routing
 * as `vcs-route` without a git `reason`.
 */
const isNotARepository = (error: unknown): boolean =>
  isGitCommandError(error) && error.command === "vcs-route";

/**
 * Runs `effect`, recovering from any failure (a missing file, a test double
 * without the method) with `fallback`; an interrupt keeps cancelling.
 */
const attemptOr = <A, B, E, R>(
  effect: () => Effect.Effect<A, E, R>,
  fallback: () => B,
): Effect.Effect<A | B, never, R> =>
  Effect.suspend(effect).pipe(
    Effect.exit,
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit)
        ? Effect.succeed<A | B>(exit.value)
        : Cause.hasInterruptsOnly(exit.cause)
          ? Effect.interrupt
          : Effect.succeed<A | B>(fallback()),
    ),
  );

/**
 * The main repository that owns the checkout at `folder`: the folder itself
 * when its `.git` is a directory, else the common directory its `.git` file
 * points to. Undefined for anything else (a submodule, a plain folder, a
 * repository that is no longer there).
 */
export const owningRepository = (folder: string) =>
  attemptOr(
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dotGit = path.join(folder, ".git");
        const info = yield* fileSystem.stat(dotGit);
        if (info.type === "Directory") return folder;
        if (info.type !== "File") return undefined;
        const pointer = /^gitdir:\s*(.+)$/mu
          .exec(yield* fileSystem.readFileString(dotGit))?.[1]
          ?.trim();
        if (!pointer) return undefined;
        const gitDir = path.resolve(folder, pointer);
        // git writes `commondir` into each linked worktree's admin folder.
        const commonPointer = yield* attemptOr(
          () => fileSystem.readFileString(path.join(gitDir, "commondir")),
          () => undefined,
        );
        const commonDir = commonPointer?.trim()
          ? path.resolve(gitDir, commonPointer.trim())
          : path.basename(path.dirname(gitDir)) === "worktrees"
            ? path.dirname(path.dirname(gitDir))
            : undefined;
        // A repository moved or deleted since leaves the pointer dangling.
        if (commonDir === undefined || !(yield* fileSystem.exists(commonDir))) return undefined;
        // A bare repository is its own common directory.
        return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
      }),
    () => undefined,
  );

/** Where a candidate repository came from. */
export type WorktreeRepositorySource =
  | "owner-record"
  | "sibling-checkouts"
  | "project"
  | "former-project"
  | "shared-siblings"
  | "named-sibling";

export interface WorktreeRepositoryCandidate {
  readonly repository: string;
  readonly source: WorktreeRepositorySource;
  /**
   * The repository is known to own folders like this one, so its answer that
   * the branch is missing counts. A guess (one of several repositories
   * sharing the folder, a folder that only has the right name) never does.
   */
  readonly authoritative: boolean;
}

/**
 * Repositories that may own the missing folder at `worktreePath`, most likely
 * first, deduplicated by real path:
 * 1. the repository in the folder's owner record, when it is still there;
 * 2. the repository of the checkouts next to it, when they all share one;
 * 3. the project folder;
 * 4. the project's former folders named like the missing folder's parent
 *    (the `<worktrees>/<repo>/<slug>` layout), newest first, when they exist;
 * 5. the other repositories next to it, most common first (a shared
 *    worktrees folder holds checkouts of many repositories, so none of them
 *    outranks the project there);
 * 6. a folder next to the project folder named like the missing folder's
 *    parent, when it exists. Only a guess: another clone can have that name.
 */
export const worktreeRepositoryCandidates = Effect.fn(
  "ThreadWorkspaceRestore.worktreeRepositoryCandidates",
)(function* (input: {
  readonly worktreePath: string;
  readonly workspaceRoot: string;
  readonly formerRoots: ReadonlyArray<string>;
  readonly ownerRepository: string | null;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(input.worktreePath);
  const parentName = comparableFolder(path.basename(parent));
  const ownName = path.basename(input.worktreePath);
  const exists = (folder: string) =>
    attemptOr(
      () => fileSystem.exists(folder),
      () => false,
    );

  const siblingNames = yield* attemptOr(
    () => fileSystem.readDirectory(parent),
    (): ReadonlyArray<string> => [],
  );
  const counts = new Map<string, number>();
  for (const name of siblingNames.toSorted().slice(0, MAX_SIBLING_FOLDERS)) {
    if (name === ownName || name.startsWith(".")) continue;
    const repository = yield* owningRepository(path.join(parent, name));
    if (repository !== undefined) counts.set(repository, (counts.get(repository) ?? 0) + 1);
  }
  const siblingRepositories = [...counts.entries()]
    .toSorted((left, right) => right[1] - left[1])
    .map(([repository]) => repository);

  const formerRoots: Array<string> = [];
  for (const root of input.formerRoots)
    if (comparableFolder(path.basename(root)) === parentName && (yield* exists(root)))
      formerRoots.push(root);

  const namedSibling = path.join(path.dirname(input.workspaceRoot), path.basename(parent));
  const namedSiblingExists =
    comparableFolder(namedSibling) !== comparableFolder(input.workspaceRoot) &&
    (yield* exists(namedSibling));
  const ownerExists = input.ownerRepository !== null && (yield* exists(input.ownerRepository));

  const candidate = (
    repository: string,
    source: WorktreeRepositorySource,
    authoritative: boolean,
  ): WorktreeRepositoryCandidate => ({ repository, source, authoritative });
  const ordered = [
    ...(ownerExists ? [candidate(input.ownerRepository!, "owner-record", true)] : []),
    ...(siblingRepositories.length === 1
      ? [candidate(siblingRepositories[0]!, "sibling-checkouts", true)]
      : []),
    candidate(input.workspaceRoot, "project", true),
    ...formerRoots.map((root) => candidate(root, "former-project", true)),
    ...(siblingRepositories.length > 1
      ? siblingRepositories.map((repository) => candidate(repository, "shared-siblings", false))
      : []),
    ...(namedSiblingExists ? [candidate(namedSibling, "named-sibling", false)] : []),
  ];
  const seen = new Set<string>();
  const candidates: Array<WorktreeRepositoryCandidate> = [];
  for (const entry of ordered) {
    const realPath = yield* attemptOr(
      () => fileSystem.realPath(entry.repository),
      () => entry.repository,
    );
    if (seen.has(comparableFolder(realPath))) continue;
    seen.add(comparableFolder(realPath));
    candidates.push(entry);
  }
  return candidates as ReadonlyArray<WorktreeRepositoryCandidate>;
});

export type MissingWorktreeRestore =
  | { readonly _tag: "Restored"; readonly repository: string }
  | {
      /** No candidate repository has the branch. */
      readonly _tag: "BranchMissing";
      /** Repositories that answered that the branch does not exist, in the order tried. */
      readonly checkedRepositories: ReadonlyArray<string>;
      /**
       * A repository that owns the folder answered: the owner record's, or an
       * authoritative one named like the parent of a folder laid out as
       * `<worktrees>/<repo>/<branch slug>`. Its branch really is not there.
       */
      readonly ownedFolder: boolean;
      /** That repository, the one a fresh folder belongs in; null when none owns it. */
      readonly ownerRepository: string | null;
      /** The repository the folder's owner record names, reachable or not. */
      readonly ownerRecord: string | null;
      /** The project's former folders that were tried. */
      readonly formerRoots: ReadonlyArray<string>;
    }
  | {
      /**
       * The owner record names a repository that is not there now (an
       * unmounted drive, a moved clone). Nothing else was tried: another
       * clone's branch of that name is not this thread's work. Retryable.
       */
      readonly _tag: "OwnerUnreachable";
      readonly repository: string;
    }
  | { readonly _tag: "Failed"; readonly repository: string; readonly error: unknown };

/**
 * Records the repository git just added the folder's worktree in. That
 * answer replaces a record naming another repository: left as it was, the
 * old record would decide the next restore against where the branch now
 * lives. A failed write only logs.
 */
const recordOrigin = (input: {
  readonly worktreePath: string;
  readonly repository: string;
  readonly branch: string;
  readonly baseRef?: string;
}) =>
  attemptOr(
    () =>
      writeWorktreeOrigin(
        input.worktreePath,
        {
          repository: input.repository,
          branch: input.branch,
          ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
        },
        { replace: true },
      ),
    () => "failed" as const,
  ).pipe(
    Effect.tap((outcome) =>
      outcome === "failed"
        ? Effect.logWarning("could not record the worktree's repository", {
            worktreePath: input.worktreePath,
            repository: input.repository,
          })
        : outcome === "replaced"
          ? Effect.logInfo("the worktree's owner record now names the repository it came from", {
              worktreePath: input.worktreePath,
              repository: input.repository,
            })
          : Effect.void,
    ),
  );

/**
 * Prunes stale worktree entries and adds the worktree for `branch` at
 * `worktreePath`, trying each candidate repository in turn. A repository
 * without the branch (or one that is not a repository) moves on to the next,
 * except the owner record's: its answer that the branch is missing is final.
 * Any other failure ends the attempt, so a transient one (a git lock) keeps
 * the caller's retries. A recorded repository that is not there, or holds no
 * repository now, stops the search too (OwnerUnreachable). A folder restored
 * from a repository found by search gets an owner record naming it.
 */
export const restoreMissingWorktree = Effect.fn("ThreadWorkspaceRestore.restoreMissingWorktree")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly branch: string;
    readonly workspaceRoot: string;
    /** The project's former folders, newest first (ProjectFormerRoots.ts). */
    readonly formerRoots: ReadonlyArray<string>;
  }): Effect.fn.Return<
    MissingWorktreeRestore,
    never,
    FileSystem.FileSystem | Path.Path | GitWorkflowService.GitWorkflowService
  > {
    const git = yield* GitWorkflowService.GitWorkflowService;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const set = yield* readWorktreeSet(input.worktreePath);
    if (set !== null && set.members.length > 0) {
      const outcome = yield* restoreWorktreeSet({
        folder: input.worktreePath,
        members: set.members,
        branch: input.branch,
      });
      if (outcome._tag === "Restored") {
        yield* Effect.logInfo("recreated missing worktree set members", {
          threadId: input.threadId,
          worktreePath: input.worktreePath,
          recreated: outcome.recreated.map((member) => member.repository),
        });
        return { _tag: "Restored", repository: set.members[0]!.repository };
      }
      if (outcome._tag === "BranchMissing")
        return {
          _tag: "BranchMissing",
          checkedRepositories: [outcome.member.repository],
          ownedFolder: false,
          ownerRepository: null,
          ownerRecord: null,
          formerRoots: [],
        };
      return { _tag: "Failed", repository: outcome.member.repository, error: outcome.error };
    }
    const record = yield* readWorktreeOrigin(input.worktreePath);
    const ownerRecord = record?.repository ?? null;
    const unreachable = (repository: string): MissingWorktreeRestore => ({
      _tag: "OwnerUnreachable",
      repository,
    });
    if (
      ownerRecord !== null &&
      !(yield* attemptOr(
        () => fileSystem.exists(ownerRecord),
        () => false,
      ))
    ) {
      yield* Effect.logWarning("the repository a missing worktree was made from is not there", {
        threadId: input.threadId,
        worktreePath: input.worktreePath,
        repository: ownerRecord,
      });
      return unreachable(ownerRecord);
    }
    // An owner record decides alone: skip sibling scanning and avoid a second
    // existence check that could drop it and fall through to other clones.
    const candidates: ReadonlyArray<WorktreeRepositoryCandidate> =
      ownerRecord !== null
        ? [{ repository: ownerRecord, source: "owner-record", authoritative: true }]
        : yield* worktreeRepositoryCandidates({
            ...input,
            ownerRepository: null,
          });
    const formerRoots = candidates
      .filter((candidate) => candidate.source === "former-project")
      .map((candidate) => candidate.repository);
    const checked: Array<WorktreeRepositoryCandidate> = [];
    for (const candidate of candidates) {
      const { repository } = candidate;
      const exit = yield* git.pruneWorktrees({ cwd: repository }).pipe(
        Effect.andThen(
          git.createWorktree({
            cwd: repository,
            refName: input.branch,
            path: input.worktreePath,
          }),
        ),
        Effect.exit,
      );
      if (Exit.isSuccess(exit)) {
        yield* Effect.logInfo("recreated missing worktree", {
          threadId: input.threadId,
          worktreePath: input.worktreePath,
          branch: input.branch,
          repository,
          source: candidate.source,
        });
        if (candidate.source !== "owner-record")
          yield* recordOrigin({
            worktreePath: input.worktreePath,
            repository,
            branch: input.branch,
          });
        return { _tag: "Restored", repository };
      }
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
      yield* Effect.logWarning("failed to recreate missing worktree", {
        threadId: input.threadId,
        worktreePath: input.worktreePath,
        repository,
        cause: Cause.pretty(exit.cause),
      });
      const error = Cause.squash(exit.cause);
      const reason = isGitCommandError(error) ? error.reason : undefined;
      if (reason === "invalid_reference") {
        // The repository the folder was made from decides alone: a same-named
        // branch in another clone is not this thread's work.
        if (candidate.source === "owner-record")
          return {
            _tag: "BranchMissing",
            checkedRepositories: [repository],
            ownedFolder: true,
            ownerRepository: repository,
            ownerRecord,
            formerRoots: [],
          };
        checked.push(candidate);
        continue;
      }
      if (reason === "not_a_repository" || isNotARepository(error)) {
        if (candidate.source === "owner-record") return unreachable(repository);
        continue;
      }
      return { _tag: "Failed", repository, error };
    }
    const parentName = comparableFolder(path.basename(path.dirname(input.worktreePath)));
    // The project folder outranks a repository only known from the folders
    // next to the missing one: another project can share that folder name.
    const owners =
      path.basename(input.worktreePath) === input.branch.replace(/\//g, "-")
        ? checked.filter(
            (candidate) =>
              candidate.authoritative &&
              comparableFolder(path.basename(candidate.repository)) === parentName,
          )
        : [];
    const owner = owners.find((candidate) => candidate.source === "project") ?? owners[0];
    return {
      _tag: "BranchMissing",
      checkedRepositories: checked.map((candidate) => candidate.repository),
      ownedFolder: owner !== undefined,
      ownerRepository: owner?.repository ?? null,
      ownerRecord,
      formerRoots,
    };
  },
);

/**
 * The repository is the project folder or sits inside it (a nested repository
 * of an umbrella project). A fresh start is only made there: never in another
 * project's repository or in a folder the project has left.
 */
export const repositoryInProject = (repository: string, workspaceRoot: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const real = (folder: string) =>
      attemptOr(
        () => fileSystem.realPath(folder),
        () => path.resolve(folder),
      );
    const root = comparableFolder(yield* real(workspaceRoot));
    const inner = comparableFolder(yield* real(repository));
    if (root === inner) return true;
    const relative = path.relative(root, inner);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  });

/** origin's default branch as last fetched (`refs/remotes/origin/HEAD`), read without git. */
const originDefaultBranch = (workspaceRoot: string) =>
  attemptOr(
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repository = yield* owningRepository(workspaceRoot);
        if (repository === undefined) return null;
        const head = yield* fileSystem.readFileString(
          path.join(repository, ".git", "refs", "remotes", "origin", "HEAD"),
        );
        return /^ref: refs\/remotes\/origin\/(.+)$/mu.exec(head)?.[1]?.trim() || null;
      }),
    () => null,
  );

export type FreshBranchRecreate =
  | { readonly _tag: "Restored"; readonly repository: string; readonly baseRef: string }
  | { readonly _tag: "Failed"; readonly repository: string; readonly error: unknown };

/**
 * Makes the thread's folder again at `worktreePath` on a new branch named
 * `branch` in `repository`, the one that owns the folder (BranchMissing's
 * `ownerRepository`), and records it as the owner. The base is the one the
 * owner record names when that repository still has it; else its default
 * branch (origin's, as last fetched, when this checkout has it; else the
 * checked-out branch, as a launch falls back). Only for a caller that checked
 * nothing can be lost; it runs under the caller's folder lease. A branch of
 * that name already there is never touched: the attempt fails.
 */
export const recreateOnFreshBranch = Effect.fn("ThreadWorkspaceRestore.recreateOnFreshBranch")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly branch: string;
    readonly repository: string;
  }): Effect.fn.Return<
    FreshBranchRecreate,
    never,
    FileSystem.FileSystem | Path.Path | GitWorkflowService.GitWorkflowService
  > {
    const git = yield* GitWorkflowService.GitWorkflowService;
    const repository = input.repository;
    const failed = (detail: string): FreshBranchRecreate => ({
      _tag: "Failed",
      repository,
      error: new GitCommandError({
        operation: "ThreadWorkspaceRestore.recreateOnFreshBranch",
        command: "git worktree add",
        cwd: repository,
        detail,
      }),
    });
    const hasBranch = (name: string) =>
      git
        .hasCommit({ cwd: repository, refName: `refs/heads/${name}` })
        .pipe(Effect.orElseSucceed(() => false));
    // `createWorktree` refuses an existing branch too; this keeps git from being asked at all.
    if (yield* hasBranch(input.branch))
      return failed(`Branch ${input.branch} already exists in ${repository}.`);
    const record = yield* attemptOr(
      () => readWorktreeOrigin(input.worktreePath),
      () => null,
    );
    const recordedBase =
      record?.baseRef !== undefined &&
      (yield* attemptOr(
        () => sameFolder(record.repository, repository),
        () => false,
      )) &&
      (yield* git
        .hasCommit({ cwd: repository, refName: record.baseRef })
        .pipe(Effect.orElseSucceed(() => false)))
        ? record.baseRef
        : null;
    const defaultBranch = recordedBase === null ? yield* originDefaultBranch(repository) : null;
    let base: string | null =
      recordedBase ??
      (defaultBranch !== null && (yield* hasBranch(defaultBranch)) ? defaultBranch : null);
    if (base === null) {
      const current = yield* git.localStatus({ cwd: repository }).pipe(
        Effect.map((status) => status.refName),
        Effect.orElseSucceed(() => null),
      );
      if (current !== null && (yield* hasBranch(current))) base = current;
    }
    if (base === null) return failed(`No branch to start from was found in ${repository}.`);
    const exit = yield* git
      .createWorktree({
        cwd: repository,
        refName: base,
        newRefName: input.branch,
        baseRefName: base,
        path: input.worktreePath,
      })
      .pipe(Effect.exit);
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
      yield* Effect.logWarning("failed to recreate the worktree on a fresh branch", {
        threadId: input.threadId,
        worktreePath: input.worktreePath,
        repository,
        cause: Cause.pretty(exit.cause),
      });
      return { _tag: "Failed", repository, error: Cause.squash(exit.cause) };
    }
    yield* Effect.logInfo("recreated missing worktree on a fresh branch", {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      branch: input.branch,
      repository,
      baseRef: base,
    });
    yield* recordOrigin({
      worktreePath: input.worktreePath,
      repository,
      branch: input.branch,
      baseRef: base,
    });
    return { _tag: "Restored", repository, baseRef: base };
  },
);

/**
 * What to tell the person when no repository has the branch: where it was
 * looked for and the command that brings it back, never that it was deleted.
 */
function branchMissingMessage(input: {
  readonly branch: string;
  readonly checkedRepositories: ReadonlyArray<string>;
  readonly ownerRecord: string | null;
}): string {
  const checked = input.checkedRepositories;
  const places =
    checked.length <= 1
      ? (checked[0] ?? "any repository")
      : `${checked.slice(0, -1).join(", ")} or ${checked.at(-1)}`;
  // The repository the folder was made from, when it answered; else the first one asked.
  const repair =
    input.ownerRecord !== null && checked.includes(input.ownerRecord)
      ? input.ownerRecord
      : checked[0];
  return (
    `Branch ${input.branch} was not found in ${places}, so the folder can't be recreated. ` +
    (repair === undefined
      ? ""
      : `If you have its last commit, run git -C ${repair} branch ${input.branch} <commit> and try again. `) +
    "Otherwise use the project folder or resolve the thread."
  );
}

function failureMessage(error: unknown): string {
  const detail =
    isGitCommandError(error) && error.detail.trim().length > 0
      ? error.detail.trim()
      : error instanceof Error
        ? error.message
        : "Git refused.";
  const clipped =
    detail.length > MAX_FAILURE_MESSAGE_LENGTH
      ? `${detail.slice(0, MAX_FAILURE_MESSAGE_LENGTH)}...`
      : detail;
  return `Could not recreate the folder. ${clipped}`;
}

/** Every member of the set has its folder with its git link. */
const setComplete = (
  folder: string,
  set: { readonly members: ReadonlyArray<{ readonly relativePath: string }> },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const member of set.members) {
      const memberPath =
        member.relativePath === "" ? folder : path.join(folder, member.relativePath);
      if (
        !(yield* attemptOr(
          () => fileSystem.exists(path.join(memberPath, ".git")),
          () => false,
        ))
      )
        return false;
    }
    return true;
  });

export class ThreadWorkspaceRestore extends Context.Service<
  ThreadWorkspaceRestore,
  {
    /**
     * Recreates the thread's missing worktree folder from its branch. Never
     * fails: every outcome is a status with a sentence for the user.
     */
    readonly restore: (
      input: VcsRestoreThreadWorkspaceInput,
    ) => Effect.Effect<VcsRestoreThreadWorkspaceResult>;
  }
>()("specweave-studio/orchestration-v2/ThreadWorkspaceRestore") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const readFormerRoots = yield* ProjectFormerRoots.makeReader;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | GitWorkflowService.GitWorkflowService
  >();

  const restore: ThreadWorkspaceRestore["Service"]["restore"] = Effect.fn(
    "ThreadWorkspaceRestore.restore",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan("threadId", input.threadId);
    const thread = yield* attemptOr(
      () => projections.getThread(input.threadId),
      () => undefined,
    );
    if (thread === undefined || thread.deletedAt !== null) {
      return { status: "not-restorable", message: "This thread was not found." } as const;
    }
    const { worktreePath, branch } = thread;
    if (worktreePath === null) {
      return {
        status: "not-restorable",
        message: "This thread runs in the project folder, so there is no folder to recreate.",
      } as const;
    }
    if (branch === null) {
      return {
        status: "not-restorable",
        message: "This thread has no branch to recreate its folder from.",
      } as const;
    }
    const alreadyPresent = {
      status: "already-present",
      worktreePath,
      message: "The thread folder is already there.",
    } as const;
    // A file at the path also counts as a missing folder; git can't add over it.
    const pathType = yield* attemptOr(
      () => fileSystem.stat(worktreePath).pipe(Effect.map((info) => info.type)),
      () => undefined,
    );
    // A set's folder can be there with a member gone; restore recreates the member.
    const set =
      pathType === "Directory"
        ? yield* readWorktreeSet(worktreePath).pipe(Effect.provide(context))
        : null;
    if (
      pathType === "Directory" &&
      (set === null || (yield* setComplete(worktreePath, set).pipe(Effect.provide(context))))
    )
      return alreadyPresent;
    if (pathType !== undefined && pathType !== "Directory") {
      return {
        status: "not-restorable",
        worktreePath,
        message: "Something else is at the thread folder's path. Move it, then try again.",
      } as const;
    }
    const project = yield* attemptOr(
      () => projects.getById(thread.projectId).pipe(Effect.map(Option.getOrUndefined)),
      () => undefined,
    );
    if (project === undefined) {
      return {
        status: "not-restorable",
        message: "This thread's project was not found.",
      } as const;
    }
    const workspaceRoot = project.workspaceRoot;
    if (workspaceRoot === null) {
      return {
        status: "not-restorable",
        worktreePath,
        message: "This thread's project has no folder, so its worktree cannot be made again.",
      } as const;
    }
    const formerRoots = yield* readFormerRoots({
      projectId: thread.projectId,
      currentRoot: workspaceRoot,
    });
    // Under the folder's lease: a cleanup removal in progress finishes first.
    const outcome = yield* withWorktreeFolderLease(
      worktreePath,
      restoreMissingWorktree({
        threadId: thread.id,
        worktreePath,
        branch,
        workspaceRoot,
        formerRoots,
      }),
    ).pipe(Effect.provide(context));
    switch (outcome._tag) {
      case "Restored":
        return {
          status: "restored",
          repository: outcome.repository,
          worktreePath,
          message: `Folder restored from ${branch}.`,
        } as const;
      case "BranchMissing":
        return outcome.checkedRepositories.length > 0
          ? ({
              status: "branch-missing",
              worktreePath,
              message: branchMissingMessage({
                branch,
                checkedRepositories: outcome.checkedRepositories,
                ownerRecord: outcome.ownerRecord,
              }),
            } as const)
          : ({
              status: "failed",
              worktreePath,
              message: "No repository was found to recreate the folder from.",
            } as const);
      case "OwnerUnreachable":
        return {
          status: "failed",
          repository: outcome.repository,
          worktreePath,
          message:
            `The folder was made from ${outcome.repository}, which could not be reached, ` +
            "so it was not recreated from another clone. Reconnect that repository " +
            "(for example, mount its drive) and try again, or use the project folder.",
        } as const;
      case "Failed": {
        // Another restore (a second click, another client, a turn start) may
        // have added the folder while this one ran; git then refuses here.
        const restoredMeanwhile = yield* attemptOr(
          () => fileSystem.stat(worktreePath).pipe(Effect.map((info) => info.type === "Directory")),
          () => false,
        );
        if (restoredMeanwhile && set === null) return alreadyPresent;
        return {
          status: "failed",
          repository: outcome.repository,
          worktreePath,
          message: failureMessage(outcome.error),
        } as const;
      }
    }
  });

  return ThreadWorkspaceRestore.of({ restore });
});

export const layer = Layer.effect(ThreadWorkspaceRestore, make);
