/**
 * The storage sweep of this server. Hourly and after events that can finish a
 * chat's work, it removes finished chat worktrees (worktreeCleanupSweep.ts),
 * worktrees agents left without a chat, merged review clones, leftover Git
 * download files in the checks copies, old browser artifacts and rotated logs.
 * `plan` reports what it would do with each chat worktree and leftover
 * download, from the same decision, and removes nothing. "Clean up now" runs
 * only those two passes, so it reports everything it removed.
 *
 * @module storageCleanup
 */
import * as SqlClient from "effect/sql/SqlClient";
import type {
  ServerSettings,
  ServerSettingsError,
  StorageCleanupPlan,
  StorageCleanupPlanItem,
  StorageCleanupRunResult,
  StorageReclaim,
  StorageReclaimRunInput,
  StorageReclaimRunResult,
  TerminalSummary,
} from "@specweave-studio/contracts";
import { makeDrainableWorker } from "@specweave-studio/shared/DrainableWorker";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { livePathsOrFail, readOtherHomesLivePaths } from "./accountLivePaths.ts";
import { makeLivePathsPublisher, publishesLivePathsAfter } from "./accountLivePublisher.ts";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import { BackupRetention } from "./homeUsage/backupRetention.ts";
import { makeHomeUsageGuard } from "./homeUsage/guard.ts";
import { listProcessCwds } from "./homeUsage/processCwds.ts";
import {
  CLONE_SWEEP_PROJECTS_SQL,
  type CloneDecision,
  type CloneSweepContext,
  cloneSweepLivePaths,
  cloneSweepRoots,
  decideClone,
  decideDependencyPrune,
  excludedCloneSweepRoots,
  ghMergedPullRequest,
  isSafeManagedWorktreeRoot,
  planCloneSweep,
  pruneDependencies,
  registeredRepositories,
  findClones,
  removeClone,
} from "./mergedCloneSweep.ts";
import * as DiskSpaceMonitor from "./observability/DiskSpaceMonitor.ts";
import { casesFoldOn } from "./scratchPrune.ts";
import { listWorktreeBindings } from "./git/worktreeOwnership.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import { SWEEP_STALE_PACK_MS } from "./staleGitPacks.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { managedWorktreesDirectories } from "./worktreesDirectory.ts";
import { machineHeavyCheckPaths } from "./cli/checks.ts";
import {
  collectInterruptedDownloads,
  findAnotherInstanceDatabaseSync,
  planVerificationCopyDependencyPrunes,
  pruneVerificationCopyDependencies,
  sweepInterruptedDownloads,
} from "./verifyDependencyPrune.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { makeWorktreeCleanupSweep } from "./worktreeCleanupSweep.ts";
import { removableLogFile } from "./storageLogRetention.ts";
import { listProcessCommandLines } from "./cloud/runtimeVersionRetention.ts";
import { inspectScratchFolder } from "./homeUsage/scratchOffers.ts";
import { discoverScratchRoots, machineScratchRoots } from "./homeUsage/scratchRoots.ts";
import {
  type IdleAppDataContext,
  planIdleAppData,
  removeIdleAppData,
} from "./idleAppDataRetention.ts";
import { makeIdleRebuildablePass } from "./idleRebuildablePass.ts";
import { makeReclaimLeftoverOffers } from "./reclaimLeftoverOffers.ts";
import { makeStorageCleanupLedger, removalsWithoutApparentSize } from "./storageCleanupLedger.ts";
import { makeOrphanWorktreeSweep } from "./orphanWorktreeSweep.ts";
import { notePrunedDependencies } from "./prunedDependencyNotice.ts";
import { makeStorageCleanupOwners } from "./storageCleanupOwners.ts";
import { makeStorageReclaim } from "./storageReclaim.ts";
import {
  LowDiskBackoff,
  MERGED_PULL_REQUESTS_REMEMBERED,
  MergedPullRequests,
  sameProjectWorktreePolicies,
  SweepScope,
  sweepThreadAfterEvent,
  worktreeRulesOn,
} from "./storageCleanupTriggers.ts";

import {
  type CleanupRemoval,
  MERGED_CLONE_SWEEP_INTERVAL_MS,
  orphanSweepDue,
  STORAGE_CLEANUP_STATE_FILE,
} from "./storageCleanupState.ts";

export { MERGED_PULL_REQUESTS_REMEMBERED, MergedPullRequests };
export { MERGED_CLONE_SWEEP_INTERVAL_MS, orphanSweepDue, STORAGE_CLEANUP_STATE_FILE };

const DAY_MS = 86_400_000;

/**
 * Sweeps wait this long after the service starts. On one measured machine the
 * first sweep took 24.2 s, with 359 git commands in the first 30 s, while
 * clients were still catching up; the first scheduled sweep now starts once that is over, and a
 * sweep an event asks for before then is left to it.
 */
export const STARTUP_SWEEP_DELAY_MS = 5 * 60_000;

/**
 * A sweep that events ask for starts at least this long after the previous one
 * ended: a chat resolved, a pull request merged or the disk turning low each
 * ask for one, and a burst of them (a bulk resolve) must not run the Git checks
 * once per chat.
 */
export const EVENT_SWEEP_INTERVAL_MS = 2 * 60_000;

/**
 * Machine scratch folders (`<home>/m<N>/scratch`): only idle installs in the
 * clones there go; a merged clone itself stays. It runs only while
 * `storageCleanup.removeIdleRebuildable` is on, read again before each
 * removal, so turning the setting off stops it between two clones. Returns
 * false when `canApply` turned false, so the caller stops its other clone
 * rules too.
 */
export const pruneMachineScratchInstalls = Effect.fn("StorageCleanup.pruneMachineScratchInstalls")(
  function* <EnabledError, ApplyError, ContextError, RecordError>(input: {
    readonly roots: ReadonlyArray<string>;
    readonly find: {
      readonly sourceTreeNames: ReadonlyArray<string>;
      readonly excludeRoots: ReadonlyArray<string>;
      readonly foldCase: boolean;
    };
    readonly context: CloneSweepContext;
    /** `storageCleanup.removeIdleRebuildable` as the settings hold it now. */
    readonly enabled: Effect.Effect<boolean, EnabledError>;
    readonly canApply: Effect.Effect<boolean, ApplyError>;
    readonly readContext: Effect.Effect<CloneSweepContext, ContextError>;
    readonly record: (
      removed: ReadonlyArray<string>,
      now: number,
    ) => Effect.Effect<void, RecordError>;
  }) {
    if (!(yield* input.enabled)) return true;
    const candidates = yield* Effect.promise(() =>
      findClones(input.roots, { ...input.find, worktreeRoots: [] }),
    );
    for (const candidate of candidates) {
      const decided = yield* Effect.promise(() =>
        decideClone(candidate, { ...input.context, mergedPullRequest: undefined }),
      );
      const decision: CloneDecision =
        decided.action === "remove"
          ? { ...decided, action: "keep", reason: "in a machine scratch folder: installs only" }
          : decided;
      const prune = yield* Effect.promise(() => decideDependencyPrune(decision, input.context));
      if (prune?.action !== "prune") continue;
      if (!(yield* input.enabled)) return true;
      if (!(yield* input.canApply)) return false;
      const current = yield* input.readContext;
      const pruned = yield* Effect.promise(() => pruneDependencies(decision, current));
      yield* input.record(pruned.removed, current.now);
      yield* Effect.logInfo(`machine scratch dependencies ${pruned.result}`, {
        path: decision.path,
        reason: prune.reason,
        installs: pruned.removed.length,
      });
    }
    return true;
  },
);

/** A folder or leftover file a sweep removed, with its size outside dependency installs. */
interface RemovedItem {
  readonly path: string;
  readonly bytes: number | null;
}

/**
 * A sweep in the worker's queue. "now" is "Clean up now": it ignores the
 * startup delay, runs only the passes the plan lists and reports what it removed.
 */
type SweepRequest =
  | { readonly kind: "scheduled" }
  | { readonly kind: "now"; readonly done: Deferred.Deferred<ReadonlyArray<RemovedItem>> }
  | { readonly kind: "plan"; readonly done: Deferred.Deferred<StorageCleanupPlan> }
  /** A Reclaim check or run (storageReclaim.ts): it answers its own caller. */
  | { readonly kind: "job"; readonly run: Effect.Effect<void> };

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const terminals = yield* TerminalManager.TerminalManager;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>();
  const liveTerminals = new Map<string, Map<string, TerminalSummary>>();
  const noteTerminal = (terminal: TerminalSummary) => {
    const threadTerminals =
      liveTerminals.get(terminal.threadId) ?? new Map<string, TerminalSummary>();
    threadTerminals.set(terminal.terminalId, terminal);
    liveTerminals.set(terminal.threadId, threadTerminals);
  };

  const inside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const canonical = (value: string) => {
    const resolved = path.resolve(value);
    return fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };
  const readBindings = listWorktreeBindings.pipe(Effect.provideContext(services));
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const active = yield* projections.getShellSnapshot();
    const archived = yield* projections.getShellSnapshot({ location: "archive" });
    const projects = yield* projectStore.listShells();
    // A snapshot lists archived chats under `archivedThreads`, whichever location was asked for.
    return {
      projects,
      threads: [
        ...active.threads,
        ...active.archivedThreads,
        ...archived.threads,
        ...archived.archivedThreads,
      ],
    };
  });

  /** Why a worktree must stay although Git status is clean, or null. */
  const diskSpace = yield* Effect.serviceOption(DiskSpaceMonitor.DiskSpaceMonitor);
  const backupRetention = yield* Effect.serviceOption(BackupRetention);
  const platform = yield* HostProcessPlatform;
  /** The database of another instance on this base dir (a dev server), or null. */
  const anotherInstanceDatabase = Effect.sync(() => {
    const r = findAnotherInstanceDatabaseSync(
      config.baseDir,
      config.stateDir,
      casesFoldOn(platform),
    );
    return r.ok ? r.otherDb : r.reason;
  });
  const otherHomes = Effect.flatMap(Clock.currentTimeMillis, (at) =>
    Effect.sync(() => readOtherHomesLivePaths(config.baseDir, at)),
  );
  const { storedWorktrees, readOwners, ownedBy, orphanOwned } = yield* makeStorageCleanupOwners({
    otherHomes,
    readBindings,
    liveTerminals: () => [...liveTerminals.values()].flatMap((entries) => [...entries.values()]),
    foldCase: casesFoldOn(platform),
  });
  /** What every pass removed, with apparent sizes, for the 30-day total in Settings. */
  const freedLedger = yield* makeStorageCleanupLedger({ fs, path, stateDir: config.stateDir });
  const homeUsage = yield* makeHomeUsageGuard({
    baseDir: config.baseDir,
    stateDir: config.stateDir,
    worktreesDir: config.worktreesDir,
    logsDir: config.logsDir,
    foldCase: casesFoldOn(platform),
    publish: (usage) =>
      Option.match(diskSpace, {
        onNone: () => Effect.void,
        onSome: (monitor) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap(freedLedger.freed),
            Effect.flatMap((cleanupFreed) => monitor.reportHomeUsage({ ...usage, cleanupFreed })),
          ),
      }),
    recordRemovals: freedLedger.record,
    processCwds: listProcessCwds(platform),
    isOwned: orphanOwned,
    anotherInstance: anotherInstanceDatabase,
    guardRemoval: withWorkspaceLease,
  });

  const { cleanOrphanWorktrees } = makeOrphanWorktreeSweep({
    config,
    settingsService,
    fs,
    path,
    git,
    gitManager,
    platform,
    inside,
    canonical,
    readProjects: Effect.map(readThreads(), ({ projects }) => projects),
    readOwners,
    ownedBy,
    orphanOwned,
    anotherInstanceDatabase,
  });
  /** What the idle passes removed from a folder, for the chat that resumes in it. */
  const noteReinstall = (folder: string, removed: ReadonlyArray<CleanupRemoval>) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      Effect.promise(() =>
        notePrunedDependencies(config.stateDir, {
          folder,
          paths: removed.map((removal) => removal.path),
          now: at,
        }),
      ),
    );
  const idleRebuildable = yield* makeIdleRebuildablePass({
    baseDir: config.baseDir,
    worktreesDir: config.worktreesDir,
    platform,
    foldCase: casesFoldOn(platform),
    settings: settingsService.getSettings,
    readBindings,
    readShells: Effect.map(readThreads(), ({ threads }) => threads),
    liveTerminals: () => [...liveTerminals.values()].flatMap((entries) => [...entries.values()]),
    otherHomes,
    anotherInstanceDatabase,
    processCwds: listProcessCwds(platform),
    onPruned: (decision, removed) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => freedLedger.record(removed, at)).pipe(
        Effect.andThen(noteReinstall(decision.folder, removed)),
      ),
  });
  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
  ) {
    if (days === null || !(yield* fs.exists(root))) return;
    const realRoot = yield* fs.realPath(root);
    if (realRoot !== path.resolve(root)) return;
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const name of yield* fs.readDirectory(directory)) {
        const target = path.join(directory, name);
        if ((yield* fs.realPath(target)) !== target || !inside(realRoot, target)) continue;
        const stat = yield* fs.stat(target);
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (
          stat.type === "File" &&
          (!rotatedLogs ||
            removableLogFile(path.relative(realRoot, target).split(path.sep).join("/")))
        ) {
          const modified = Option.getOrNull(stat.mtime);
          if (modified !== null && modified.getTime() < now - days * DAY_MS) {
            const current = (yield* settingsService.getSettings).storageCleanup;
            if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
              return;
            yield* fs.remove(target);
          }
        }
      }
    });
    yield* visit(realRoot);
  });

  /**
   * Review and scratch clones of registered projects' repositories whose work
   * is merged (mergedCloneSweep.ts, `specweave-studio clones sweep`). Hourly at
   * most: each candidate costs several git commands and maybe a pull request
   * lookup. Every clone is logged with what happened to it and why.
   */
  let lastMergedCloneSweepAt = Number.NEGATIVE_INFINITY;
  const ownLivePaths = Effect.gen(function* () {
    const bindings = yield* readBindings;
    const terminalPaths = [...liveTerminals.values()]
      .flatMap((entries) => [...entries.values()])
      .filter((t) => t.status === "starting" || t.status === "running")
      .map((t) => ({ paths: [path.resolve(t.cwd)], owner: `terminal of thread ${t.threadId}` }));
    return { bindings, terminalPaths };
  });
  // What this home uses, for other accounts' sweeps of shared folders (2005).
  const livePaths = yield* makeLivePathsPublisher(config.baseDir, ownLivePaths, storedWorktrees);
  const cleanMergedClones = Effect.fn("StorageCleanup.cleanMergedClones")(function* (
    serverSettings: ServerSettings,
    now: number,
  ) {
    if (now - lastMergedCloneSweepAt < MERGED_CLONE_SWEEP_INTERVAL_MS) return;
    yield* livePaths.publish;
    const cleanup = serverSettings.storageCleanup;
    if (!cleanup.removeMergedClones && !cleanup.removeIdleAppData) return;
    lastMergedCloneSweepAt = now;
    // As for orphan worktrees: another instance's or account's threads are not in this database.
    const others = yield* otherHomes;
    const otherInstance = others.ok ? yield* anotherInstanceDatabase : others.reason;
    if (otherInstance !== null) {
      yield* Effect.logInfo("storage cleanup skipped merged clones: another instance", {
        database: otherInstance,
      });
      return;
    }
    const projects = yield* sql.unsafe<{
      readonly workspace_root: string;
      readonly workspace_settings_json: string | null;
    }>(CLONE_SWEEP_PROJECTS_SQL);
    const registered = yield* Effect.promise(() => registeredRepositories(projects));
    const excludeRoots = excludedCloneSweepRoots(config.baseDir);
    const foldCase = casesFoldOn(platform);
    const worktreeRoots = managedWorktreesDirectories(
      serverSettings,
      config.worktreesDir,
      path,
    ).filter((root) => isSafeManagedWorktreeRoot(root, config.baseDir, foldCase));
    const canApply = Effect.gen(function* () {
      if (!(yield* settingsService.getSettings).storageCleanup.removeMergedClones) return false;
      if (!(yield* otherHomes).ok) return false;
      return (yield* anotherInstanceDatabase) === null;
    });
    const readContext = Effect.gen(function* () {
      const { bindings, terminalPaths } = yield* ownLivePaths;
      const others = yield* livePathsOrFail(yield* otherHomes);
      return {
        registeredRemotes: registered.remotes,
        sourceTreeNames: registered.sourceTreeNames,
        livePaths: [
          ...cloneSweepLivePaths(bindings, registered.checkouts),
          ...terminalPaths,
          ...others,
        ],
        processCwds: yield* listProcessCwds(platform),
        now: yield* Clock.currentTimeMillis,
        foldCase,
        excludeRoots,
        worktreeRoots,
        mergedPullRequest: ghMergedPullRequest,
      } satisfies CloneSweepContext;
    });
    const context = yield* readContext;
    const heavyCheckPaths = machineHeavyCheckPaths();
    const runPromise = Effect.runPromiseWith(
      yield* Effect.context<FileSystem.FileSystem | Path.Path>(),
    );
    const cloneRules = Effect.gen(function* () {
      const decisions = yield* Effect.promise(() =>
        planCloneSweep(
          cloneSweepRoots(config.baseDir, registered.projectRoots, worktreeRoots),
          context,
          {
            sourceTreeNames: registered.sourceTreeNames,
            worktreeRoots,
            excludeRoots,
          },
        ),
      );
      for (const decision of decisions) {
        if (decision.action !== "remove") {
          yield* Effect.logInfo("merged clone sweep kept", {
            path: decision.path,
            reason: decision.reason,
          });
          const prune = yield* Effect.promise(() => decideDependencyPrune(decision, context));
          if (prune?.action !== "prune") continue;
          if (!(yield* canApply)) return;
          const current = yield* readContext;
          const pruned = yield* Effect.promise(() => pruneDependencies(decision, current));
          yield* Effect.logInfo(`merged clone sweep dependencies ${pruned.result}`, {
            path: decision.path,
            reason: prune.reason,
            installs: pruned.removed.length,
            ...(pruned.detail === undefined ? {} : { detail: pruned.detail }),
          });
          continue;
        }
        if (!(yield* canApply)) return;
        const fresh = yield* readContext;
        const removal = yield* Effect.promise(() => removeClone(decision, fresh));
        if (removal.result === "removed")
          yield* freedLedger.record(
            removalsWithoutApparentSize("merged-clone", [decision.path]),
            fresh.now,
          );
        yield* Effect.logInfo(`merged clone sweep ${removal.result}`, {
          path: decision.path,
          reason: decision.reason,
          ...(removal.detail === undefined ? {} : { detail: removal.detail }),
        });
      }
      const machineApplied = yield* pruneMachineScratchInstalls({
        roots: yield* Effect.promise(() => machineScratchRoots(config.baseDir)),
        find: { sourceTreeNames: registered.sourceTreeNames, excludeRoots, foldCase },
        context,
        enabled: settingsService.getSettings.pipe(
          Effect.map((settings) => settings.storageCleanup.removeIdleRebuildable),
        ),
        canApply,
        readContext,
        record: (removed, at) =>
          freedLedger.record(removalsWithoutApparentSize("clone-dependencies", removed), at),
      });
      if (!machineApplied) return;
      const verifyPrunes = yield* Effect.promise(() =>
        planVerificationCopyDependencyPrunes(config.baseDir, {
          livePaths: context.livePaths,
          processCwds: context.processCwds,
          now: context.now,
          foldCase: context.foldCase,
          heavyCheckPaths,
        }),
      );
      for (const verifyPrune of verifyPrunes) {
        if (verifyPrune.action !== "prune") {
          yield* Effect.logInfo("verify copy dependency prune kept", {
            path: verifyPrune.copy,
            reason: verifyPrune.reason,
          });
          continue;
        }
        if (!(yield* canApply)) return;
        const current = yield* readContext;
        const pruned = yield* Effect.promise(() =>
          pruneVerificationCopyDependencies(verifyPrune.copy, {
            livePaths: current.livePaths,
            processCwds: current.processCwds,
            now: current.now,
            foldCase: current.foldCase,
            heavyCheckPaths,
            refreshContext: () =>
              runPromise(
                Effect.gen(function* () {
                  if (!(yield* canApply))
                    return { abortReason: "cleanup disabled or another instance active" };
                  const locked = yield* readContext;
                  return {
                    livePaths: locked.livePaths,
                    processCwds: locked.processCwds,
                    now: locked.now,
                  };
                }).pipe(Effect.catch((error) => Effect.succeed({ abortReason: error.message }))),
              ),
          }),
        );
        yield* Effect.logInfo(`verify copy dependencies ${pruned.result}`, {
          path: verifyPrune.copy,
          reason: verifyPrune.reason,
          installs: pruned.removed.length,
          ...(pruned.detail === undefined ? {} : { detail: pruned.detail }),
        });
      }
    });
    if (cleanup.removeMergedClones) yield* cloneRules;
    if (!cleanup.removeIdleAppData) return;
    // Checks copies, old tool versions, update downloads and review folders nothing uses.
    const canRemoveAppData = Effect.gen(function* () {
      if (!(yield* settingsService.getSettings).storageCleanup.removeIdleAppData) return false;
      if (!(yield* otherHomes).ok) return false;
      return (yield* anotherInstanceDatabase) === null;
    });
    const appDataContext = (current: {
      readonly livePaths: NonNullable<IdleAppDataContext["livePaths"]>;
      readonly processCwds: ReadonlyArray<string> | null;
      readonly now: number;
    }): IdleAppDataContext => ({
      home: config.baseDir,
      stateDir: config.stateDir,
      now: current.now,
      livePaths: current.livePaths,
      processCwds: current.processCwds,
      processCommandLines: () => listProcessCommandLines(platform),
      foldCase,
      heavyCheckPaths,
      inspectFolder: (folder) =>
        runPromise(inspectScratchFolder(git, folder).pipe(Effect.orElseSucceed(() => null))),
    });
    for (const decision of yield* Effect.promise(() => planIdleAppData(appDataContext(context)))) {
      if (decision.action !== "remove") {
        yield* Effect.logInfo("idle app data kept", {
          rule: decision.rule,
          path: decision.path,
          reason: decision.reason,
        });
        continue;
      }
      if (!(yield* canRemoveAppData)) return;
      const fresh = yield* readContext;
      const removal = yield* Effect.promise(() =>
        removeIdleAppData(decision, appDataContext(fresh)),
      );
      if (removal !== null) yield* freedLedger.record([removal], fresh.now);
      yield* Effect.logInfo(`idle app data ${removal === null ? "kept" : "removed"}`, {
        rule: decision.rule,
        path: decision.path,
        reason: decision.reason,
      });
    }
  });

  const worktreeSweep = yield* makeWorktreeCleanupSweep({
    liveTerminals: () => [...liveTerminals.values()].flatMap((entries) => [...entries.values()]),
    sharedWithAnotherInstance: anotherInstanceDatabase.pipe(
      Effect.map((database) => database !== null),
    ),
  });

  /** Leftover download files in each checks copy (`<baseDir>/verify/*`), one item per copy. */
  const interruptedDownloads = (now: number) =>
    Effect.sync(() =>
      collectInterruptedDownloads(config.baseDir, now, SWEEP_STALE_PACK_MS).map(
        ({ copy, count, bytes }): StorageCleanupPlanItem => ({
          kind: "interrupted-downloads",
          path: copy,
          action: "remove",
          reason: "interrupted-downloads",
          detail: count === 1 ? "1 leftover file" : `${count} leftover files`,
          bytes,
          threadId: null,
          threadTitle: null,
          threadCount: 0,
        }),
      ),
    );
  /** Removes them; one item per checks copy, as the plan lists them, with the files' summed size. */
  const removeInterruptedDownloads = (now: number) =>
    Effect.sync(() => sweepInterruptedDownloads(config.baseDir, now, SWEEP_STALE_PACK_MS)).pipe(
      Effect.tap(({ removed, files }) =>
        files === 0
          ? Effect.void
          : Effect.logInfo("storage cleanup removed leftover download files", {
              copies: removed.length,
              files,
              bytes: removed.reduce((total, item) => total + item.bytes, 0),
            }),
      ),
      Effect.map(({ removed }) => removed),
    );

  const scope = new SweepScope();
  const lowDiskBackoff = new LowDiskBackoff();
  /** Set by `start`: sweeps before it are left to the first scheduled one. */
  let sweepsNotBefore = Number.NEGATIVE_INFINITY;
  /** A scheduled sweep is queued and has not started; later requests join it. */
  let sweepWaiting = false;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    request: Exclude<SweepRequest, { readonly kind: "plan" | "job" }>,
    removed: Array<RemovedItem>,
  ) {
    if (request.kind === "scheduled") sweepWaiting = false;
    // What this sweep covers: every folder, or the folders of the chats events named.
    const onlyThreads = request.kind === "scheduled" ? scope.take() : null;
    const now = yield* Clock.currentTimeMillis;
    if (request.kind !== "now" && now < sweepsNotBefore) {
      yield* Effect.logDebug("storage cleanup deferred until startup settles", {
        remainingMs: sweepsNotBefore - now,
      });
      return;
    }
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    // Read once per sweep: the chat worktree pass and, for "Clean up now", the
    // leftover downloads skip together, as the plan does.
    const otherInstance = yield* anotherInstanceDatabase;
    if (otherInstance !== null)
      yield* Effect.logInfo("storage cleanup skipped chat worktrees: another instance", {
        database: otherInstance,
      });
    if (otherInstance === null && worktreeRulesOn(serverSettings)) {
      const worktrees = yield* worktreeSweep(
        "apply",
        serverSettings,
        now,
        onlyThreads === null ? {} : { onlyThreads },
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("worktree cleanup failed", { cause }).pipe(Effect.as(null)),
        ),
      );
      if (worktrees !== null) {
        removed.push(...worktrees.removed);
        // A removed worktree's size leaves out its installs, so it counts as not measured.
        yield* freedLedger.record(
          [
            ...removalsWithoutApparentSize(
              "finished-worktree",
              worktrees.removed.map((item) => item.path),
            ),
            ...(worktrees.dependencyRemovals ?? []),
          ],
          now,
        );
        // The chat that resumes in a kept folder is told what to install again.
        for (const folder of worktrees.prunedDependencies ?? [])
          yield* noteReinstall(
            folder,
            (worktrees.dependencyRemovals ?? []).filter((removal) => inside(folder, removal.path)),
          );
      }
    }
    // A pass for some chats looks at their folders and nothing else.
    if (onlyThreads !== null) return;
    if (request.kind !== "now" || otherInstance === null)
      removed.push(
        ...(yield* removeInterruptedDownloads(now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("leftover download cleanup failed", { cause }).pipe(
              Effect.as([] as ReadonlyArray<RemovedItem>),
            ),
          ),
        )),
      );
    // "Clean up now" removes only what the plan lists, so its result names
    // everything it removed. The scheduled sweeps run the passes below.
    if (request.kind === "now") return;
    // A pass over every folder that removed nothing: low disk gains nothing from another soon.
    lowDiskBackoff.notePass(removed.length, yield* Clock.currentTimeMillis);
    yield* cleanOrphanWorktrees(serverSettings, now).pipe(
      Effect.catch((error) => Effect.logWarning("orphan worktree cleanup failed", { error })),
    );
    yield* idleRebuildable
      .run(serverSettings, now)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("idle rebuildable cleanup failed", { cause }).pipe(
            Effect.as([] as ReadonlyArray<CleanupRemoval>),
          ),
        ),
      );
    yield* cleanMergedClones(serverSettings, now).pipe(
      Effect.catch((error) => Effect.logWarning("merged clone cleanup failed", { error })),
    );
    yield* cleanFiles(
      config.browserArtifactsDir,
      settings.browserArtifactsAfterDays,
      now,
      false,
    ).pipe(
      Effect.catch((error) => Effect.logWarning("browser artifact cleanup failed", { error })),
    );
    yield* cleanFiles(config.logsDir, settings.logsAfterDays, now, true).pipe(
      Effect.catch((error) => Effect.logWarning("rotated log cleanup failed", { error })),
    );
    // Old pre-update database copies, hourly (1767): logs what it removed and what it left.
    if (Option.isSome(backupRetention)) yield* backupRetention.value.pruneWhenDue;
    // Last: it measures what the cleanups above left.
    yield* homeUsage
      .run(serverSettings, now)
      .pipe(Effect.catch((error) => Effect.logWarning("app folder check failed", { error })));
  });
  /** A plan that could not be made: nothing listed, and the reason a person reads. */
  const emptyPlan = (now: number, failed: string): StorageCleanupPlan => ({
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    items: [],
    removableBytes: 0,
    complete: false,
    failed,
  });
  const FAILED_OTHER_INSTANCE =
    "Another copy of the app keeps its chats in this folder, so no worktree is checked or removed here.";
  const FAILED_ERROR = "The check stopped on an error; nothing was removed.";
  const FAILED_CLOSED = "The app is shutting down; check again after it restarts.";
  const FAILED_WORKTREES = "Chat worktrees could not be checked, so none of them is listed.";
  const FAILED_DOWNLOADS = "Leftover download files could not be checked.";
  /**
   * What a sweep would do with each chat worktree and leftover download right
   * now. A part that failed or was skipped leaves `complete` false, so an empty
   * list is never shown as "nothing to remove".
   */
  const makePlan = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    // As in the sweep: another instance's chats are not in this database, so
    // none of these folders can be judged here. Nothing is listed.
    const otherInstance = yield* anotherInstanceDatabase;
    if (otherInstance !== null) {
      yield* Effect.logInfo(
        "storage cleanup plan skipped: another instance of the app uses this folder",
        { database: otherInstance },
      );
      return emptyPlan(now, FAILED_OTHER_INSTANCE);
    }
    const serverSettings = yield* settingsService.getSettings;
    const worktrees = yield* worktreeSweep("plan", serverSettings, now).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("storage cleanup plan could not check chat worktrees", { cause }).pipe(
          Effect.as({ items: [], complete: false }),
        ),
      ),
    );
    const downloads = yield* interruptedDownloads(now).pipe(
      Effect.map((items) => ({ items, complete: true })),
      Effect.catchCause((cause) =>
        Effect.logWarning("storage cleanup plan could not check leftover downloads", {
          cause,
        }).pipe(Effect.as({ items: [] as ReadonlyArray<StorageCleanupPlanItem>, complete: false })),
      ),
    );
    const items = [...worktrees.items, ...downloads.items];
    return {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      items,
      removableBytes: items.reduce(
        (total, item) => total + (item.action === "remove" ? (item.bytes ?? 0) : 0),
        0,
      ),
      complete: worktrees.complete && downloads.complete,
      // The worktree pass lists nothing and is incomplete only when it could
      // not read the chats or their folders' owners: a pass that ran lists
      // every folder it found, and with none it is complete.
      ...(worktrees.items.length === 0 && !worktrees.complete
        ? { failed: FAILED_WORKTREES }
        : !downloads.complete
          ? { failed: FAILED_DOWNLOADS }
          : {}),
    } satisfies StorageCleanupPlan;
  }).pipe(
    // A plan that could not be made is empty and incomplete, never an error page.
    Effect.catchCause((cause) =>
      Effect.logWarning("storage cleanup plan failed", { cause }).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((now) => emptyPlan(now, FAILED_ERROR)),
      ),
    ),
  );
  // Requests still waiting for an answer; the service closing answers them.
  const waitingPlans = new Set<Deferred.Deferred<StorageCleanupPlan>>();
  const waitingRuns = new Set<Deferred.Deferred<ReadonlyArray<RemovedItem>>>();
  let closed = false;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const now = yield* Clock.currentTimeMillis;
      for (const done of waitingPlans) yield* Deferred.succeed(done, emptyPlan(now, FAILED_CLOSED));
      for (const done of waitingRuns) yield* Deferred.succeed(done, []);
    }),
  );
  // One worker runs sweeps and plans in turn: a plan fetches default branches
  // and asks hosts, and beside a sweep the two would fetch the same refs.
  const worker = yield* makeDrainableWorker((request: SweepRequest) => {
    if (request.kind === "job") return request.run;
    if (request.kind === "plan")
      return makePlan.pipe(
        Effect.flatMap((made) => Deferred.succeed(request.done, made)),
        Effect.asVoid,
      );
    const removed: Array<RemovedItem> = [];
    return sweep(request, removed).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("storage cleanup failed", { cause }),
      ),
      // "Clean up now" always gets an answer, with whatever was removed before a failure.
      Effect.ensuring(
        request.kind === "now" ? Deferred.succeed(request.done, removed) : Effect.void,
      ),
    );
  });
  // Settings > Machines > Storage > Reclaim (1767): its checks and removals run on this worker too.
  const reclaimOffers = yield* makeReclaimLeftoverOffers({
    stateDir: config.stateDir,
    baseDir: config.baseDir,
    worktreeRoots: settingsService.getSettings.pipe(
      Effect.map((current) =>
        managedWorktreesDirectories(current, config.worktreesDir, path).filter((root) =>
          isSafeManagedWorktreeRoot(root, config.baseDir, casesFoldOn(platform)),
        ),
      ),
      Effect.orElseSucceed(() => []),
    ),
    scratchRoots: Effect.promise(() => discoverScratchRoots({ baseDir: config.baseDir })).pipe(
      Effect.map((found) => found.roots.map((root) => root.path)),
    ),
    foldCase: casesFoldOn(platform),
    anotherInstance: anotherInstanceDatabase,
    processCwds: listProcessCwds(platform),
    readBindings,
    liveTerminals: () => [...liveTerminals.values()].flatMap((entries) => [...entries.values()]),
    otherHomes,
    guardRemoval: withWorkspaceLease,
  });
  const reclaim = yield* makeStorageReclaim({
    reclaimOffers,
    recordRemovals: freedLedger.record,
    enqueue: (run) => worker.enqueue({ kind: "job", run }),
    settings: settingsService.getSettings,
    anotherInstance: anotherInstanceDatabase,
    worktreeRulesOn,
    worktreeSweep,
    backups: backupRetention,
    homeUsage,
  });
  /** Queues a sweep unless one is already waiting to start: requests collapse into it. */
  const enqueueSweep = Effect.suspend(() => {
    if (sweepWaiting) return Effect.void;
    sweepWaiting = true;
    return worker.enqueue({ kind: "scheduled" });
  });
  /** A sweep of every folder: the schedule, a settings change, low disk. */
  const requestSweep = Effect.suspend(() => {
    scope.addAll();
    return enqueueSweep;
  });

  // Events ask through a one-slot queue: a burst while a sweep waits its turn
  // becomes one more sweep, at most every EVENT_SWEEP_INTERVAL_MS.
  const eventSignals = yield* Queue.sliding<true>(1);
  /** What the events since the last event sweep asked for. */
  const eventScope = new SweepScope();
  const requestEventSweep = (threadId: string | null) =>
    Effect.suspend(() => {
      if (threadId === null) eventScope.addAll();
      else eventScope.addThread(threadId);
      return Queue.offer(eventSignals, true).pipe(Effect.asVoid);
    });
  let lastEventSweepAt = Number.NEGATIVE_INFINITY;
  const eventSweeps = Queue.take(eventSignals).pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.flatMap((now) => {
      const wait = lastEventSweepAt + EVENT_SWEEP_INTERVAL_MS - now;
      return wait > 0 ? Effect.sleep(Duration.millis(wait)) : Effect.void;
    }),
    Effect.andThen(Clock.currentTimeMillis),
    Effect.flatMap((now) => {
      lastEventSweepAt = now;
      const asked = eventScope.take();
      if (asked === null) scope.addAll();
      else for (const threadId of asked) scope.addThread(threadId);
      return scope.empty ? Effect.void : enqueueSweep;
    }),
    // The interval counts from the end of the sweep: a sweep longer than the
    // interval is not followed by the next one at once.
    Effect.andThen(worker.drain),
    Effect.andThen(Clock.currentTimeMillis),
    Effect.map((now) => {
      lastEventSweepAt = now;
    }),
    Effect.forever,
  );
  const mergedPullRequests = new MergedPullRequests();

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const unsubscribe = yield* terminals.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") {
          liveTerminals.clear();
          for (const terminal of event.terminals) noteTerminal(terminal);
        } else if (event.type === "upsert") {
          noteTerminal(event.terminal);
        } else {
          const threadTerminals = liveTerminals.get(event.threadId);
          threadTerminals?.delete(event.terminalId);
          if (threadTerminals?.size === 0) liveTerminals.delete(event.threadId);
        }
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    // The last measurement, read from its own file: no walk at startup.
    yield* homeUsage.restore;
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamDomainEvents;
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    sweepsNotBefore = (yield* Clock.currentTimeMillis) + STARTUP_SWEEP_DELAY_MS;
    yield* forkParked(
      Effect.sleep(Duration.millis(STARTUP_SWEEP_DELAY_MS)).pipe(
        Effect.andThen(
          requestSweep.pipe(Effect.andThen(worker.drain), Effect.repeat(Schedule.spaced("1 hour"))),
        ),
        Effect.asVoid,
      ),
    );
    yield* forkParked(eventSweeps);
    yield* forkParked(livePaths.run);
    // What Reclaim offers is looked up beside the worker, so no sweep or run waits for the walk.
    yield* forkParked(
      Effect.sleep(Duration.millis(STARTUP_SWEEP_DELAY_MS)).pipe(
        Effect.andThen(
          Clock.currentTimeMillis.pipe(
            Effect.flatMap(reclaimOffers.refreshIfDue),
            Effect.catchCause((cause) =>
              Effect.logWarning("reclaim offers check failed", { cause }),
            ),
            Effect.repeat(Schedule.spaced("1 hour")),
          ),
        ),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    // Merges recorded before this start are old news; the first scheduled sweep
    // covers them. Unreadable, the set starts empty: at most one extra sweep.
    // Restore just the links. Full worktree safety checks stay in the sweep.
    const known = yield* projections
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.orElseSucceed(() => []));
    for (const thread of known) mergedPullRequests.note(thread.id, thread.pullRequests ?? []);
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        const threadId = sweepThreadAfterEvent(
          event,
          lastSettings,
          mergedPullRequests,
          worktreeRulesOn(lastSettings),
        );
        const publish = publishesLivePathsAfter(event) ? livePaths.request : Effect.void;
        return threadId === null ? publish : Effect.andThen(publish, requestEventSweep(threadId));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
    // Low disk asks for a sweep once, when the level leaves "ok".
    if (Option.isSome(diskSpace)) {
      let lastLevel = "ok";
      yield* forkParked(
        Stream.runForEach(diskSpace.value.changes, (status) => {
          const turnedLow = lastLevel === "ok" && status.level !== "ok";
          lastLevel = status.level;
          if (status.level === "ok") lowDiskBackoff.reset();
          if (!turnedLow) return Effect.void;
          // Unless the sweeps before it removed nothing (`LowDiskBackoff`).
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              lowDiskBackoff.allows(now)
                ? requestEventSweep(null)
                : Effect.logDebug(
                    "storage cleanup skipped a low-disk sweep: the last removed nothing",
                  ),
            ),
          );
        }),
      );
    }
  });

  /** The plan, made by the worker after whatever sweep is running. */
  const plan = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const done = yield* Deferred.make<StorageCleanupPlan>();
    // Checked and recorded in one step, so closing either sees this request or stops it here.
    if (closed) return emptyPlan(now, FAILED_CLOSED);
    waitingPlans.add(done);
    yield* worker.enqueue({ kind: "plan", done });
    return yield* Deferred.await(done).pipe(
      Effect.ensuring(Effect.sync(() => waitingPlans.delete(done))),
    );
  });
  const cleanNow = Effect.gen(function* () {
    const done = yield* Deferred.make<ReadonlyArray<RemovedItem>>();
    if (closed) yield* Deferred.succeed(done, []);
    else {
      waitingRuns.add(done);
      yield* worker.enqueue({ kind: "now", done });
    }
    const removed = yield* Deferred.await(done).pipe(
      Effect.ensuring(Effect.sync(() => waitingRuns.delete(done))),
    );
    return {
      removed: removed.map((item) => item.path),
      removedBytes: removed.reduce((total, item) => total + (item.bytes ?? 0), 0),
      plan: yield* plan,
      freed: yield* Clock.currentTimeMillis.pipe(Effect.flatMap(freedLedger.freed)),
    } satisfies StorageCleanupRunResult;
  });
  return {
    start,
    drain: worker.drain,
    /** Runs one sweep now and waits for it to finish. */
    runOnce: requestSweep.pipe(Effect.andThen(worker.drain)),
    /** What a sweep would do right now. Removes nothing. */
    plan,
    /** Removes what the plan lists now, whatever the startup delay, and reports it. */
    cleanNow,
    reclaim: reclaim.get,
    runReclaim: reclaim.run,
  };
});

/** The storage cleanup of this server: its sweeps, its dry-run plan and "Clean up now". */
export class StorageCleanupService extends Context.Service<
  StorageCleanupService,
  {
    readonly start: () => Effect.Effect<void, ServerSettingsError, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
    readonly runOnce: Effect.Effect<void>;
    readonly plan: Effect.Effect<StorageCleanupPlan>;
    readonly cleanNow: Effect.Effect<StorageCleanupRunResult>;
    /** Settings > Machines > Storage > Reclaim: held, safe and offered per category. Removes nothing. */
    readonly reclaim: Effect.Effect<StorageReclaim>;
    readonly runReclaim: (input: StorageReclaimRunInput) => Effect.Effect<StorageReclaimRunResult>;
  }
>()("specweave-studio/storageCleanup/StorageCleanupService") {}

export const layer = Layer.effect(StorageCleanupService, make);

/** Builds the service and starts its sweeps. */
export const layerStart = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* StorageCleanupService;
    yield* service.start();
  }),
).pipe(Layer.provideMerge(layer));
