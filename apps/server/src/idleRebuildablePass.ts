/**
 * The idle pass of the storage cleanup worker (storageCleanup.ts): reads how
 * every folder under the managed worktree folders and the scratch folders is
 * used, plans with idleRebuildablePrune.ts, and removes what the plan lists,
 * one folder at a time under its workspace lease.
 *
 * @module idleRebuildablePass
 */
import type {
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  TerminalSummary,
} from "@specweave-studio/contracts";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { otherHomeUses, type OtherHomesLivePaths } from "./accountLivePaths.ts";
import {
  pathSpellings,
  type WorktreeBindings,
  worktreeOwnersOf,
  worktreeSessionAtRest,
} from "./git/worktreeOwnership.ts";
import { discoverScratchRoots } from "./homeUsage/scratchRoots.ts";
import {
  idleFolderUse,
  type IdleFolderUse,
  type IdleRebuildableContext,
  type IdleRebuildableDecision,
  planIdleRebuildable,
  pruneIdleRebuildable,
} from "./idleRebuildablePrune.ts";
import { isSafeManagedWorktreeRoot } from "./mergedCloneSweep.ts";
import type { CleanupRemoval } from "./storageCleanupState.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";
import { storageCleanupActivityAt, storageCleanupThreadIdle } from "./worktreeCleanupRules.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";

/**
 * The pass walks every worktree folder and asks Git about each idle one, so
 * it runs a few times a day, not with every hourly sweep.
 */
export const IDLE_REBUILDABLE_INTERVAL_MS = 6 * 3_600_000;

/**
 * Folders one pass prunes at most. Each is measured and walked under its
 * lease, so the first pass on a machine with many idle folders is spread over
 * the hourly sweeps instead of holding the worker for all of them.
 */
export const IDLE_REBUILDABLE_FOLDERS_PER_PASS = 8;

/**
 * How one folder is used right now, from the stored owners and the chats'
 * shells: the reading both the plan and each removal take. A chat is idle
 * only when its shell waits for nothing (`storageCleanupThreadIdle`) and its
 * stored row shows no run in progress; a chat without a shell is not idle.
 */
export const readIdleFolderUse = Effect.fn("IdleRebuildablePass.readUse")(function* (input: {
  readonly folder: string;
  readonly bindings: WorktreeBindings;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly terminals: ReadonlyArray<TerminalSummary>;
  readonly others: OtherHomesLivePaths;
  readonly anotherInstance: boolean;
  readonly settings: ServerSettings;
  readonly foldCase: boolean;
  readonly now: number;
}) {
  const spellings = yield* pathSpellings(input.folder);
  const around = yield* worktreeOwnersOf(input.bindings, spellings, {
    match: "overlapping",
    terminals: input.terminals,
  });
  const within = yield* worktreeOwnersOf(input.bindings, spellings, { match: "within" });
  const shells = new Map(input.shells.map((shell) => [shell.id as string, shell]));
  const projectIds = new Set<string>();
  const chats = around.threads.map((owner) => {
    const shell = shells.get(owner.threadId);
    if (owner.projectId !== null) projectIds.add(owner.projectId);
    return {
      title: owner.title,
      idle:
        !owner.deleted &&
        owner.busy === false &&
        shell !== undefined &&
        storageCleanupThreadIdle(shell, input.now),
      activityAt: shell === undefined ? null : storageCleanupActivityAt(shell),
      cleanupPending: owner.cleanupPending,
    };
  });
  return idleFolderUse({
    chats,
    workingSession: around.sessions.some((session) => !worktreeSessionAtRest(session)),
    terminalOpen: around.terminals.length > 0,
    holdsProject: within.projects.length > 0,
    usedElsewhere:
      input.anotherInstance ||
      spellings.some((spelling) => otherHomeUses(input.others, spelling, input.foldCase)),
    cleanupOff: [...projectIds].some(
      (projectId) =>
        resolveProjectSettings(input.settings, projectId as ProjectId).settings.worktreeCleanup
          ?.mode === "off",
    ),
  }) satisfies IdleFolderUse;
});

export const makeIdleRebuildablePass = Effect.fn("IdleRebuildablePass.make")(function* <
  ESettings,
  EBindings,
  EThreads,
>(deps: {
  readonly baseDir: string;
  readonly worktreesDir: string;
  readonly platform: NodeJS.Platform;
  readonly foldCase: boolean;
  readonly settings: Effect.Effect<ServerSettings, ESettings>;
  readonly readBindings: Effect.Effect<WorktreeBindings, EBindings>;
  readonly readShells: Effect.Effect<ReadonlyArray<OrchestrationV2ThreadShell>, EThreads>;
  readonly liveTerminals: () => ReadonlyArray<TerminalSummary>;
  readonly otherHomes: Effect.Effect<OtherHomesLivePaths>;
  /** The database of another instance on this base dir, or null. */
  readonly anotherInstanceDatabase: Effect.Effect<string | null>;
  readonly processCwds: Effect.Effect<ReadonlyArray<string> | null>;
  /** Told what one folder lost, right after it went. */
  readonly onPruned: (
    decision: IdleRebuildableDecision,
    removed: ReadonlyArray<CleanupRemoval>,
  ) => Effect.Effect<void>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(services);
  let lastRunAt = Number.NEGATIVE_INFINITY;

  const canonicalRoots = (directories: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const roots: Array<string> = [];
      for (const directory of directories) {
        // An unmounted drive only skips its own folders.
        const root = yield* fs.exists(directory).pipe(
          Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
          Effect.orElseSucceed(() => null),
        );
        if (
          root !== null &&
          !isFilesystemRoot(root, path) &&
          // Never a folder around the home folder: a wide root makes every checkout in it a candidate.
          isSafeManagedWorktreeRoot(root, deps.baseDir, deps.foldCase) &&
          !roots.includes(root)
        )
          roots.push(root);
      }
      return roots;
    });

  /** The context of one pass. Every reading in it is taken when asked, never kept. */
  const makeContext = Effect.fn("IdleRebuildablePass.context")(function* (
    settings: ServerSettings,
    now: number,
  ) {
    /** Who owns and uses what, read from the store once. */
    const readOwners = Effect.gen(function* () {
      return {
        bindings: yield* deps.readBindings,
        shells: yield* deps.readShells,
        terminals: deps.liveTerminals(),
        others: yield* deps.otherHomes,
        anotherInstance: (yield* deps.anotherInstanceDatabase) !== null,
        settings: yield* deps.settings,
        now: yield* Clock.currentTimeMillis,
      };
    });
    const usageFrom =
      <E>(owners: Effect.Effect<Effect.Success<typeof readOwners>, E>) =>
      (folder: string) =>
        runPromise(
          Effect.gen(function* () {
            return yield* readIdleFolderUse({
              folder,
              ...(yield* owners),
              foldCase: deps.foldCase,
            });
          }).pipe(
            // A reading that failed is a folder in use.
            Effect.orElseSucceed((): IdleFolderUse => ({
              blocker: "Who uses it could not be read.",
              chatActivityAt: null,
            })),
          ),
        );
    // The plan reads the owners once, however many folders there are. A
    // removal reads them again: `fresh` below.
    const usage = usageFrom(yield* Effect.cached(readOwners));
    const scratch = yield* Effect.promise(() => discoverScratchRoots({ baseDir: deps.baseDir }));
    return {
      roots: yield* canonicalRoots(managedWorktreesDirectories(settings, deps.worktreesDir, path)),
      scratchRoots: scratch.roots.map((root) => root.path),
      now,
      platform: deps.platform,
      usage,
      processCwds: () => runPromise(deps.processCwds),
      /** The same context with owners read again at every call, for a removal. */
      fresh: usageFrom(readOwners),
    } satisfies IdleRebuildableContext & { readonly fresh: IdleRebuildableContext["usage"] };
  });

  /**
   * One pass, at most every six hours: what it removed. Off with the
   * setting, and skipped while another copy of the app shares the folder.
   */
  const run = Effect.fn("IdleRebuildablePass.run")(function* (
    settings: ServerSettings,
    now: number,
  ) {
    const removed: Array<CleanupRemoval> = [];
    if (!settings.storageCleanup.removeIdleRebuildable) return removed;
    if (now - lastRunAt < IDLE_REBUILDABLE_INTERVAL_MS) return removed;
    lastRunAt = now;
    const otherInstance = yield* deps.anotherInstanceDatabase;
    if (otherInstance !== null) {
      yield* Effect.logInfo("storage cleanup skipped idle rebuildable folders: another instance", {
        database: otherInstance,
      });
      return removed;
    }
    const context = yield* makeContext(settings, now);
    const decisions = yield* Effect.promise(() => planIdleRebuildable(context));
    let pruned = 0;
    for (const decision of decisions) {
      if (decision.action !== "prune") {
        // The chat worktree pass logs its own folders.
        if (decision.rule !== "chat-worktree")
          yield* Effect.logInfo("idle rebuildable prune kept", {
            folder: decision.folder,
            rule: decision.rule,
            reason: decision.reason,
          });
        continue;
      }
      if (
        !(yield* deps.settings.pipe(Effect.orElseSucceed(() => null)))?.storageCleanup
          .removeIdleRebuildable
      )
        return removed;
      if (pruned >= IDLE_REBUILDABLE_FOLDERS_PER_PASS) {
        // The rest goes with the next sweep, not six hours from now.
        lastRunAt = Number.NEGATIVE_INFINITY;
        yield* Effect.logInfo(
          "idle rebuildable prune paused: more folders wait for the next sweep",
        );
        return removed;
      }
      pruned += 1;
      const fresh = { ...context, usage: context.fresh, now: yield* Clock.currentTimeMillis };
      const result = yield* withWorkspaceLease(
        decision.folder,
        pruneIdleRebuildable(decision, fresh, { fs, path }),
      );
      yield* Effect.logInfo("idle rebuildable prune removed", {
        folder: decision.folder,
        rule: decision.rule,
        removed: result.removed.map((removal) => removal.path),
        // Sizes as a disk usage walk reports them: shared copies count in full.
        apparentBytes: result.removed.reduce(
          (total, removal) => total + (removal.apparentBytes ?? 0),
          0,
        ),
        skipped: result.skipped,
      });
      if (result.removed.length === 0) continue;
      removed.push(...result.removed);
      yield* deps.onPruned(decision, result.removed);
    }
    return removed;
  });

  return { run, makeContext };
});
