import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@specweave-studio/contracts";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import { BackupRetention } from "./homeUsage/backupRetention.ts";
import * as DiskSpaceMonitor from "./observability/DiskSpaceMonitor.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Settings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { WorktreeSweepProcessCwds } from "./worktreeCleanupSweep.ts";

const DAY_MS = 86_400_000;

const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "studio-owners-clean-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

/** Something that happens while a sweep runs: right before its nth Git command of a kind on a folder. */
interface Meanwhile {
  readonly folder: string;
  readonly before: string;
  readonly nth: number;
  readonly change: Effect.Effect<unknown, SqlError>;
}

/**
 * A repository with a local origin, and worktrees of it that no chat pass decides: clean,
 * pushed, detached and quiet for 3 days, so nothing but an owner keeps them.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "owners-root-" }));
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd, args });
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  yield* run(root, ["init", "--bare", "-b", "main", origin]);
  yield* fs.makeDirectory(repo);
  yield* run(repo, ["init", "-b", "main"]);
  yield* run(repo, ["config", "user.name", "Cleanup test"]);
  yield* run(repo, ["config", "user.email", "test@example.invalid"]);
  yield* fs.writeFileString(path.join(repo, "file.txt"), "committed\n");
  yield* run(repo, ["add", "."]);
  yield* run(repo, ["commit", "-m", "fixture"]);
  yield* run(repo, ["remote", "add", "origin", origin]);
  yield* run(repo, ["push", "origin", "main"]);
  yield* sql`CREATE TABLE projection_projects (workspace_root TEXT, deleted_at TEXT, workspace_settings_json TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT, deleted_at TEXT, archived_at TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT, status TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_provider_sessions (payload_json TEXT, status TEXT, thread_id TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT)`;
  yield* sql`INSERT INTO projection_projects VALUES (${repo}, NULL, NULL)`;
  const worktreesRoot = yield* fs.realPath(config.worktreesDir);
  const marker = path.join(root, "clock");
  yield* fs.writeFileString(marker, "");
  const now = Option.getOrThrow((yield* fs.stat(marker)).mtime).getTime();
  yield* TestClock.setTime(now);
  const old = (now - 3 * DAY_MS) / 1000;

  const addWorktree = (name: string) =>
    Effect.gen(function* () {
      const worktree = path.join(worktreesRoot, "repo", name);
      yield* run(repo, ["worktree", "add", "--detach", worktree, "main"]);
      const gitDir = (yield* run(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      const reflog = path.join(gitDir, "logs", "HEAD");
      yield* fs.writeFileString(
        reflog,
        (yield* fs.readFileString(reflog)).replace(
          / \d+ ([+-]\d{4})(\t|$)/gm,
          ` ${Math.floor(old)} $1$2`,
        ),
      );
      for (const target of [path.join(gitDir, "HEAD"), path.join(worktree, "file.txt")])
        yield* fs.utimes(target, old, old);
      return worktree;
    });
  const recordThread = (id: string, worktreePath: unknown, deletedAt: string | null = null) =>
    sql`INSERT INTO orchestration_v2_projection_threads VALUES (${id}, ${JSON.stringify({ worktreePath })}, ${deletedAt}, NULL)`;

  const meanwhile: Array<Meanwhile> = [];
  const seen = {
    /** The folders `meanwhile` changed something for, in order. */
    happened: [] as Array<string>,
    /** The folders a sweep moved aside to remove them, in order. */
    setAside: [] as Array<string>,
    /** Sweeps that got to the passes after the orphan worktrees. */
    laterPasses: 0,
    statements: 0,
  };
  const calls = new Map<Meanwhile, number>();
  /** A sweep by a freshly made service, as after a restart. */
  const sweep = StorageCleanup.make.pipe(
    Effect.flatMap((cleanup) => cleanup.runOnce),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          subscribeChanges: Effect.succeed(Stream.never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([{ id: "project", workspaceRoot: repo }] as never),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
        Layer.mock(DiskSpaceMonitor.DiskSpaceMonitor)({
          current: Effect.succeed(Option.none()),
          changes: Stream.never,
          reportHomeUsage: () => Effect.void,
        }),
        Layer.mock(BackupRetention)({
          pruneWhenDue: Effect.sync(() => {
            seen.laterPasses += 1;
          }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadsWithPullRequests: () => Effect.succeed([]),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [],
              archivedThreads: [],
            }) as never,
        }),
        Layer.mock(GitManager.GitManager)({ invalidateStatus: () => Effect.void }),
        Layer.mock(TerminalManager.TerminalManager)({
          subscribeMetadata: () => Effect.succeed(() => undefined),
        }),
      ),
    ),
    Effect.provideService(GitVcsDriver.GitVcsDriver, {
      ...git,
      execute: (input) =>
        Effect.suspend(() => {
          if (input.operation === "StorageCleanup.setAsideOrphanWorktree")
            seen.setAside.push(input.args[2]!);
          const due = meanwhile.filter((each) => {
            if (input.operation !== each.before) return false;
            if (input.cwd !== each.folder && !input.args.includes(each.folder)) return false;
            calls.set(each, (calls.get(each) ?? 0) + 1);
            return calls.get(each) === each.nth;
          });
          seen.happened.push(...due.map(({ folder }) => folder));
          return Effect.forEach(due, ({ change }) => change, { discard: true });
        }).pipe(Effect.orDie, Effect.andThen(git.execute(input))),
    }),
    Effect.provideService(WorktreeSweepProcessCwds, Effect.succeed([])),
    Effect.withTracer(
      Tracer.make({
        span: (options) => {
          if (options.name === "sql.execute") seen.statements += 1;
          return new Tracer.NativeSpan(options);
        },
      }),
    ),
  );
  return {
    fs,
    path,
    sql,
    root,
    repo,
    worktreesRoot,
    addWorktree,
    recordThread,
    meanwhile,
    seen,
    sweep,
  };
});

describe("who owns a worktree no chat pass decides", () => {
  it.effect("reads the owners once for a sweep, however many folders have one", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      // Recorded under a linked parent by a chat whose deletion settled long ago.
      const linkedRoot = f.path.join(f.root, "linked-worktrees");
      yield* f.fs.symlink(f.worktreesRoot, linkedRoot);
      const owned = yield* f.addWorktree("owned");
      yield* f.recordThread(
        "deleted",
        f.path.join(linkedRoot, "repo", "owned"),
        "2026-01-01T00:00:00.000Z",
      );
      yield* f.sweep;
      const forOneFolder = f.seen.statements;
      expect(forOneFolder).toBeGreaterThan(0);
      expect(yield* f.fs.exists(owned)).toBe(true);

      // A `.git` file makes a candidate; with an owner no Git command runs in it.
      for (let index = 0; index < 40; index += 1) {
        const folder = f.path.join(f.worktreesRoot, "repo", `owned-${index}`);
        yield* f.fs.makeDirectory(folder);
        yield* f.fs.writeFileString(
          f.path.join(folder, ".git"),
          `gitdir: ${f.path.join(f.repo, ".git", "worktrees", `owned-${index}`)}\n`,
        );
        yield* f.recordThread(`thread-${index}`, folder);
      }
      // Past six hours, so the pass for idle folders runs again as it did in the first sweep.
      yield* TestClock.adjust("7 hours");
      f.seen.statements = 0;
      yield* f.sweep;
      expect(f.seen.statements).toBe(forOneFolder);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a folder that gets an owner after the sweep read them, up to its removal", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const unowned = yield* f.addWorktree("unowned");
      const checked = yield* f.addWorktree("checked");
      const movedAside = yield* f.addWorktree("moved-aside");
      // Its evidence keeps this folder, so only its dependencies would go.
      const pruned = yield* f.addWorktree("pruned");
      yield* f.fs.writeFileString(
        f.path.join(f.repo, ".git", "info", "exclude"),
        "node_modules/\n.artifacts/\n",
      );
      for (const relative of ["node_modules", ".artifacts"]) {
        yield* f.fs.makeDirectory(f.path.join(pruned, relative));
        yield* f.fs.writeFileString(f.path.join(pruned, relative, "kept.txt"), "x");
      }
      f.meanwhile.push(
        // While Git checks run: the last look before the removal sees it.
        {
          folder: checked,
          before: "StorageCleanup.orphanUnpushed",
          nth: 1,
          change: f.recordThread("checked", checked),
        },
        // After that look: the checks on the folder set aside see it.
        {
          folder: movedAside,
          before: "StorageCleanup.setAsideOrphanWorktree",
          nth: 1,
          change: f.recordThread("moved-aside", movedAside),
        },
        // Likewise for its installs, listed the second time right before they go.
        {
          folder: pruned,
          before: "StorageCleanup.orphanDependencies",
          nth: 2,
          change: f.recordThread("pruned", pruned),
        },
      );
      yield* f.sweep;
      expect(f.seen.happened.toSorted()).toEqual([checked, movedAside, pruned].toSorted());
      expect(f.seen.setAside.toSorted()).toEqual([movedAside, unowned].toSorted());
      expect(yield* f.fs.exists(unowned)).toBe(false);
      for (const kept of [checked, movedAside])
        expect(yield* f.fs.exists(f.path.join(kept, "file.txt"))).toBe(true);
      expect(yield* f.fs.exists(f.path.join(pruned, "node_modules", "kept.txt"))).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("removes nothing when the owners cannot be read, and runs the rest of the sweep", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const worktree = yield* f.addWorktree("unowned");
      const forget = f.sql`DELETE FROM orchestration_v2_projection_threads`;
      const kept = Effect.gen(function* () {
        expect(yield* f.fs.exists(worktree)).toBe(true);
        expect(f.seen.setAside).toEqual([]);
      });
      // One row of another shape, and nobody knows which folders have an owner.
      yield* f.recordThread("unreadable", 7);
      yield* f.sweep;
      yield* kept;
      expect(f.seen.laterPasses).toBe(1);

      // Unreadable only once the sweep had read them: the last look fails.
      yield* forget;
      f.meanwhile.push({
        folder: worktree,
        before: "StorageCleanup.orphanUnpushed",
        nth: 1,
        change: f.recordThread("unreadable", 7),
      });
      yield* TestClock.adjust("61 minutes");
      yield* f.sweep;
      expect(f.seen.happened).toEqual([worktree]);
      yield* kept;
      expect(f.seen.laterPasses).toBe(2);

      yield* forget;
      yield* TestClock.adjust("61 minutes");
      yield* f.sweep;
      expect(yield* f.fs.exists(worktree)).toBe(false);
    }).pipe(Effect.provide(layer)),
  );
});
