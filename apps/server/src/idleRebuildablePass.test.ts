// @effect-diagnostics nodeBuiltinImport:off globalDate:off - real worktrees of a local bare origin, real Git and real file times.
/**
 * The idle pass end to end: real worktrees under a temporary worktree folder,
 * stubbed owners, settings and process list.
 *
 * Time: Git stamps the real clock, so every test sets the test clock ten days
 * ahead of it. The pass reads that clock for the chats' queued turns and for
 * each removal, and is handed the same time for its plan.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShell,
  RunId,
  type ServerSettings,
  ThreadId,
} from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type {
  WorktreeBindings,
  WorktreeSessionOwner,
  WorktreeThreadOwner,
} from "./git/worktreeOwnership.ts";
import {
  IDLE_REBUILDABLE_FOLDERS_PER_PASS,
  makeIdleRebuildablePass,
  readIdleFolderUse,
} from "./idleRebuildablePass.ts";
import { planIdleRebuildable } from "./idleRebuildablePrune.ts";
import { baseSettings, shell } from "./worktreeCleanupSweep.testkit.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const windows = HostProcessPlatform.defaultValue() === "win32";

let tmp: string;
let origin: string;
let main: string;
let home: string;
let counter = 0;

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const write = (file: string, text = "x\n") => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const exists = (target: string) => NodeFS.existsSync(target);

/** A worktree folder of its own for each test, so no test sees another's folders. */
function freshRoot(): string {
  counter += 1;
  const root = NodePath.join(tmp, "roots", `root-${counter}`);
  NodeFS.mkdirSync(root, { recursive: true });
  return root;
}

/** A linked worktree no chat records, at `<root>/proj/<name>`, with an install. */
function orphan(root: string): string {
  counter += 1;
  const name = `wt-${String(counter).padStart(3, "0")}`;
  const path = NodePath.join(root, "proj", name);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  git(main, ["worktree", "add", "--quiet", "-b", name, path]);
  write(NodePath.join(path, "node_modules", "pkg", "index.js"));
  return path;
}

/** A chat's folder with no worktree left in it: a pushed clone with an install. */
function chatFolder(root: string): { readonly folder: string; readonly install: string } {
  counter += 1;
  const folder = NodePath.join(root, "proj", `chat-${counter}`);
  NodeFS.mkdirSync(folder, { recursive: true });
  const repository = NodePath.join(folder, "repo");
  git(folder, ["clone", "--quiet", origin, repository]);
  const install = NodePath.join(repository, "node_modules");
  write(NodePath.join(install, "pkg", "index.js"));
  return { folder, install };
}

const noOwners: WorktreeBindings = { projects: [], threads: [], sessions: [] };

const threadOwner = (threadId: string, folder: string): WorktreeThreadOwner => ({
  kind: "thread",
  threadId,
  projectId: null,
  title: "Chat",
  worktreePath: folder,
  path: folder,
  paths: [folder],
  archived: false,
  settled: false,
  deleted: false,
  cleanupPending: false,
  cleanupFailed: false,
  busy: false,
});

const workingSession = (folder: string): WorktreeSessionOwner => ({
  kind: "session",
  threadId: null,
  status: "running",
  cwd: folder,
  path: folder,
  paths: [folder],
});

/** A chat on `folder` that finished long ago and waits for nothing. */
const finishedChat = (
  threadId: string,
  folder: string,
  now: number,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  shell({
    id: ThreadId.make(threadId),
    title: "Chat",
    worktreePath: folder,
    status: "completed",
    latestRunId: RunId.make(`${threadId}-run`),
    latestRunRequestedAt: DateTime.makeUnsafe(now - 9 * DAY_MS),
    latestRunStartedAt: DateTime.makeUnsafe(now - 9 * DAY_MS),
    latestRunCompletedAt: DateTime.makeUnsafe(now - 9 * DAY_MS),
    createdAt: DateTime.makeUnsafe(now - 20 * DAY_MS),
    updatedAt: DateTime.makeUnsafe(now - 9 * DAY_MS),
    ...overrides,
  });

const settingsWith = (removeIdleRebuildable: boolean): ServerSettings => ({
  ...baseSettings,
  // The managed default only: the pass then walks the test's own folder.
  worktreesDirectory: "",
  previousWorktreesDirectories: [],
  projectSettingsOverrides: {},
  storageCleanup: { ...baseSettings.storageCleanup, removeIdleRebuildable },
});

interface Stubs {
  readonly root: string;
  readonly settings?: () => ServerSettings;
  /** Called at every read of the owners. */
  readonly bindings?: (read: number) => WorktreeBindings;
  readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly anotherInstance?: string | null;
}

/** A pass over the stubs, and what it read and pruned. */
const makePass = (stubs: Stubs) =>
  Effect.gen(function* () {
    const seen = { ownerReads: 0, pruned: [] as Array<string> };
    const pass = yield* makeIdleRebuildablePass({
      baseDir: home,
      worktreesDir: stubs.root,
      platform: HostProcessPlatform.defaultValue(),
      foldCase: false,
      settings: Effect.sync(() => stubs.settings?.() ?? settingsWith(true)),
      readBindings: Effect.sync(() => {
        seen.ownerReads += 1;
        return stubs.bindings?.(seen.ownerReads) ?? noOwners;
      }),
      readShells: Effect.succeed(stubs.shells ?? []),
      liveTerminals: () => [],
      otherHomes: Effect.succeed({ ok: true, livePaths: [] }),
      anotherInstanceDatabase: Effect.succeed(stubs.anotherInstance ?? null),
      processCwds: Effect.succeed([]),
      onPruned: (decision) =>
        Effect.sync(() => {
          seen.pruned.push(decision.folder);
        }),
    });
    return { pass, seen };
  });

/** Sets the test clock ten days ahead of the real one and returns that time. */
const tenDaysAhead = () => Date.now() + 10 * DAY_MS;
const startClock = Effect.gen(function* () {
  const now = tenDaysAhead();
  yield* TestClock.setTime(now);
  return now;
});

beforeAll(() => {
  if (windows) return;
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "idle-pass-")));
  origin = NodePath.join(tmp, "origin.git");
  main = NodePath.join(tmp, "main");
  home = NodePath.join(tmp, "home");
  NodeFS.mkdirSync(home);
  git(tmp, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  git(tmp, ["clone", "--quiet", origin, main]);
  write(NodePath.join(main, ".gitignore"), "node_modules\n");
  write(NodePath.join(main, "package.json"), '{ "name": "fixture" }\n');
  git(main, ["add", "-A"]);
  git(main, ["commit", "--quiet", "-m", "first"]);
  git(main, ["push", "--quiet", "origin", "HEAD:main"]);
});

afterAll(() => {
  if (tmp !== undefined) NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(windows)("idle rebuildable pass", () => {
  it.effect("walks only the test's own worktree folder", () =>
    Effect.gen(function* () {
      const now = yield* startClock;
      const root = freshRoot();
      const { pass } = yield* makePass({ root });
      const context = yield* pass.makeContext(settingsWith(true), now);
      assert.deepStrictEqual(context.roots, [root]);
      assert.deepStrictEqual(context.scratchRoots, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a chat with a queued turn, a held queue, a pending request or no shell keeps its folder",
    () =>
      Effect.gen(function* () {
        const now = yield* startClock;
        const cases: ReadonlyArray<
          [string, (threadId: string, folder: string) => ReadonlyArray<OrchestrationV2ThreadShell>]
        > = [
          [
            // A message sent just now whose turn has not started.
            "queued turn",
            (threadId, folder) => [
              finishedChat(threadId, folder, now, {
                status: "idle",
                latestRunId: null,
                latestRunRequestedAt: null,
                latestRunStartedAt: null,
                latestRunCompletedAt: null,
                latestUserMessageAt: DateTime.makeUnsafe(now),
              }),
            ],
          ],
          [
            "held queue",
            (threadId, folder) => [finishedChat(threadId, folder, now, { heldQueuedCount: 1 })],
          ],
          [
            "pending request",
            (threadId, folder) => [
              finishedChat(threadId, folder, now, {
                pendingRuntimeRequest: {
                  requestId: "request-1",
                } as unknown as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
              }),
            ],
          ],
          ["no shell", () => []],
        ];
        for (const [name, shellsFor] of cases) {
          const root = freshRoot();
          const { folder, install } = chatFolder(root);
          const threadId = `thread-${counter}`;
          const shells = shellsFor(threadId, folder);
          const bindings: WorktreeBindings = {
            ...noOwners,
            threads: [threadOwner(threadId, folder)],
          };
          const use = yield* readIdleFolderUse({
            folder,
            bindings,
            shells,
            terminals: [],
            others: { ok: true, livePaths: [] },
            anotherInstance: false,
            settings: settingsWith(true),
            foldCase: false,
            now,
          });
          assert.strictEqual(use.blocker, "Chat is not finished.", name);

          const { pass, seen } = yield* makePass({ root, bindings: () => bindings, shells });
          const context = yield* pass.makeContext(settingsWith(true), now);
          const [decision] = yield* Effect.promise(() =>
            planIdleRebuildable(context, { only: folder }),
          );
          assert.strictEqual(decision?.rule, "folder-without-git", name);
          assert.strictEqual(decision?.action, "keep", name);
          assert.strictEqual(decision?.reason, "Chat is not finished.", name);
          assert.deepStrictEqual(yield* pass.run(settingsWith(true), now), [], name);
          assert.deepStrictEqual(seen.pruned, [], name);
          assert.isTrue(exists(NodePath.join(install, "pkg", "index.js")), name);
        }

        // The same folder with a chat that finished and waits for nothing loses its install.
        const root = freshRoot();
        const { folder, install } = chatFolder(root);
        const threadId = `thread-${counter}`;
        const { pass, seen } = yield* makePass({
          root,
          bindings: () => ({ ...noOwners, threads: [threadOwner(threadId, folder)] }),
          shells: [finishedChat(threadId, folder, now)],
        });
        const removed = yield* pass.run(settingsWith(true), now);
        assert.deepStrictEqual(
          removed.map((removal) => removal.path),
          [install],
        );
        assert.deepStrictEqual(seen.pruned, [folder]);
        assert.isFalse(exists(install));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("with the setting off, or another copy of the app, nothing runs", () =>
    Effect.gen(function* () {
      const now = yield* startClock;
      const root = freshRoot();
      const folder = orphan(root);
      const off = yield* makePass({ root, settings: () => settingsWith(false) });
      assert.deepStrictEqual(yield* off.pass.run(settingsWith(false), now), []);
      assert.strictEqual(off.seen.ownerReads, 0);

      const shared = yield* makePass({ root, anotherInstance: "/elsewhere/state.sqlite" });
      assert.deepStrictEqual(yield* shared.pass.run(settingsWith(true), now), []);
      assert.strictEqual(shared.seen.ownerReads, 0);
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));

      // The setting turned off between the plan and the first removal.
      let settingReads = 0;
      const turnedOff = yield* makePass({
        root,
        settings: () => settingsWith(settingReads++ === 0),
      });
      assert.deepStrictEqual(yield* turnedOff.pass.run(settingsWith(true), now), []);
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "one pass prunes at most the cap, the next sweep goes on, and a finished pass waits six hours",
    () =>
      Effect.gen(function* () {
        const now = yield* startClock;
        const root = freshRoot();
        const folders = Array.from({ length: IDLE_REBUILDABLE_FOLDERS_PER_PASS + 2 }, () =>
          orphan(root),
        );
        const installed = () =>
          folders.filter((folder) => exists(NodePath.join(folder, "node_modules")));
        const { pass, seen } = yield* makePass({ root });

        const first = yield* pass.run(settingsWith(true), now);
        assert.strictEqual(first.length, IDLE_REBUILDABLE_FOLDERS_PER_PASS);
        assert.strictEqual(seen.pruned.length, IDLE_REBUILDABLE_FOLDERS_PER_PASS);
        assert.strictEqual(installed().length, 2);

        yield* TestClock.adjust(HOUR_MS);
        const second = yield* pass.run(settingsWith(true), now + HOUR_MS);
        assert.strictEqual(second.length, 2);
        assert.deepStrictEqual(installed(), []);
        assert.deepStrictEqual(seen.pruned.toSorted(), folders.toSorted());

        // Nothing was left over, so the next pass waits six hours from this one.
        const late = orphan(root);
        yield* TestClock.adjust(HOUR_MS);
        assert.deepStrictEqual(yield* pass.run(settingsWith(true), now + 2 * HOUR_MS), []);
        assert.isTrue(exists(NodePath.join(late, "node_modules")));
        yield* TestClock.adjust(5 * HOUR_MS);
        const third = yield* pass.run(settingsWith(true), now + 7 * HOUR_MS);
        assert.deepStrictEqual(
          third.map((removal) => removal.path),
          [NodePath.join(late, "node_modules")],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "the plan reads the owners once; each removal reads them again and stops for a busy folder",
    () =>
      Effect.gen(function* () {
        const now = yield* startClock;
        const root = freshRoot();
        const folders = [orphan(root), orphan(root), orphan(root)];
        const busy = folders[1]!;

        const planned = yield* makePass({ root });
        const context = yield* planned.pass.makeContext(settingsWith(true), now);
        const decisions = yield* Effect.promise(() => planIdleRebuildable(context));
        assert.deepStrictEqual(
          decisions.map((decision) => [decision.folder, decision.action]),
          folders.map((folder) => [folder, "prune"]),
        );
        assert.strictEqual(planned.seen.ownerReads, 1);

        // A session starts working in one folder after the plan was made.
        const { pass, seen } = yield* makePass({
          root,
          bindings: (read) =>
            read === 1 ? noOwners : { ...noOwners, sessions: [workingSession(busy)] },
        });
        const removed = yield* pass.run(settingsWith(true), now);
        assert.deepStrictEqual(
          removed.map((removal) => removal.path).toSorted(),
          [folders[0]!, folders[2]!].map((folder) => NodePath.join(folder, "node_modules")),
        );
        assert.deepStrictEqual(seen.pruned, [folders[0], folders[2]]);
        assert.isTrue(exists(NodePath.join(busy, "node_modules", "pkg", "index.js")));
        // One read for the plan, and at least one more for each folder it tried.
        assert.isAtLeast(seen.ownerReads, 1 + folders.length);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a worktree folder that is not a safe root is never walked", () =>
    Effect.gen(function* () {
      const now = yield* startClock;
      // The folder around the app's home: every checkout in it would be a candidate.
      const wide = NodePath.join(tmp, "wide");
      NodeFS.mkdirSync(NodePath.join(wide, "home"), { recursive: true });
      const folder = orphan(wide);
      const { pass, seen } = yield* Effect.gen(function* () {
        const seen = { pruned: [] as Array<string> };
        const pass = yield* makeIdleRebuildablePass({
          baseDir: NodePath.join(wide, "home"),
          worktreesDir: wide,
          platform: HostProcessPlatform.defaultValue(),
          foldCase: false,
          settings: Effect.succeed(settingsWith(true)),
          readBindings: Effect.succeed(noOwners),
          readShells: Effect.succeed([]),
          liveTerminals: () => [],
          otherHomes: Effect.succeed({ ok: true, livePaths: [] }),
          anotherInstanceDatabase: Effect.succeed(null),
          processCwds: Effect.succeed([]),
          onPruned: (decision) =>
            Effect.sync(() => {
              seen.pruned.push(decision.folder);
            }),
        });
        return { pass, seen };
      });
      const context = yield* pass.makeContext(settingsWith(true), now);
      assert.deepStrictEqual(context.roots, []);
      assert.deepStrictEqual(yield* pass.run(settingsWith(true), now), []);
      assert.deepStrictEqual(seen.pruned, []);
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
