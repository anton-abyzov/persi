/**
 * Worktrees no chat records (orphanWorktrees.ts has the rules): once an hour
 * the storage cleanup worker (storageCleanup.ts) looks at each one under the
 * managed worktree folders, Scratch and received handoffs, removes those whose
 * work is finished and pushed, and prunes the dependency installs of those
 * that must stay.
 *
 * @module orphanWorktreeSweep
 */
import type { ProjectId, ServerSettings } from "@specweave-studio/contracts";
import { resolveWorktreeCleanup } from "@specweave-studio/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Result from "effect/Result";

import type * as ServerConfig from "./config.ts";
import { elapsedMs, olderThan } from "./failClosedAge.ts";
import { machineHandoffWorktreeParent } from "./fleet/MachineHandoffStore.ts";
import type * as GitManager from "./git/GitManager.ts";
import { worktreeHasNoAdditionalChanges } from "./git/worktreeIntegration.ts";
import { pathWithin } from "./git/worktreeOwnership.ts";
import {
  dependencyInstallPaths,
  linkedWorktreeGitDir,
  newestReflogEntryMs,
  onlyRebuildableUntracked,
  ORPHAN_MERGED_IDLE_MS,
  orphanDependenciesPrunable,
  orphanWorktreeRemovable,
} from "./orphanWorktrees.ts";
import type * as Settings from "./serverSettings.ts";
import {
  decodeStorageCleanupState,
  encodeStorageCleanupState,
  orphanSweepDue,
  STORAGE_CLEANUP_STATE_FILE,
} from "./storageCleanupState.ts";
import type * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import {
  evidenceStamp,
  pruneStagedDependencyInstalls,
  retireOrphanWorktree,
} from "./worktreeCleanupRemoval.ts";
import { anyWorktreePolicy } from "./worktreeCleanupRules.ts";
import { onlyRebuildableIgnoresWithSnapshot, type TreeStatEntry } from "./worktreeCleanupWalks.ts";
import { hiddenTrackedChangeReason, nestedRepositoryReason } from "./worktreeHiddenWork.ts";
import {
  isFilesystemRoot,
  legacyStudioPathAlias,
  resolveWorktreesDirectory,
} from "./worktreesDirectory.ts";

export interface OrphanWorktreeSweepDeps<Owners, EProjects, ERead, EOwned, ENow> {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly settingsService: Settings.ServerSettingsService["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  readonly gitManager: GitManager.GitManager["Service"];
  readonly platform: NodeJS.Platform;
  readonly inside: (root: string, target: string) => boolean;
  readonly canonical: (value: string) => Effect.Effect<string>;
  /** The projects, as the worker reads them with its chats. */
  readonly readProjects: Effect.Effect<
    ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string | null }>,
    EProjects
  >;
  /** One reading of every stored owner, for the first look at each candidate. */
  readonly readOwners: Effect.Effect<Owners, ERead>;
  readonly ownedBy: (owners: Owners, folder: string) => Effect.Effect<boolean, EOwned>;
  /** Whether the folder has an owner right now: the check every removal goes through. */
  readonly orphanOwned: (folder: string) => Effect.Effect<boolean, ENow>;
  /** The database of another instance on this base dir, or null. */
  readonly anotherInstanceDatabase: Effect.Effect<string | null>;
}

export function makeOrphanWorktreeSweep<Owners, EProjects, ERead, EOwned, ENow>(
  deps: OrphanWorktreeSweepDeps<Owners, EProjects, ERead, EOwned, ENow>,
) {
  const {
    config,
    settingsService,
    fs,
    path,
    git,
    gitManager,
    platform,
    inside,
    canonical,
    readOwners,
    ownedBy,
    orphanOwned,
    anotherInstanceDatabase,
  } = deps;
  const hiddenWorkReason = Effect.fn("StorageCleanup.hiddenWorkReason")(function* (
    worktreePath: string,
    options: { readonly nestedRepositories: boolean },
  ) {
    const hidden = yield* hiddenTrackedChangeReason(git, worktreePath);
    if (hidden !== null || !options.nestedRepositories) return hidden;
    return yield* nestedRepositoryReason(git, worktreePath);
  });
  const keptForHiddenWork = Effect.fn("StorageCleanup.keptForHiddenWork")(function* (
    worktreePath: string,
    options: { readonly nestedRepositories: boolean },
  ) {
    const reason = yield* hiddenWorkReason(worktreePath, options);
    if (reason === null) return false;
    yield* Effect.logInfo("storage cleanup kept worktree", { worktreePath, reason });
    return true;
  });

  /** Commits on HEAD that no remote-tracking ref has; null when git's answer is not a count. */
  const unpushedCommitCount = (cwd: string, operation: string) =>
    git
      .execute({
        operation,
        cwd,
        args: ["rev-list", "--count", "HEAD", "--not", "--remotes"],
        maxOutputBytes: 1024,
      })
      .pipe(
        Effect.map((result) => {
          const count = Number.parseInt(result.stdout.trim(), 10);
          return Number.isFinite(count) ? count : null;
        }),
      );

  const ignoredOnlyDependencies = (cwd: string) =>
    git
      .execute({
        operation: "StorageCleanup.ignoredFiles",
        cwd,
        args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.flatMap(
          (
            result,
          ): Effect.Effect<{
            readonly state: "none" | "rebuildable" | "blocked";
            readonly snapshot: ReadonlyArray<TreeStatEntry> | null;
            readonly rawOutput: string;
          }> =>
            result.stdoutTruncated
              ? Effect.succeed({ state: "blocked", snapshot: null, rawOutput: "" })
              : Effect.promise((signal) =>
                  onlyRebuildableIgnoresWithSnapshot(cwd, result.stdout, undefined, signal)
                    .then((snapshot) =>
                      snapshot === null
                        ? { state: "blocked" as const, snapshot: null, rawOutput: result.stdout }
                        : {
                            state:
                              result.stdout === "" ? ("none" as const) : ("rebuildable" as const),
                            snapshot,
                            rawOutput: result.stdout,
                          },
                    )
                    .catch(() => ({
                      state: "blocked" as const,
                      snapshot: null,
                      rawOutput: result.stdout,
                    })),
                ).pipe(
                  Effect.timeoutOption(Duration.seconds(30)),
                  Effect.map((option) =>
                    Option.getOrElse(option, () => ({
                      state: "blocked" as const,
                      snapshot: null,
                      rawOutput: result.stdout,
                    })),
                  ),
                ),
        ),
      );

  // Null when the listing is too long to trust.
  const dependencyInstalls = (cwd: string) =>
    git
      .execute({
        operation: "StorageCleanup.orphanDependencies",
        cwd,
        args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        Effect.map((result) =>
          result.stdoutTruncated ? null : dependencyInstallPaths(result.stdout),
        ),
      );

  // A live terminal or provider session in the folder, compared by real path:
  // candidates are canonical, recorded cwds may be a symlinked spelling.
  // Untracked files, whatever status.showUntrackedFiles says: `git status` and
  // `git worktree remove` both honor that setting and would delete them unseen.
  const untrackedNone = (cwd: string) =>
    git
      .execute({
        operation: "StorageCleanup.orphanUntracked",
        cwd,
        args: ["ls-files", "--others", "--exclude-standard", "--directory", "-z"],
        maxOutputBytes: 4096,
      })
      .pipe(
        Effect.map((result) => !result.stdoutTruncated && onlyRebuildableUntracked(result.stdout)),
      );

  // Commits the worktree's own HEAD reflog reaches that no remote or local branch
  // holds: removing the worktree deletes that reflog, and with it the only reference.
  const reflogOnlyCommits = Effect.fn("StorageCleanup.reflogOnlyCommits")(function* (cwd: string) {
    const reflog = yield* git.execute({
      operation: "StorageCleanup.orphanReflog",
      cwd,
      args: ["log", "-g", "--format=%H", "HEAD"],
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (reflog.stdoutTruncated) return Number.POSITIVE_INFINITY;
    const commits = [...new Set(reflog.stdout.split("\n").filter((line) => line !== ""))];
    if (commits.length === 0) return 0;
    const count = yield* git.execute({
      operation: "StorageCleanup.orphanReflogUnreached",
      cwd,
      args: ["rev-list", "--count", ...commits, "--not", "--remotes", "--branches"],
      maxOutputBytes: 1024,
    });
    const value = Number.parseInt(count.stdout.trim(), 10);
    return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
  });

  // Newest of its top-level files (dependencies and Finder's .DS_Store aside),
  // its HEAD and its newest reflog entry: a checkout, commit or new file all count
  // as activity. The folder's own mtime and the reflog file's mtime do not: Finder
  // and `git gc` rewrite them in every worktree at once. Null when the folder or its
  // HEAD can't be read, so an unreadable folder is never idle. A missing reflog or
  // top-level entry has no reading: stat follows symlinks, so a dangling
  // `.env -> ../shared/.env` reads as NotFound.
  const lastActivityAt = Effect.fn("StorageCleanup.lastActivityAt")(function* (
    worktreePath: string,
    gitDir: string,
  ) {
    const names = yield* fs.readDirectory(worktreePath).pipe(Effect.option);
    if (Option.isNone(names)) return null;
    const head = path.join(gitDir, "HEAD");
    const targets = [
      head,
      ...names.value
        .filter((name) => name !== "node_modules" && name !== ".git" && name !== ".DS_Store")
        .map((name) => path.join(worktreePath, name)),
    ];
    let newest: number | null = null;
    for (const target of targets) {
      const stat = yield* fs.stat(target).pipe(Effect.result);
      if (Result.isFailure(stat)) {
        if (target !== head && stat.failure.reason._tag === "NotFound") continue;
        return null;
      }
      // A directory's mtime moves whenever anything inside it, Finder included,
      // adds or renames a file; changes in it reach git status instead.
      if (target !== head && stat.success.type === "Directory") continue;
      const modified = Option.getOrNull(stat.success.mtime)?.getTime() ?? null;
      if (modified === null || !Number.isFinite(modified)) return null;
      newest = newest === null ? modified : Math.max(newest, modified);
    }
    const reflog = yield* fs.readFileString(path.join(gitDir, "logs", "HEAD")).pipe(Effect.result);
    if (Result.isSuccess(reflog)) {
      const entry = newestReflogEntryMs(reflog.success);
      // An expired reflog is empty; one that can't be parsed is no reading.
      if (entry === null && reflog.success.trim() !== "") return null;
      if (entry !== null) newest = newest === null ? entry : Math.max(newest, entry);
    } else if (reflog.failure.reason._tag !== "NotFound") return null;
    return newest;
  });

  // Worktrees agents made without a thread, under the managed worktree folders,
  // Scratch and received handoffs: direct children, or one level down.
  const orphanWorktreeCandidates = Effect.fn("StorageCleanup.orphanWorktreeCandidates")(function* (
    roots: ReadonlyArray<string>,
  ) {
    const found: Array<{ readonly worktreePath: string; readonly gitDir: string }> = [];
    const visit = Effect.fn("StorageCleanup.visitOrphanWorktrees")(function* (
      directory: string,
      depth: number,
    ): Effect.fn.Return<void, PlatformError> {
      for (const name of yield* fs.readDirectory(directory)) {
        // Leave retiring set-aside folders alone so another sweep never touches them.
        if (/^\..+\.retiring-\d{8}-\d{6}$/.test(name)) continue;
        const target = path.join(directory, name);
        const stat = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(stat) || stat.value.type !== "Directory") continue;
        // Roots are canonical; a symlinked folder is never followed.
        if ((yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => null))) !== target)
          continue;
        const dotGit = path.join(target, ".git");
        const dotGitStat = yield* fs.stat(dotGit).pipe(Effect.option);
        if (Option.isSome(dotGitStat)) {
          // A linked worktree has a .git file. Never touch a main checkout.
          if (dotGitStat.value.type !== "File") continue;
          const gitDir = linkedWorktreeGitDir(
            yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => "")),
          );
          if (gitDir !== null)
            found.push({ worktreePath: target, gitDir: path.resolve(target, gitDir) });
        } else if (depth === 0) {
          yield* visit(target, 1).pipe(Effect.orElseSucceed(() => undefined));
        }
      }
    });
    for (const root of roots) yield* visit(root, 0).pipe(Effect.orElseSucceed(() => undefined));
    return found;
  });

  // Measures the app folder every few hours and runs scratch retention from
  // that walk; folders any owner uses are kept by the orphan sweep's own check.
  const cleanupStatePath = path.join(config.stateDir, STORAGE_CLEANUP_STATE_FILE);
  /** undefined until read from `storage-cleanup.json`; null when no sweep is recorded. */
  let lastOrphanSweepAt: number | null | undefined;
  const readLastOrphanSweepAt = fs.readFileString(cleanupStatePath).pipe(
    Effect.map((text) =>
      Option.match(decodeStorageCleanupState(text), {
        onNone: () => null,
        onSome: (state) => {
          const at = Date.parse(state.orphanSweepAt);
          return Number.isFinite(at) ? at : null;
        },
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  const recordOrphanSweep = (now: number) =>
    Effect.gen(function* () {
      const temporary = `${cleanupStatePath}.tmp`;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(
        temporary,
        encodeStorageCleanupState({
          schemaVersion: 1,
          orphanSweepAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        }),
      );
      yield* fs.rename(temporary, cleanupStatePath);
    }).pipe(
      // Unrecorded, the next start sweeps again: slower, never unsafe.
      Effect.catch((error) => Effect.logWarning("storage cleanup state write failed", { error })),
    );
  const cleanOrphanWorktrees = Effect.fn("StorageCleanup.cleanOrphanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
  ) {
    if (!anyWorktreePolicy(serverSettings, (rules) => rules.worktreeOnMerge)) return;
    // Hourly at most, across restarts: each candidate can cost a pull request lookup.
    if (lastOrphanSweepAt === undefined) lastOrphanSweepAt = yield* readLastOrphanSweepAt;
    if (!orphanSweepDue(lastOrphanSweepAt, now)) return;
    lastOrphanSweepAt = now;
    yield* recordOrphanSweep(now);
    // Another instance on this base dir (a dev server) shares its worktree and
    // Scratch folders but records its threads in its own database, so their
    // folders would look unowned here: sweep only when this is the only one.
    const otherInstance = yield* anotherInstanceDatabase;
    if (otherInstance !== null) {
      yield* Effect.logInfo("storage cleanup skipped orphan worktrees: another instance", {
        database: otherInstance,
      });
      return;
    }
    // The current folders only: earlier worktree settings may name a general code
    // folder that holds worktrees made by hand or by other tools.
    const current = resolveWorktreesDirectory(
      serverSettings.worktreesDirectory,
      config.worktreesDir,
      path,
      serverSettings.worktreeLocationMode,
    );
    const roots: Array<string> = [];
    for (const directory of [
      config.worktreesDir,
      legacyStudioPathAlias(config.worktreesDir, path),
      current,
      path.resolve(config.baseDir, "scratch"),
      // A received handoff's checkout, once no project is rooted in it (1889).
      machineHandoffWorktreeParent(path, config.stateDir),
    ]) {
      if (directory === null) continue;
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path) && !roots.includes(root)) roots.push(root);
    }
    if (roots.length === 0) return;
    const candidates = yield* orphanWorktreeCandidates(roots);
    if (candidates.length === 0) return;
    const projects = yield* deps.readProjects;
    // One reading for the first look at every candidate: most have an owner. It may only keep
    // a folder; one that gets an owner later in the sweep is kept by the checks before removal.
    const owners = yield* readOwners;
    const refreshedDefaultRefs = new Set<string>();
    for (const { worktreePath, gitDir } of candidates) {
      yield* Effect.gen(function* () {
        if (yield* ownedBy(owners, worktreePath)) return;
        if (!olderThan(yield* lastActivityAt(worktreePath, gitDir), ORPHAN_MERGED_IDLE_MS, now))
          return;
        const status = yield* git.statusDetailsLocal(worktreePath);
        if (!status.isRepo || status.hasWorkingTreeChanges) return;
        if (!(yield* untrackedNone(worktreePath))) return;
        if (yield* keptForHiddenWork(worktreePath, { nestedRepositories: false })) return;
        // `git worktree lock` keeps the whole folder, dependencies included.
        if (yield* fs.exists(path.join(gitDir, "locked"))) return;
        // A folder that stays and has nothing left to prune needs no PR lookup.
        if (
          ((yield* ignoredOnlyDependencies(worktreePath)).state === "blocked" ||
            (yield* reflogOnlyCommits(worktreePath)) > 0) &&
          ((yield* dependencyInstalls(worktreePath))?.length ?? 0) === 0
        )
          return;
        const commonDir = yield* git.execute({
          operation: "StorageCleanup.orphanCommonDir",
          cwd: worktreePath,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          maxOutputBytes: 4096,
        });
        const common = path.resolve(commonDir.stdout.trim());
        if (path.basename(common) !== ".git") return;
        const mainCheckout = path.dirname(common);
        const mainReal = yield* fs
          .realPath(mainCheckout)
          .pipe(Effect.orElseSucceed(() => mainCheckout));
        // Every project on this repo, on a folder inside it, or holding it (an
        // umbrella) must allow it; with none, the global rule decides.
        const projectIds: Array<ProjectId> = [];
        for (const project of projects) {
          // A project with no folder is on no repository.
          if (project.workspaceRoot === null) continue;
          const projectReal = yield* canonical(project.workspaceRoot);
          if (
            projectReal === mainReal ||
            inside(projectReal, mainReal) ||
            inside(mainReal, projectReal)
          )
            projectIds.push(project.id);
        }
        const allowed = (settings: ServerSettings) =>
          projectIds.length === 0
            ? resolveWorktreeCleanup(settings, null).worktreeOnMerge
            : projectIds.every((id) => resolveWorktreeCleanup(settings, id).worktreeOnMerge);
        if (!allowed(serverSettings)) return;
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        const unpushedCommits = yield* unpushedCommitCount(
          worktreePath,
          "StorageCleanup.orphanUnpushed",
        );
        if (unpushedCommits === null) return;
        const pullRequest =
          status.branch === null
            ? null
            : yield* gitManager.branchPullRequest({ cwd: worktreePath, branch: status.branch });
        let integratedInDefault = false;
        if (pullRequest?.state === "merged" && unpushedCommits > 0) {
          const remote = yield* git.resolvePrimaryRemoteName(mainCheckout);
          const branch = yield* git.resolveDefaultBranchName(mainCheckout, remote);
          if (branch === null) return;
          const defaultRef = `refs/remotes/${remote}/${branch}`;
          if (!refreshedDefaultRefs.has(`${mainReal}\0${defaultRef}`)) {
            yield* git.fetchRemoteTrackingBranch({
              cwd: mainCheckout,
              remoteName: remote,
              remoteBranch: branch,
            });
            refreshedDefaultRefs.add(`${mainReal}\0${defaultRef}`);
          }
          const base = yield* git.resolveCommit({ cwd: worktreePath, revision: defaultRef });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          if (ancestor.exitCode !== 0 && ancestor.exitCode !== 1) return;
          integratedInDefault =
            ancestor.exitCode === 0 ||
            (yield* worktreeHasNoAdditionalChanges(
              git,
              worktreePath,
              head.commitSha,
              base.commitSha,
            ));
        }
        const idleMs = elapsedMs(yield* lastActivityAt(worktreePath, gitDir), now);
        if (idleMs === null) return;
        const facts = {
          branch: status.branch,
          hasWorkingTreeChanges: status.hasWorkingTreeChanges,
          onlyDependencyIgnores: true,
          unpushedCommits,
          pullRequestState: pullRequest?.state ?? null,
          integratedInDefault,
          idleMs,
        };
        if (!orphanWorktreeRemovable(facts)) return;
        // Neither removal nor dependency pruning may delete a repository inside it.
        if (yield* keptForHiddenWork(worktreePath, { nestedRepositories: true })) return;
        // Re-check after Git/host calls: any new change or commit cancels the removal.
        const finalStatus = yield* git.statusDetailsLocal(worktreePath);
        if (
          !finalStatus.isRepo ||
          finalStatus.hasWorkingTreeChanges ||
          finalStatus.branch !== status.branch
        )
          return;
        if (
          (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
          head.commitSha
        )
          return;
        if (!(yield* untrackedNone(worktreePath))) return;
        if (yield* keptForHiddenWork(worktreePath, { nestedRepositories: false })) return;
        const ignoreResult = yield* ignoredOnlyDependencies(worktreePath);
        const keepFolder =
          ignoreResult.state === "blocked" || (yield* reflogOnlyCommits(worktreePath)) > 0;
        if (!allowed(yield* settingsService.getSettings)) return;
        // Owners last, right before removal: a thread, project, terminal or session
        // that moved in meanwhile keeps the folder.
        if (yield* orphanOwned(worktreePath)) return;
        if (yield* fs.exists(path.join(gitDir, "locked"))) return;
        if (keepFolder) {
          if (!orphanDependenciesPrunable(facts)) return;
          const realWorktree = yield* fs
            .realPath(worktreePath)
            .pipe(Effect.orElseSucceed(() => null));
          if (realWorktree === null) return;
          const installs = (yield* dependencyInstalls(worktreePath)) ?? [];
          const pruned = yield* pruneStagedDependencyInstalls({
            realMember: realWorktree,
            installs,
            fs,
            path,
            platform,
            inside: (root, target) => pathWithin(path, root, target),
            stillSafe: Effect.gen(function* () {
              if (!allowed(yield* settingsService.getSettings)) return false;
              if (yield* orphanOwned(worktreePath)) return false;
              if (yield* fs.exists(path.join(gitDir, "locked"))) return false;
              return !(yield* keptForHiddenWork(worktreePath, { nestedRepositories: false }));
            }),
          });
          if (pruned > 0)
            yield* Effect.logInfo("storage cleanup removed a finished worktree's dependencies", {
              worktreePath,
              branch: status.branch,
            });
          return;
        }
        // Set aside with `git worktree move` before final holder and content checks
        // so no process can race into the original path between verification and removal.
        const stamp = evidenceStamp(DateTime.toEpochMillis(yield* DateTime.now));
        const target = path.join(
          path.dirname(worktreePath),
          `.${path.basename(worktreePath)}.retiring-${stamp}`,
        );
        const removed = yield* retireOrphanWorktree({
          git,
          fs,
          mainCheckout,
          worktreePath,
          target,
          platform,
          stillSafe: Effect.gen(function* () {
            if (!allowed(yield* settingsService.getSettings)) return false;
            if (yield* orphanOwned(worktreePath)) return false;
            return !(yield* fs.exists(path.join(gitDir, "locked")));
          }),
          verifyMoved: (movedTarget) =>
            Effect.gen(function* () {
              const postMoveStatus = yield* git.statusDetailsLocal(movedTarget);
              if (
                !postMoveStatus.isRepo ||
                postMoveStatus.hasWorkingTreeChanges ||
                postMoveStatus.branch !== status.branch
              )
                return null;
              if (
                (yield* git.resolveCommit({ cwd: movedTarget, revision: "HEAD" })).commitSha !==
                head.commitSha
              )
                return null;
              if (!(yield* untrackedNone(movedTarget))) return null;
              if (yield* keptForHiddenWork(movedTarget, { nestedRepositories: true })) return null;
              if ((yield* reflogOnlyCommits(movedTarget)) > 0) return null;
              const postMoveIgnores = yield* ignoredOnlyDependencies(movedTarget);
              if (postMoveIgnores.state === "blocked" || postMoveIgnores.snapshot === null)
                return null;
              return {
                snapshot: postMoveIgnores.snapshot,
                requireVerifiedHolders:
                  ignoreResult.state === "rebuildable" || postMoveIgnores.state === "rebuildable",
                recheckGit: Effect.gen(function* () {
                  const recheckStatus = yield* git.statusDetailsLocal(movedTarget);
                  if (
                    !recheckStatus.isRepo ||
                    recheckStatus.hasWorkingTreeChanges ||
                    recheckStatus.branch !== status.branch
                  )
                    return false;
                  if (
                    (yield* git.resolveCommit({ cwd: movedTarget, revision: "HEAD" })).commitSha !==
                    head.commitSha
                  )
                    return false;
                  if (!(yield* untrackedNone(movedTarget))) return false;
                  const recheckIgnored = yield* git.execute({
                    operation: "StorageCleanup.recheckIgnoredFiles",
                    cwd: movedTarget,
                    args: [
                      "ls-files",
                      "--others",
                      "--ignored",
                      "--exclude-standard",
                      "--directory",
                      "-z",
                    ],
                    maxOutputBytes: 64 * 1024,
                  });
                  return (
                    !recheckIgnored.stdoutTruncated &&
                    recheckIgnored.stdout === postMoveIgnores.rawOutput
                  );
                }),
              };
            }),
        });
        if (!removed) return;
        yield* gitManager.invalidateStatus(mainCheckout);
        // The branch ref stays, so the work can be checked out again.
        yield* Effect.logInfo("storage cleanup removed orphan worktree", {
          worktreePath,
          branch: status.branch,
          pullRequest: pullRequest?.state ?? null,
        });
      }).pipe(
        (effect) => withWorkspaceLease(worktreePath, effect),
        Effect.catch((error) =>
          Effect.logInfo("storage cleanup skipped orphan worktree", { worktreePath, error }),
        ),
      );
    }
  });

  return { cleanOrphanWorktrees };
}
