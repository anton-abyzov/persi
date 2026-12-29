// @effect-diagnostics nodeBuiltinImport:off globalDate:off - real worktrees of a local bare origin, real Git and real file times.
/**
 * Repositories inside a folder, and the work in them that keeps it. Time
 * works as in idleRebuildablePrune.test.ts: Git stamps the real clock and
 * `context.now` lies ten days ahead of it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";

import {
  decideIdleRebuildable,
  findWorktreeRepositories,
  type IdleFolderUse,
  type IdleRebuildableContext,
  rebuildableTargetsLastChangedAt,
} from "./idleRebuildablePrune.ts";

const DAY_MS = 86_400_000;
const windows = HostProcessPlatform.defaultValue() === "win32";

let tmp: string;
let origin: string;
let subOrigin: string;
let main: string;
let root: string;
let counter = 0;

/** The real clock, read outside Effect code. */
const REAL_NOW = () => Date.now();
const NOW = () => REAL_NOW() + 10 * DAY_MS;

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "protocol.file.allow=always",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const write = (file: string, text = "x\n") => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const exists = (target: string) => NodeFS.existsSync(target);

/** Tests set times with utimes, which moves mtime but not ctime. */
const mtimeOf = (stat: NodeFS.Stats) => stat.mtimeMs;

const context = (overrides: Partial<IdleRebuildableContext> = {}): IdleRebuildableContext => ({
  roots: [root],
  scratchRoots: [],
  now: NOW(),
  platform: HostProcessPlatform.defaultValue(),
  usage: () => Promise.resolve({ blocker: null, chatActivityAt: undefined }),
  processCwds: () => Promise.resolve([]),
  probeOpenFiles: () => Promise.resolve([]),
  changedAt: mtimeOf,
  ...overrides,
});

const recorded = (): IdleFolderUse => ({ blocker: null, chatActivityAt: REAL_NOW() - DAY_MS });

/** A linked worktree of the main clone at `<root>/proj/<name>`, on its own branch. */
function worktree(prepare: (path: string) => void): string {
  counter += 1;
  const name = `wt-${counter}`;
  const path = NodePath.join(root, "proj", name);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  git(main, ["worktree", "add", "--quiet", "-b", name, path]);
  write(NodePath.join(path, "node_modules", "pkg", "index.js"));
  prepare(path);
  return path;
}

beforeAll(() => {
  if (windows) return;
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "idle-nested-")));
  origin = NodePath.join(tmp, "origin.git");
  subOrigin = NodePath.join(tmp, "sub.git");
  main = NodePath.join(tmp, "main");
  root = NodePath.join(tmp, "worktrees");
  NodeFS.mkdirSync(root);
  for (const bare of [origin, subOrigin])
    git(tmp, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
  const subWork = NodePath.join(tmp, "sub-work");
  git(tmp, ["clone", "--quiet", subOrigin, subWork]);
  write(NodePath.join(subWork, "readme.md"), "sub\n");
  git(subWork, ["add", "-A"]);
  git(subWork, ["commit", "--quiet", "-m", "sub"]);
  git(subWork, ["push", "--quiet", "origin", "HEAD:main"]);
  git(tmp, ["clone", "--quiet", origin, main]);
  write(NodePath.join(main, ".gitignore"), "node_modules\ndist/\n.cache/\n");
  write(NodePath.join(main, "package.json"), '{ "name": "fixture" }\n');
  write(NodePath.join(main, "readme.md"), "one\n");
  git(main, ["add", "-A"]);
  git(main, ["commit", "--quiet", "-m", "first"]);
  git(main, ["push", "--quiet", "origin", "HEAD:main"]);
});

afterAll(() => {
  if (tmp !== undefined) NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(windows)("idle rebuildable nested repositories", () => {
  it.live("a linked worktree with a deep tracked source tree is still pruned", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        write(NodePath.join(path, "src", "a", "b", "c", "d", "e", "f", "deep.ts"));
        git(path, ["add", "src"]);
        git(path, ["commit", "--quiet", "-m", "deep"]);
      });
      const decision = yield* Effect.promise(() =>
        decideIdleRebuildable({ folder, root }, context()),
      );
      assert.strictEqual(decision.rule, "orphan-worktree");
      assert.strictEqual(decision.action, "prune");
      assert.deepStrictEqual(
        decision.targets.map((target) => target.relative),
        ["node_modules"],
      );
    }),
  );

  it.live("finds repositories in untracked and ignored folders and submodules only", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        git(path, ["submodule", "add", "--quiet", subOrigin, "libs/sub"]);
        git(path, ["commit", "--quiet", "-m", "submodule"]);
      });
      const untracked = NodePath.join(folder, "work", "a", "b", "c", "d", "e", "clone");
      const ignored = NodePath.join(folder, ".cache", "tools", "clone");
      for (const repository of [untracked, ignored])
        git(tmp, ["clone", "--quiet", origin, repository]);
      // An install and allowlisted output are walked by their own removal instead.
      write(NodePath.join(folder, "node_modules", "dep", ".git", "HEAD"));
      write(NodePath.join(folder, "dist", "vendored", ".git", "HEAD"));
      const found = yield* Effect.promise(() => findWorktreeRepositories(folder));
      assert.isTrue(found.complete);
      assert.deepStrictEqual(
        found.repositories,
        [ignored, NodePath.join(folder, "libs", "sub"), untracked].toSorted(),
      );

      // Work in the deep untracked clone is use of the worktree.
      write(NodePath.join(untracked, "notes.md"), "today\n");
      const at = (NOW() - DAY_MS) / 1000;
      NodeFS.utimesSync(NodePath.join(untracked, "notes.md"), at, at);
      const decision = yield* Effect.promise(() =>
        decideIdleRebuildable({ folder, root }, context()),
      );
      assert.strictEqual(decision.action, "keep");
      assert.match(decision.reason, /^Used within the last 3 days/);

      // A listing Git cannot give leaves the worktree unknown.
      const missing = yield* Effect.promise(() =>
        findWorktreeRepositories(NodePath.join(tmp, "missing")),
      );
      assert.isFalse(missing.complete);
    }),
  );

  it.live("every target walk of one folder counts against one entry limit", () =>
    Effect.gen(function* () {
      const base = NodePath.join(tmp, `limit-${counter++}`);
      const targets = ["one", "two"].map((name) => {
        for (const file of ["a.js", "b.js", "c.js"]) write(NodePath.join(base, name, "dist", file));
        return { path: NodePath.join(base, name, "dist"), kind: "generated" as const };
      });
      const read = (limit: number) =>
        Effect.promise(() =>
          rebuildableTargetsLastChangedAt(targets, {
            newerThan: NOW(),
            changedAt: mtimeOf,
            limit,
          }),
        );
      // Three entries each fit a limit of five alone, but not together.
      assert.isNull(yield* read(5));
      assert.isNumber(yield* read(6));
    }),
  );

  describe("a folder without .git: submodules and tags", () => {
    /** A chat folder holding a pushed clone with a pushed submodule, as `prepare` leaves it. */
    const chatFolder = (prepare: (repository: string, submodule: string) => void) => {
      counter += 1;
      const folder = NodePath.join(root, "proj", `chat-${counter}`);
      const repository = NodePath.join(folder, "repo-one");
      git(tmp, ["clone", "--quiet", origin, repository]);
      git(repository, ["checkout", "--quiet", "-b", `with-sub-${counter}`]);
      git(repository, ["submodule", "add", "--quiet", subOrigin, "sub"]);
      git(repository, ["commit", "--quiet", "-m", "submodule"]);
      git(repository, ["push", "--quiet", "-u", "origin", "HEAD"]);
      write(NodePath.join(repository, "node_modules", "pkg", "index.js"));
      prepare(repository, NodePath.join(repository, "sub"));
      return { folder, repository };
    };
    const decide = (folder: string) =>
      Effect.promise(() =>
        decideIdleRebuildable(
          { folder, root },
          context({ usage: () => Promise.resolve(recorded()) }),
        ),
      );

    it.live("clean and pushed, submodule included: the install goes", () =>
      Effect.gen(function* () {
        const { folder, repository } = chatFolder(() => {});
        const decision = yield* decide(folder);
        assert.strictEqual(decision.rule, "folder-without-git");
        assert.strictEqual(decision.action, "prune");
        assert.deepStrictEqual(
          decision.targets.map((target) => target.path),
          [NodePath.join(repository, "node_modules")],
        );
      }),
    );

    it.live("unsaved work in a submodule, or kept only by a tag, keeps everything", () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<[(repository: string, submodule: string) => void, string]> = [
          [
            (_repository, submodule) => write(NodePath.join(submodule, "readme.md"), "edit\n"),
            "has changes that are not committed",
          ],
          [
            // The submodule's new commit is recorded and pushed above; the commit itself is not.
            (repository, submodule) => {
              write(NodePath.join(submodule, "readme.md"), "local\n");
              git(submodule, ["commit", "--quiet", "-am", "local"]);
              git(repository, ["commit", "--quiet", "-am", "bump"]);
              git(repository, ["push", "--quiet"]);
            },
            "has a submodule, sub, that has commits on no remote",
          ],
          [
            (_repository, submodule) => {
              write(NodePath.join(submodule, "readme.md"), "stashed\n");
              git(submodule, ["stash", "push", "--quiet", "-m", "fixture"]);
            },
            "has a submodule, sub, that has a stash",
          ],
          [
            (repository) => {
              const branch = git(repository, ["branch", "--show-current"]);
              git(repository, ["checkout", "--quiet", "--detach"]);
              write(NodePath.join(repository, "readme.md"), "tagged\n");
              git(repository, ["commit", "--quiet", "-am", "tagged"]);
              git(repository, ["tag", "local-only"]);
              git(repository, ["checkout", "--quiet", branch]);
            },
            "has commits on no remote",
          ],
        ];
        for (const [prepare, why] of cases) {
          const { folder, repository } = chatFolder(prepare);
          const decision = yield* decide(folder);
          assert.strictEqual(decision.action, "keep", why);
          assert.strictEqual(decision.reason, `A repository in it, repo-one, ${why}.`);
          assert.deepStrictEqual(decision.targets, []);
          assert.isTrue(exists(NodePath.join(repository, "node_modules")), why);
        }
      }),
    );
  });
});
