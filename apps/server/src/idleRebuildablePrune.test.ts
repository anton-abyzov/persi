// @effect-diagnostics nodeBuiltinImport:off globalDate:off - real worktrees of a local bare origin, real Git and real file times.
/**
 * Time: Git stamps the real clock, so these tests leave every file as Git
 * wrote it and set `context.now` ten days ahead of the real clock instead.
 * A "recent" reading is then a time stamped one day before that `now`
 * (`GIT_COMMITTER_DATE` for the reflog, `utimes` for `HEAD`, the index and
 * changed files), which lies in the real future and is fine for the module.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  apparentBytes,
  decideIdleRebuildable,
  findNestedRepositories,
  gitActivityAt,
  type IdleFolderUse,
  type IdleRebuildableContext,
  type IdleRebuildableDecision,
  idleFolderUse,
  planIdleRebuildable,
  pruneIdleRebuildable,
  rebuildableTargetsLastChangedAt,
  repositoriesLastUsedAt,
} from "./idleRebuildablePrune.ts";
import { openFilesUnder } from "./worktreeRemovalFailures.ts";

const DAY_MS = 86_400_000;
const windows = HostProcessPlatform.defaultValue() === "win32";

let tmp: string;
let origin: string;
let main: string;
let root: string;
let scratch: string;
let counter = 0;

/** The real clock, read outside Effect code. */
const REAL_NOW = () => Date.now();
const NOW = () => REAL_NOW() + 10 * DAY_MS;
const RECENT = () => NOW() - DAY_MS;

const git = (cwd: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    },
  ).trim();

const write = (file: string, text = "x\n") => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

const exists = (target: string) => {
  try {
    NodeFS.lstatSync(target);
    return true;
  } catch {
    return false;
  }
};

/** Every name a staged removal sets aside, anywhere in the folder. */
function stagedLeftovers(folder: string): ReadonlyArray<string> {
  const found: Array<string> = [];
  const visit = (dir: string, depth: number) => {
    let dirents: Array<NodeFS.Dirent>;
    try {
      dirents = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      const target = NodePath.join(dir, dirent.name);
      if (dirent.name.startsWith(".specwithcode-prune-")) found.push(target);
      else if (dirent.isDirectory() && dirent.name !== ".git" && depth < 4)
        visit(target, depth + 1);
    }
  };
  visit(folder, 0);
  return found;
}

/** A linked worktree of the main clone at `<root>/proj/<name>`, on its own branch. */
function worktree(prepare: (path: string) => void = fill, base = root): string {
  counter += 1;
  const name = `wt-${counter}`;
  const path = NodePath.join(base, "proj", name);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  git(main, ["worktree", "add", "--quiet", "-b", name, path]);
  prepare(path);
  return path;
}

/** The usual rebuildable content and the files that must stay. */
function fill(path: string) {
  write(NodePath.join(path, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  write(NodePath.join(path, "packages", "app", "node_modules", "dep", "index.js"));
  write(NodePath.join(path, "dist", "main.js"), "console.log(1);\n");
  write(NodePath.join(path, ".env"), "TOKEN=fixture\n");
  write(NodePath.join(path, "notes.txt"), "draft\n");
}

const free: IdleFolderUse = { blocker: null, chatActivityAt: undefined };

/** Tests set times with utimes, which moves mtime but not ctime: by default they read mtime. */
const mtimeOf = (stat: NodeFS.Stats) => stat.mtimeMs;

/**
 * A context with stubbed readings. `real.clock` keeps the module's own change
 * time (the newer of mtime and ctime), `real.openFiles` its own lsof check.
 */
const context = (
  overrides: Partial<IdleRebuildableContext> = {},
  real: { readonly clock?: boolean; readonly openFiles?: boolean } = {},
): IdleRebuildableContext => ({
  roots: [root],
  scratchRoots: [],
  now: NOW(),
  platform: HostProcessPlatform.defaultValue(),
  usage: () => Promise.resolve(free),
  processCwds: () => Promise.resolve([]),
  ...(real.openFiles === true ? {} : { probeOpenFiles: () => Promise.resolve([]) }),
  ...(real.clock === true ? {} : { changedAt: mtimeOf }),
  ...overrides,
});

const decide = (folder: string, overrides: Partial<IdleRebuildableContext> = {}, base = root) =>
  decideIdleRebuildable({ folder, root: base }, context(overrides), { measure: true });

const prune = (decision: IdleRebuildableDecision, ctx: IdleRebuildableContext) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* pruneIdleRebuildable(decision, ctx, { fs, path });
  }).pipe(Effect.provide(NodeServices.layer));

/** Plans, prunes with the same context, and returns both. */
const planAndPrune = (folder: string, ctx: IdleRebuildableContext = context()) =>
  Effect.gen(function* () {
    const decision = yield* Effect.promise(() =>
      decideIdleRebuildable({ folder, root }, ctx, { measure: true }),
    );
    const result = yield* prune(decision, ctx);
    return { decision, result };
  });

const kept = (decision: IdleRebuildableDecision, reason: string | RegExp) => {
  assert.strictEqual(decision.action, "keep");
  if (typeof reason === "string") assert.strictEqual(decision.reason, reason);
  else assert.match(decision.reason, reason);
  assert.deepStrictEqual(decision.targets, []);
};

const USED_RECENTLY =
  "Used within the last 3 days: a chat, its Git index or HEAD, or a changed file.";

const chat = (overrides: Partial<Parameters<typeof idleFolderUse>[0]["chats"][number]> = {}) => ({
  title: "Chat",
  idle: true,
  activityAt: REAL_NOW() - DAY_MS,
  cleanupPending: false,
  ...overrides,
});

const use = (overrides: Partial<Parameters<typeof idleFolderUse>[0]> = {}) =>
  idleFolderUse({
    chats: [],
    workingSession: false,
    terminalOpen: false,
    holdsProject: false,
    usedElsewhere: false,
    cleanupOff: false,
    ...overrides,
  });

beforeAll(() => {
  if (windows) return;
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "idle-rebuild-")));
  origin = NodePath.join(tmp, "origin.git");
  main = NodePath.join(tmp, "main");
  root = NodePath.join(tmp, "worktrees");
  scratch = NodePath.join(tmp, "scratch");
  NodeFS.mkdirSync(root);
  NodeFS.mkdirSync(scratch);
  git(tmp, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  git(tmp, ["clone", "--quiet", origin, main]);
  write(
    NodePath.join(main, ".gitignore"),
    [
      "node_modules",
      "dist/",
      ".next/",
      ".turbo/",
      ".build/",
      "build/",
      "out/",
      ".cache/",
      "Generated/",
      "*.xcodeproj/",
      ".env",
      "",
    ].join("\n"),
  );
  write(NodePath.join(main, "package.json"), '{ "name": "fixture" }\n');
  write(NodePath.join(main, "packages", "app", "package.json"), '{ "name": "app" }\n');
  write(NodePath.join(main, "readme.md"), "one\n");
  git(main, ["add", "-A"]);
  git(main, ["commit", "--quiet", "-m", "first"]);
  git(main, ["push", "--quiet", "origin", "HEAD:main"]);
});

afterAll(() => {
  if (tmp !== undefined) NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(windows)("idle rebuildable prune", () => {
  it.live(
    "1. an orphan worktree idle past 3 days loses its ignored installs and allowlisted output only",
    () =>
      Effect.gen(function* () {
        const folder = worktree((path) => {
          fill(path);
          write(NodePath.join(path, ".next", "server", "page.js"));
        });
        const ctx = context();
        const [decision] = yield* Effect.promise(() =>
          planIdleRebuildable(ctx, { only: folder, measure: true }),
        );
        assert.isDefined(decision);
        assert.strictEqual(decision!.action, "prune");
        assert.strictEqual(decision!.rule, "orphan-worktree");
        assert.match(decision!.reason, /^Idle for (9|10) days\.$/);
        assert.deepStrictEqual(
          decision!.targets
            .map((target) => [target.kind, target.relative, target.media])
            .toSorted(),
          [
            ["dependencies", "node_modules", undefined],
            ["dependencies", "packages/app/node_modules", undefined],
            ["generated", ".next", "checked"],
            ["generated", "dist", "checked"],
          ],
        );

        const result = yield* prune(decision!, ctx);
        assert.deepStrictEqual(result.skipped, []);
        const rules = result.removed
          .map((removal) => [removal.rule, NodePath.relative(folder, removal.path)])
          .toSorted();
        assert.deepStrictEqual(rules, [
          ["idle-dependencies", "node_modules"],
          ["idle-dependencies", NodePath.join("packages", "app", "node_modules")],
          ["idle-generated-output", ".next"],
          ["idle-generated-output", "dist"],
        ]);
        for (const removal of result.removed) {
          assert.isNumber(removal.apparentBytes);
          assert.isAbove(removal.apparentBytes!, 0);
        }
        for (const gone of ["node_modules", "packages/app/node_modules", "dist", ".next"])
          assert.isFalse(exists(NodePath.join(folder, gone)), gone);
        for (const stays of [
          "package.json",
          "packages/app/package.json",
          "readme.md",
          ".gitignore",
          "notes.txt",
          ".env",
        ])
          assert.isTrue(exists(NodePath.join(folder, stays)), stays);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(folder, ".env"), "utf8"),
          "TOKEN=fixture\n",
        );
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      }),
  );

  it.live(
    "2. build/, out/, .cache/, Generated/ and *.xcodeproj/ are never targets, even when ignored",
    () =>
      Effect.gen(function* () {
        const keptNames = ["build", "out", ".cache", "Generated", "App.xcodeproj"];
        const folder = worktree((path) => {
          fill(path);
          for (const name of keptNames) write(NodePath.join(path, name, "file.txt"));
        });
        const { decision, result } = yield* planAndPrune(folder);
        assert.strictEqual(decision.action, "prune");
        const relatives = decision.targets.map((target) => target.relative);
        for (const name of keptNames) assert.notInclude(relatives, name);
        assert.include(relatives, "dist");
        assert.isFalse(exists(NodePath.join(folder, "dist")));
        assert.isTrue(result.removed.length > 0);
        for (const name of keptNames)
          assert.isTrue(exists(NodePath.join(folder, name, "file.txt")), name);
      }),
  );

  it.live("2b. with only kept-by-name output, the folder has nothing rebuildable", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        write(NodePath.join(path, "build", "shot.txt"));
        write(NodePath.join(path, "out", "result.txt"));
      });
      const decision = yield* Effect.promise(() => decide(folder));
      kept(decision, "Nothing rebuildable in it.");
      assert.strictEqual(decision.rule, "orphan-worktree");
    }),
  );

  it.live("3a. a node_modules with a tracked file stays", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        write(NodePath.join(path, "node_modules", "tracked.js"));
        write(NodePath.join(path, "node_modules", "extra.js"));
        write(NodePath.join(path, "dist", "main.js"));
        git(path, ["add", "-f", "node_modules/tracked.js"]);
        git(path, ["commit", "--quiet", "-m", "vendor"]);
      });
      const { decision, result } = yield* planAndPrune(folder);
      assert.strictEqual(decision.action, "prune");
      assert.deepStrictEqual(
        decision.targets.map((target) => target.relative),
        ["dist"],
      );
      assert.deepStrictEqual(
        result.removed.map((removal) => removal.rule),
        ["idle-generated-output"],
      );
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "tracked.js")));
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "extra.js")));
    }),
  );

  it.live("3b. an untracked node_modules Git does not ignore stays", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        write(NodePath.join(path, ".gitignore"), "dist/\n");
        write(NodePath.join(path, "node_modules", "pkg", "index.js"));
        write(NodePath.join(path, "dist", "main.js"));
      });
      const { decision } = yield* planAndPrune(folder);
      assert.strictEqual(decision.action, "prune");
      assert.deepStrictEqual(
        decision.targets.map((target) => target.relative),
        ["dist"],
      );
      assert.isFalse(exists(NodePath.join(folder, "dist")));
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
    }),
  );

  it.live("4a. a commit within 3 days (reflog) restarts the clock", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        fill(path);
        write(NodePath.join(path, "readme.md"), "two\n");
        git(path, ["commit", "--quiet", "-am", "recent"], {
          GIT_COMMITTER_DATE: `@${Math.floor(RECENT() / 1000)} +0000`,
        });
      });
      const decision = yield* Effect.promise(() => decide(folder));
      kept(decision, USED_RECENTLY);
      assert.isNotNull(decision.lastUsedAt);
      assert.isBelow(Math.abs(decision.lastUsedAt! - RECENT()), 2_000);
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  it.live("4b. HEAD or the index newer than 3 days keeps the folder", () =>
    Effect.gen(function* () {
      for (const file of ["HEAD", "index"]) {
        const folder = worktree((path) => {
          fill(path);
          git(path, ["add", "notes.txt"]);
        });
        const gitDir = git(folder, ["rev-parse", "--absolute-git-dir"]);
        const at = RECENT() / 1000;
        NodeFS.utimesSync(NodePath.join(gitDir, file), at, at);
        const decision = yield* Effect.promise(() => decide(folder));
        kept(decision, USED_RECENTLY);
        const result = yield* prune(decision, context());
        assert.deepStrictEqual(result.removed, []);
        assert.isTrue(exists(NodePath.join(folder, "node_modules")), file);
      }
    }),
  );

  it.live("4c. an untracked, not ignored file edited within 3 days keeps the folder", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const at = RECENT() / 1000;
      NodeFS.utimesSync(NodePath.join(folder, "notes.txt"), at, at);
      const decision = yield* Effect.promise(() => decide(folder));
      kept(decision, USED_RECENTLY);
      assert.isBelow(Math.abs(decision.lastUsedAt! - RECENT()), 2_000);
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  // Each new file is read by itself: an edit inside a new folder does not move the folder's own time.
  it.live("4d. a file edited within 3 days inside a new untracked folder keeps the folder", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        fill(path);
        write(NodePath.join(path, "drafts", "plan.md"), "day one\n");
      });
      const at = RECENT() / 1000;
      NodeFS.utimesSync(NodePath.join(folder, "drafts", "plan.md"), at, at);
      const decision = yield* Effect.promise(() => decide(folder));
      kept(decision, USED_RECENTLY);
    }),
  );

  it.live("4e. an install or a build within 3 days keeps the folder though Git saw nothing", () =>
    Effect.gen(function* () {
      const at = RECENT() / 1000;
      // The package manager rewrote its record in node_modules.
      const installed = worktree((path) => {
        fill(path);
        write(NodePath.join(path, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
      });
      NodeFS.utimesSync(NodePath.join(installed, "node_modules", ".modules.yaml"), at, at);
      kept(yield* Effect.promise(() => decide(installed)), USED_RECENTLY);
      // A nested install folder changed.
      const nested = worktree();
      NodeFS.utimesSync(NodePath.join(nested, "packages", "app", "node_modules"), at, at);
      kept(yield* Effect.promise(() => decide(nested)), USED_RECENTLY);
      // A build wrote into its output folder.
      const built = worktree();
      NodeFS.utimesSync(NodePath.join(built, "dist"), at, at);
      kept(yield* Effect.promise(() => decide(built)), USED_RECENTLY);
      for (const folder of [installed, nested, built])
        assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
    }),
  );

  it.live("4f. a size counts apart what no other name on the disk links to", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        fill(path);
        // As a package store does it: one stored file, linked into the install.
        write(
          NodePath.join(path, "..", `store-${NodePath.basename(path)}`, "big.js"),
          "x".repeat(64_000),
        );
        NodeFS.linkSync(
          NodePath.join(path, "..", `store-${NodePath.basename(path)}`, "big.js"),
          NodePath.join(path, "node_modules", "pkg", "big.js"),
        );
      });
      const [decision] = yield* Effect.promise(() =>
        planIdleRebuildable(context(), { only: folder, measure: true }),
      );
      const install = decision!.targets.find((target) => target.relative === "node_modules")!;
      assert.isAbove(install.apparentBytes!, 64_000 - 1);
      assert.isBelow(install.unsharedBytes!, install.apparentBytes! - 60_000);
      assert.isAbove(install.unsharedBytes!, 0);
    }),
  );

  it.live("10b. an installer, an archive or a spreadsheet keeps a dist folder", () =>
    Effect.gen(function* () {
      for (const name of ["App-1.0.0-arm64.dmg", "export.zip", "report.CSV"]) {
        const folder = worktree((path) => {
          fill(path);
          write(NodePath.join(path, "dist", "release", name));
        });
        const { decision, result } = yield* planAndPrune(folder);
        assert.strictEqual(decision.action, "prune");
        assert.include(result.skipped, "dist: It holds media or test results.");
        assert.isTrue(exists(NodePath.join(folder, "dist", "release", name)), name);
        assert.isFalse(exists(NodePath.join(folder, "node_modules")));
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      }
    }),
  );

  it.live("5a. a running or queued turn keeps the folder", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const busy = use({ chats: [chat({ title: "Fix the build", idle: false })] });
      assert.strictEqual(busy.blocker, "Fix the build is not finished.");
      // The chat records the folder, so without includeChatWorktrees that rule answers first.
      const decision = yield* Effect.promise(() =>
        decide(folder, { usage: () => Promise.resolve(busy) }),
      );
      kept(decision, "The chat worktree pass prunes it.");
      assert.strictEqual(decision.rule, "chat-worktree");
      // A blocker on a folder no chat records (a queued turn read from elsewhere).
      const orphan = yield* Effect.promise(() =>
        decide(folder, {
          usage: () => Promise.resolve({ blocker: busy.blocker, chatActivityAt: undefined }),
        }),
      );
      assert.strictEqual(orphan.rule, "orphan-worktree");
      kept(orphan, "Fix the build is not finished.");
      const withChats = yield* Effect.promise(() =>
        decide(folder, {
          usage: () => Promise.resolve(busy),
          includeChatWorktrees: true,
        }),
      );
      kept(withChats, "Fix the build is not finished.");
      const result = yield* prune(withChats, context());
      assert.deepStrictEqual(result, { removed: [], skipped: ["Fix the build is not finished."] });
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  it.live(
    "5b. a working session, an open terminal, cleanup off and another account each keep it",
    () =>
      Effect.gen(function* () {
        const folder = worktree();
        const cases: ReadonlyArray<[Parameters<typeof use>[0], string]> = [
          [{ workingSession: true }, "An agent session works in it."],
          [{ terminalOpen: true }, "A terminal is open in it."],
          [{ cleanupOff: true }, "Worktree cleanup is off for its project."],
          [{ usedElsewhere: true }, "Another account or another copy of the app uses it."],
          [{ holdsProject: true }, "A project's folder is inside it."],
        ];
        for (const [input, reason] of cases) {
          const reading = use(input);
          assert.strictEqual(reading.blocker, reason);
          assert.isUndefined(reading.chatActivityAt);
          kept(
            yield* Effect.promise(() => decide(folder, { usage: () => Promise.resolve(reading) })),
            reason,
          );
        }
        assert.isTrue(exists(NodePath.join(folder, "node_modules")));
        assert.isTrue(exists(NodePath.join(folder, "dist")));
      }),
  );

  it.live("5c. use that turns busy between plan and prune removes nothing", () =>
    Effect.gen(function* () {
      const busy: IdleFolderUse = { blocker: "Chat is not finished.", chatActivityAt: undefined };
      // Busy when the prune decides again.
      const early = worktree();
      let calls = 0;
      const turnsAtRedecide = context({
        usage: () => Promise.resolve(calls++ === 0 ? free : busy),
      });
      const first = yield* planAndPrune(early, turnsAtRedecide);
      assert.strictEqual(first.decision.action, "prune");
      assert.deepStrictEqual(first.result, { removed: [], skipped: ["Chat is not finished."] });

      // Busy at the check right before anything is set aside.
      const late = worktree();
      let lateCalls = 0;
      const turnsAtStaging = context({
        usage: () => Promise.resolve(lateCalls++ < 2 ? free : busy),
      });
      const second = yield* planAndPrune(late, turnsAtStaging);
      assert.strictEqual(second.decision.action, "prune");
      assert.deepStrictEqual(second.result.removed, []);
      assert.include(second.result.skipped, "Its use changed right before pruning.");
      assert.include(second.result.skipped, "dist: Its use changed right before pruning.");

      for (const folder of [early, late]) {
        for (const stays of ["node_modules", "packages/app/node_modules", "dist"])
          assert.isTrue(exists(NodePath.join(folder, stays)), stays);
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      }
    }),
  );

  it.live("6. a process working inside, or a process list that cannot be read, keeps it", () =>
    Effect.gen(function* () {
      const folder = worktree();
      kept(
        yield* Effect.promise(() =>
          decide(folder, {
            processCwds: () =>
              Promise.resolve(["/elsewhere", NodePath.join(folder, "packages", "app")]),
          }),
        ),
        "A process works in it.",
      );
      kept(
        yield* Effect.promise(() => decide(folder, { processCwds: () => Promise.resolve(null) })),
        "The list of running processes could not be read.",
      );
      // A sibling whose name starts the same is not inside it.
      const sibling = yield* Effect.promise(() =>
        decide(folder, {
          processCwds: () => Promise.resolve([`${folder}-other`]),
        }),
      );
      assert.strictEqual(sibling.action, "prune");
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  it.live("7a. an open file, or holders that cannot be verified, removes nothing", () =>
    Effect.gen(function* () {
      for (const holders of [["held"], null] as const) {
        const folder = worktree();
        const ctx = context({
          probeOpenFiles: (target) =>
            Promise.resolve(
              holders === null ? null : [NodePath.join(target, "node_modules", "pkg", "index.js")],
            ),
        });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        assert.strictEqual(decision.action, "prune");
        assert.deepStrictEqual(result.removed, []);
        assert.include(
          result.skipped,
          "Open-file holders could not be verified, or a process holds a file in it.",
        );
        for (const stays of ["node_modules", "packages/app/node_modules", "dist"])
          assert.isTrue(exists(NodePath.join(folder, stays)), stays);
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      }
    }),
  );

  it.live("7b. holders that appear once a folder is set aside put it back under its own name", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const ctx = context({
        probeOpenFiles: (target) => Promise.resolve(stagedLeftovers(target).length > 0 ? null : []),
      });
      const { decision, result } = yield* planAndPrune(folder, ctx);
      assert.strictEqual(decision.action, "prune");
      assert.deepStrictEqual(result.removed, []);
      assert.include(
        result.skipped,
        "Open-file holders could not be verified, or a process holds a file in it.",
      );
      assert.include(
        result.skipped,
        "dist: Open-file holders could not be verified, or a process holds a file in it.",
      );
      assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
      assert.isTrue(
        exists(NodePath.join(folder, "packages", "app", "node_modules", "dep", "index.js")),
      );
      assert.isTrue(exists(NodePath.join(folder, "dist", "main.js")));
      assert.deepStrictEqual(stagedLeftovers(folder), []);
    }),
  );

  it.live(
    "8a. links out of node_modules are removed as links, links out of generated output keep it",
    () =>
      Effect.gen(function* () {
        const outside = NodePath.join(tmp, `outside-${counter}`);
        write(NodePath.join(outside, "keep.txt"), "precious\n");
        const folder = worktree((path) => {
          fill(path);
          NodeFS.symlinkSync(outside, NodePath.join(path, "node_modules", "linked"));
          NodeFS.symlinkSync(
            NodePath.relative(NodePath.join(path, "node_modules", "pkg"), outside),
            NodePath.join(path, "node_modules", "pkg", "relative-out"),
          );
          NodeFS.symlinkSync(outside, NodePath.join(path, "dist", "escape"));
        });
        const { decision, result } = yield* planAndPrune(folder);
        assert.strictEqual(decision.action, "prune");
        // The dependency walk does not follow links, and removing the folder removes the link only.
        assert.isFalse(exists(NodePath.join(folder, "node_modules")));
        assert.isFalse(exists(NodePath.join(folder, "packages", "app", "node_modules")));
        // The generated-output walk refuses any link that leaves the folder.
        assert.isTrue(NodeFS.lstatSync(NodePath.join(folder, "dist", "escape")).isSymbolicLink());
        assert.include(
          result.skipped,
          "dist: It holds a repository, a secret, a protected folder or a link out, or its walk ran out.",
        );
        assert.notInclude(
          result.removed.map((removal) => removal.rule),
          "idle-generated-output",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8"),
          "precious\n",
        );
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      }),
  );

  it.live("8b. a node_modules that is itself a link is not followed and its target stays", () =>
    Effect.gen(function* () {
      const target = NodePath.join(tmp, `shared-store-${counter}`);
      write(NodePath.join(target, "pkg", "index.js"), "shared\n");
      const folder = worktree((path) => {
        NodeFS.symlinkSync(target, NodePath.join(path, "node_modules"));
        write(NodePath.join(path, "packages", "app", "node_modules", "dep", "index.js"));
        write(NodePath.join(path, "dist", "main.js"));
      });
      const { decision, result } = yield* planAndPrune(folder);
      assert.strictEqual(decision.action, "prune");
      assert.include(
        decision.targets.map((t) => t.relative),
        "node_modules",
      );
      assert.include(
        result.skipped,
        "A node_modules folder is a link, on another volume or outside the worktree.",
      );
      assert.isTrue(NodeFS.lstatSync(NodePath.join(folder, "node_modules")).isSymbolicLink());
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(target, "pkg", "index.js"), "utf8"),
        "shared\n",
      );
      // The whole member's installs are skipped, fail closed; generated output still goes.
      assert.isTrue(exists(NodePath.join(folder, "packages", "app", "node_modules")));
      assert.isFalse(exists(NodePath.join(folder, "dist")));
      assert.deepStrictEqual(stagedLeftovers(folder), []);
    }),
  );

  describe("9. a folder without .git that holds repositories", () => {
    const chatFolder = (prepare: (repository: string) => void = () => {}) => {
      counter += 1;
      const folder = NodePath.join(root, "proj", `chat-${counter}`);
      const repository = NodePath.join(folder, "repo-one");
      NodeFS.mkdirSync(folder, { recursive: true });
      git(folder, ["clone", "--quiet", origin, repository]);
      write(NodePath.join(repository, "node_modules", "pkg", "index.js"));
      write(NodePath.join(repository, "dist", "main.js"));
      write(NodePath.join(folder, "node_modules", "loose", "index.js"));
      write(NodePath.join(folder, "package.json"), '{ "name": "loose" }\n');
      prepare(repository);
      return { folder, repository };
    };
    const recorded = (): IdleFolderUse => ({ blocker: null, chatActivityAt: REAL_NOW() - DAY_MS });

    it.live("is kept when no chat records it", () =>
      Effect.gen(function* () {
        const { folder } = chatFolder();
        const decision = yield* Effect.promise(() => decide(folder));
        assert.strictEqual(decision.rule, "folder-without-git");
        kept(decision, "No chat records it, so it is only offered in Reclaim.");
      }),
    );

    it.live("keeps everything when a repository has unpushed commits, changes or a stash", () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<[(repository: string) => void, string]> = [
          [
            (repository) => {
              write(NodePath.join(repository, "readme.md"), "local\n");
              git(repository, ["commit", "--quiet", "-am", "local"]);
            },
            "has commits on no remote",
          ],
          [
            (repository) => write(NodePath.join(repository, "readme.md"), "edited\n"),
            "has changes that are not committed",
          ],
          [
            (repository) => {
              write(NodePath.join(repository, "readme.md"), "stashed\n");
              git(repository, ["stash", "push", "--quiet", "-m", "fixture"]);
            },
            "has a stash",
          ],
          [
            // HEAD is on the pushed branch; the work is on another local branch.
            (repository) => {
              git(repository, ["checkout", "--quiet", "-b", "feat/wip"]);
              write(NodePath.join(repository, "readme.md"), "wip\n");
              git(repository, ["commit", "--quiet", "-am", "wip"]);
              git(repository, ["checkout", "--quiet", "main"]);
            },
            "has commits on no remote",
          ],
          [
            (repository) => {
              git(repository, ["checkout", "--quiet", "--detach"]);
              write(NodePath.join(repository, "readme.md"), "detached\n");
              git(repository, ["commit", "--quiet", "-am", "detached"]);
            },
            "has commits on no remote",
          ],
          [(repository) => git(repository, ["remote", "remove", "origin"]), "has no remote"],
        ];
        for (const [prepare, why] of cases) {
          const { folder, repository } = chatFolder(prepare);
          const ctx = context({ usage: () => Promise.resolve(recorded()) });
          const decision = yield* Effect.promise(() =>
            decideIdleRebuildable({ folder, root }, ctx),
          );
          assert.strictEqual(decision.rule, "folder-without-git");
          kept(decision, `A repository in it, repo-one, ${why}.`);
          const result = yield* prune(decision, ctx);
          assert.deepStrictEqual(result.removed, []);
          assert.isTrue(exists(NodePath.join(repository, "node_modules")), why);
          assert.isTrue(exists(NodePath.join(folder, "node_modules")), why);
          assert.isTrue(exists(NodePath.join(repository, "dist")), why);
        }
      }),
    );

    it.live("all clean and pushed: only node_modules go, generated output stays", () =>
      Effect.gen(function* () {
        const { folder, repository } = chatFolder();
        const ctx = context({ usage: () => Promise.resolve(recorded()) });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        assert.strictEqual(decision.rule, "folder-without-git");
        assert.strictEqual(decision.action, "prune");
        assert.deepStrictEqual(
          decision.targets.map((target) => [target.kind, target.path]).toSorted(),
          [
            ["dependencies", NodePath.join(folder, "node_modules")],
            ["dependencies", NodePath.join(repository, "node_modules")],
          ],
        );
        assert.deepStrictEqual(
          result.removed.map((removal) => removal.rule),
          ["idle-dependencies", "idle-dependencies"],
        );
        assert.isFalse(exists(NodePath.join(repository, "node_modules")));
        assert.isFalse(exists(NodePath.join(folder, "node_modules")));
        assert.isTrue(exists(NodePath.join(repository, "dist", "main.js")));
        assert.isTrue(exists(NodePath.join(repository, "readme.md")));
      }),
    );

    it.live("keeps everything when a repository lies deeper than the walk goes", () =>
      Effect.gen(function* () {
        const { folder, repository } = chatFolder();
        const deep = NodePath.join(folder, "a", "b", "c", "d", "e", "deep");
        git(folder, ["clone", "--quiet", origin, deep]);
        write(NodePath.join(deep, "readme.md"), "unsaved\n");
        const ctx = context({ usage: () => Promise.resolve(recorded()) });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        kept(decision, "It is too large to check, or part of it could not be read.");
        assert.deepStrictEqual(result.removed, []);
        assert.isTrue(exists(NodePath.join(repository, "node_modules")));
        assert.isTrue(exists(NodePath.join(folder, "node_modules")));
      }),
    );

    it.live("an edit in a subfolder outside any repository keeps it", () =>
      Effect.gen(function* () {
        const { folder, repository } = chatFolder();
        const plan = NodePath.join(folder, "notes", "drafts", "plan.md");
        write(plan, "day two\n");
        const at = RECENT() / 1000;
        NodeFS.utimesSync(plan, at, at);
        const ctx = context({ usage: () => Promise.resolve(recorded()) });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        kept(decision, USED_RECENTLY);
        assert.isBelow(Math.abs(decision.lastUsedAt! - RECENT()), 2_000);
        assert.deepStrictEqual(result.removed, []);
        assert.isTrue(exists(NodePath.join(repository, "node_modules")));
        assert.isTrue(exists(NodePath.join(folder, "node_modules")));
      }),
    );

    it.live("a loose node_modules with no manifest or lockfile beside it is no target", () =>
      Effect.gen(function* () {
        const { folder, repository } = chatFolder();
        NodeFS.rmSync(NodePath.join(folder, "package.json"));
        const ctx = context({ usage: () => Promise.resolve(recorded()) });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        assert.strictEqual(decision.action, "prune");
        assert.deepStrictEqual(
          decision.targets.map((target) => target.path),
          [NodePath.join(repository, "node_modules")],
        );
        assert.deepStrictEqual(
          result.removed.map((removal) => removal.path),
          [NodePath.join(repository, "node_modules")],
        );
        assert.isTrue(exists(NodePath.join(folder, "node_modules", "loose", "index.js")));

        // A lockfile alone is enough.
        const locked = chatFolder();
        NodeFS.rmSync(NodePath.join(locked.folder, "package.json"));
        write(NodePath.join(locked.folder, "yarn.lock"), "# yarn lockfile v1\n");
        const lockedDecision = yield* Effect.promise(() =>
          decideIdleRebuildable({ folder: locked.folder, root }, ctx),
        );
        assert.include(
          lockedDecision.targets.map((target) => target.path),
          NodePath.join(locked.folder, "node_modules"),
        );
      }),
    );

    it.live("a change whose ctime is recent keeps it with the default clock", () =>
      Effect.gen(function* () {
        counter += 1;
        const folder = NodePath.join(root, "proj", `restored-${counter}`);
        const files = [
          NodePath.join(folder, "package.json"),
          NodePath.join(folder, "node_modules", "pkg", "index.js"),
        ];
        for (const file of files) write(file);
        // As a restored backup looks: every mtime ten days old, the ctimes of today.
        const old = (REAL_NOW() - 10 * DAY_MS) / 1000;
        for (const entry of [
          ...files,
          NodePath.join(folder, "node_modules", "pkg"),
          NodePath.join(folder, "node_modules"),
          folder,
        ])
          NodeFS.utimesSync(entry, old, old);
        const overrides: Partial<IdleRebuildableContext> = {
          now: REAL_NOW() + 60_000,
          usage: () => Promise.resolve({ blocker: null, chatActivityAt: old * 1000 }),
        };
        // Read by mtime alone, it looks idle.
        const byMtime = yield* Effect.promise(() =>
          decideIdleRebuildable({ folder, root }, context(overrides)),
        );
        assert.strictEqual(byMtime.rule, "folder-without-git");
        assert.strictEqual(byMtime.action, "prune");
        const ctx = context(overrides, { clock: true });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        kept(decision, USED_RECENTLY);
        assert.deepStrictEqual(result.removed, []);
        assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
      }),
    );
  });

  it.live("16. output rebuilt in place, or an install refreshed inside, keeps the folder", () =>
    Effect.gen(function* () {
      const at = RECENT() / 1000;
      const cases: ReadonlyArray<[string, (path: string) => void]> = [
        // A build that rewrote a file in dist moves no folder time.
        ["dist/main.js", () => {}],
        // A package reinstalled in place.
        ["node_modules/pkg", () => {}],
        // A pnpm store entry rewritten.
        [
          "node_modules/.pnpm/dep@1.0.0",
          (path) => write(NodePath.join(path, "node_modules", ".pnpm", "dep@1.0.0", "x.js")),
        ],
      ];
      for (const [recent, prepare] of cases) {
        const folder = worktree((path) => {
          fill(path);
          prepare(path);
        });
        const touched = NodePath.join(folder, ...recent.split("/"));
        NodeFS.utimesSync(touched, at, at);
        const parent = NodeFS.statSync(NodePath.dirname(touched));
        assert.isBelow(parent.mtimeMs, RECENT() - DAY_MS, recent);
        const { decision, result } = yield* planAndPrune(folder);
        kept(decision, USED_RECENTLY);
        assert.deepStrictEqual(result.removed, [], recent);
        assert.isTrue(exists(NodePath.join(folder, "dist", "main.js")), recent);
        assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")), recent);
      }
    }),
  );

  it.live("18. rebuildableTargetsLastChangedAt reads inside targets and fails closed", () =>
    Effect.gen(function* () {
      const base = NodePath.join(tmp, `targets-${counter++}`);
      const dist = NodePath.join(base, "dist");
      const install = NodePath.join(base, "node_modules");
      write(NodePath.join(dist, "assets", "deep", "main.js"));
      write(NodePath.join(install, "pkg", "index.js"));
      const old = (REAL_NOW() - 10 * DAY_MS) / 1000;
      for (const entry of [
        NodePath.join(dist, "assets", "deep", "main.js"),
        NodePath.join(dist, "assets", "deep"),
        NodePath.join(dist, "assets"),
        dist,
        NodePath.join(install, "pkg", "index.js"),
        NodePath.join(install, "pkg"),
        install,
      ])
        NodeFS.utimesSync(entry, old, old);
      const newerThan = REAL_NOW() - 3 * DAY_MS;
      const read = (targets: Parameters<typeof rebuildableTargetsLastChangedAt>[0]) =>
        Effect.promise(() =>
          rebuildableTargetsLastChangedAt(targets, { newerThan, changedAt: mtimeOf }),
        );
      assert.strictEqual(yield* read([]), 0);
      const both = [
        { path: dist, kind: "generated" as const },
        { path: install, kind: "dependencies" as const },
      ];
      assert.closeTo((yield* read(both))!, old * 1000, 1);
      // A file deep in generated output counts.
      const recent = REAL_NOW() / 1000;
      NodeFS.utimesSync(NodePath.join(dist, "assets", "deep", "main.js"), recent, recent);
      assert.closeTo((yield* read(both))!, recent * 1000, 1);
      // Found a recent change first: what comes after is not read.
      assert.closeTo(
        (yield* read([...both, { path: NodePath.join(base, "missing"), kind: "generated" }]))!,
        recent * 1000,
        1,
      );
      // A target that cannot be read is no reading.
      NodeFS.utimesSync(NodePath.join(dist, "assets", "deep", "main.js"), old, old);
      assert.isNull(
        yield* read([...both, { path: NodePath.join(base, "missing"), kind: "dependencies" }]),
      );
      // A package rewritten inside an install counts; a file deeper in it is not read.
      NodeFS.utimesSync(NodePath.join(install, "pkg", "index.js"), recent, recent);
      assert.closeTo((yield* read(both))!, old * 1000, 1);
      NodeFS.utimesSync(NodePath.join(install, "pkg"), recent, recent);
      assert.closeTo((yield* read(both))!, recent * 1000, 1);
    }),
  );

  it.live("17. a file a process holds open in node_modules, found by lsof, keeps it", () =>
    Effect.gen(function* () {
      const folder = worktree((path) =>
        write(NodePath.join(path, "node_modules", "pkg", "index.js"), "module.exports = 1;\n"),
      );
      const held = NodePath.join(folder, "node_modules", "pkg", "index.js");
      const fd = NodeFS.openSync(held, "a");
      const holder = NodeChildProcess.spawn("sleep", ["60"], { stdio: ["ignore", fd, "ignore"] });
      NodeFS.closeSync(fd);
      try {
        const holders = yield* Effect.promise(() =>
          openFilesUnder(folder, HostProcessPlatform.defaultValue()),
        );
        assert.include(holders ?? [], `sleep (pid ${holder.pid})`);
        const ctx = context({}, { openFiles: true });
        const { decision, result } = yield* planAndPrune(folder, ctx);
        assert.strictEqual(decision.action, "prune");
        assert.deepStrictEqual(result.removed, []);
        assert.include(
          result.skipped,
          "Open-file holders could not be verified, or a process holds a file in it.",
        );
        assert.isTrue(exists(held));
        assert.deepStrictEqual(stagedLeftovers(folder), []);
      } finally {
        holder.kill();
      }
    }),
  );

  it.live("10. media keeps a checked generated folder; a sibling without media still goes", () =>
    Effect.gen(function* () {
      const folder = worktree((path) => {
        write(NodePath.join(path, ".next", "screens", "shot.png"));
        write(NodePath.join(path, ".turbo", "cache.bin"));
        // A `dist` may hold a render somebody made: media keeps it too.
        write(NodePath.join(path, "dist", "clip.mp4"));
        write(NodePath.join(path, "packages", "app", "dist", "index.js"));
        // A Swift build folder is filled by the build alone.
        write(NodePath.join(path, ".build", "debug", "icon.png"));
      });
      const { decision, result } = yield* planAndPrune(folder);
      assert.strictEqual(decision.action, "prune");
      assert.include(result.skipped, ".next: It holds media or test results.");
      assert.include(result.skipped, "dist: It holds media or test results.");
      assert.isTrue(exists(NodePath.join(folder, ".next", "screens", "shot.png")));
      assert.isTrue(exists(NodePath.join(folder, "dist", "clip.mp4")));
      assert.isFalse(exists(NodePath.join(folder, ".turbo")));
      assert.isFalse(exists(NodePath.join(folder, "packages", "app", "dist")));
      assert.isFalse(exists(NodePath.join(folder, ".build")));
      assert.deepStrictEqual(
        result.removed.map((removal) => NodePath.basename(removal.path)).toSorted(),
        [".build", ".turbo", "dist"],
      );
      assert.deepStrictEqual(stagedLeftovers(folder), []);
    }),
  );

  it.live("11. a folder on another volume than its root is kept", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const decision = yield* Effect.promise(() =>
        decide(folder, {
          deviceOf: (path) => Promise.resolve(path === folder ? 2n : 1n),
        }),
      );
      kept(decision, "It is on another volume than its worktree folder.");
      kept(
        yield* Effect.promise(() => decide(folder, { deviceOf: () => Promise.resolve(null) })),
        "It is on another volume than its worktree folder.",
      );
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  it.live(
    "12. a secret or a nested repository inside node_modules keeps every install, restored",
    () =>
      Effect.gen(function* () {
        const preparations: ReadonlyArray<(path: string) => void> = [
          (path) => write(NodePath.join(path, "node_modules", "pkg", ".env"), "TOKEN=1\n"),
          (path) =>
            write(NodePath.join(path, "node_modules", "pkg", ".npmrc"), "//r/:_authToken=1\n"),
          (path) => {
            write(
              NodePath.join(path, "node_modules", "dep", ".git", "HEAD"),
              "ref: refs/heads/main\n",
            );
            NodeFS.mkdirSync(NodePath.join(path, "node_modules", "dep", ".git", "objects"));
          },
        ];
        for (const prepare of preparations) {
          const folder = worktree((path) => {
            fill(path);
            prepare(path);
          });
          const { decision, result } = yield* planAndPrune(folder);
          assert.strictEqual(decision.action, "prune");
          assert.include(
            result.skipped,
            "A node_modules folder holds a repository or a secret, or its walk ran out.",
          );
          assert.deepStrictEqual(
            result.removed.map((removal) => removal.rule),
            ["idle-generated-output"],
          );
          assert.isTrue(exists(NodePath.join(folder, "node_modules", "pkg", "index.js")));
          assert.isTrue(
            exists(NodePath.join(folder, "packages", "app", "node_modules", "dep", "index.js")),
          );
          assert.deepStrictEqual(stagedLeftovers(folder), []);
        }
      }),
  );

  it.live("13. a worktree a chat records is left to the chat worktree pass unless asked", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const recorded = (): Promise<IdleFolderUse> =>
        Promise.resolve(use({ chats: [chat({ activityAt: REAL_NOW() - DAY_MS })] }));
      const decision = yield* Effect.promise(() => decide(folder, { usage: recorded }));
      assert.strictEqual(decision.rule, "chat-worktree");
      kept(decision, "The chat worktree pass prunes it.");
      assert.deepStrictEqual(yield* prune(decision, context({ usage: recorded })), {
        removed: [],
        skipped: ["The chat worktree pass prunes it."],
      });
      assert.isTrue(exists(NodePath.join(folder, "node_modules")));

      const ctx = context({ usage: recorded, includeChatWorktrees: true });
      const { decision: included, result } = yield* planAndPrune(folder, ctx);
      assert.strictEqual(included.rule, "chat-worktree");
      assert.strictEqual(included.action, "prune");
      assert.strictEqual(result.removed.length, 3);
      assert.isFalse(exists(NodePath.join(folder, "node_modules")));
    }),
  );

  it.live("14. in a scratch root only linked worktrees are candidates", () =>
    Effect.gen(function* () {
      const dated = NodePath.join(scratch, "2026-12-28-task");
      NodeFS.mkdirSync(dated, { recursive: true });
      const linked = NodePath.join(dated, "app");
      git(main, ["worktree", "add", "--quiet", "-b", "scratch-wt", linked]);
      fill(linked);
      const direct = NodePath.join(scratch, "direct-wt");
      git(main, ["worktree", "add", "--quiet", "-b", "scratch-direct", direct]);
      fill(direct);
      const clone = NodePath.join(dated, "clone");
      git(dated, ["clone", "--quiet", origin, clone]);
      fill(clone);
      const plain = NodePath.join(scratch, "plain");
      write(NodePath.join(plain, "node_modules", "pkg", "index.js"));
      const plainNested = NodePath.join(dated, "plain-nested");
      write(NodePath.join(plainNested, "node_modules", "pkg", "index.js"));

      const ctx = context({ roots: [], scratchRoots: [scratch] });
      const decisions = yield* Effect.promise(() => planIdleRebuildable(ctx));
      assert.deepStrictEqual(
        decisions.map((decision) => decision.folder).toSorted(),
        [linked, direct].toSorted(),
      );
      for (const decision of decisions) {
        assert.strictEqual(decision.rule, "scratch-worktree");
        assert.strictEqual(decision.action, "prune");
        assert.isTrue(decision.candidate.scratch);
      }
      const result = yield* prune(
        decisions.find((d) => d.folder === linked)!,
        ctx,
      );
      assert.strictEqual(result.removed.length, 3);
      assert.isFalse(exists(NodePath.join(linked, "node_modules")));
      assert.isTrue(exists(NodePath.join(clone, "node_modules")));
      assert.isTrue(exists(NodePath.join(plain, "node_modules")));
      assert.isTrue(exists(NodePath.join(plainNested, "node_modules")));
    }),
  );

  it.live(
    "15a. gitActivityAt has no reading for an unreadable Git folder or a reflog it cannot parse",
    () =>
      Effect.gen(function* () {
        const dir = NodePath.join(tmp, `gitdir-${counter++}`);
        assert.isNull(yield* Effect.promise(() => gitActivityAt(NodePath.join(dir, "missing"))));

        write(NodePath.join(dir, "HEAD"), "ref: refs/heads/main\n");
        const headStat = NodeFS.statSync(NodePath.join(dir, "HEAD"));
        // By default a change is the newer of mtime and ctime.
        const headAt = Math.max(headStat.mtimeMs, headStat.ctimeMs);
        // No index and no reflog: HEAD alone.
        assert.strictEqual(yield* Effect.promise(() => gitActivityAt(dir)), headAt);
        // An expired (empty) reflog is no reading but no failure either.
        write(NodePath.join(dir, "logs", "HEAD"), "");
        assert.strictEqual(yield* Effect.promise(() => gitActivityAt(dir)), headAt);
        write(NodePath.join(dir, "logs", "HEAD"), "this is not a reflog line\n");
        assert.isNull(yield* Effect.promise(() => gitActivityAt(dir)));
        const entryAt = RECENT();
        write(
          NodePath.join(dir, "logs", "HEAD"),
          `${"0".repeat(40)} ${"1".repeat(40)} Fixture <f@example.com> ${Math.floor(entryAt / 1000)} +0000\tcommit: x\n`,
        );
        assert.strictEqual(
          yield* Effect.promise(() => gitActivityAt(dir)),
          Math.floor(entryAt / 1000) * 1000,
        );

        if (process.getuid?.() !== 0) {
          const locked = NodePath.join(tmp, `gitdir-locked-${counter++}`);
          write(NodePath.join(locked, "HEAD"), "ref: refs/heads/main\n");
          NodeFS.chmodSync(locked, 0o000);
          try {
            assert.isNull(yield* Effect.promise(() => gitActivityAt(locked)));
          } finally {
            NodeFS.chmodSync(locked, 0o755);
          }
          // An index that exists but cannot be read is no reading either: stat of a
          // file in an unsearchable folder fails with EACCES, not ENOENT.
        }
      }),
  );

  it("15b. idleFolderUse orders its blockers and reads chat activity fail closed", () => {
    const everything = {
      cleanupOff: true,
      usedElsewhere: true,
      holdsProject: true,
      terminalOpen: true,
      workingSession: true,
      chats: [chat({ cleanupPending: true, idle: false })],
    };
    const order = [
      ["cleanupOff", "Worktree cleanup is off for its project."],
      ["usedElsewhere", "Another account or another copy of the app uses it."],
      ["holdsProject", "A project's folder is inside it."],
      ["terminalOpen", "A terminal is open in it."],
      ["workingSession", "An agent session works in it."],
    ] as const;
    const input: Parameters<typeof use>[0] = { ...everything };
    for (const [flag, reason] of order) {
      assert.strictEqual(use(input).blocker, reason);
      Object.assign(input, { [flag]: false });
    }
    assert.strictEqual(use(input).blocker, "Its deleted chat's cleanup has not finished.");
    assert.strictEqual(
      use({ chats: [chat({ idle: false, title: null })] }).blocker,
      "A chat using it is not finished.",
    );
    assert.deepStrictEqual(use(), { blocker: null, chatActivityAt: undefined });
    assert.deepStrictEqual(use({ chats: [chat({ activityAt: 5 }), chat({ activityAt: 9 })] }), {
      blocker: null,
      chatActivityAt: 9,
    });
    assert.strictEqual(
      use({ chats: [chat({ activityAt: 5 }), chat({ activityAt: null })] }).chatActivityAt,
      null,
    );
    // The activity reading travels with a blocker too.
    assert.deepStrictEqual(use({ terminalOpen: true, chats: [chat({ activityAt: 7 })] }), {
      blocker: "A terminal is open in it.",
      chatActivityAt: 7,
    });
  });

  it.live("15c. a recorded chat with unknown activity keeps the folder", () =>
    Effect.gen(function* () {
      const folder = worktree();
      const unknown = use({ chats: [chat({ activityAt: null })] });
      kept(
        yield* Effect.promise(() =>
          decide(folder, { usage: () => Promise.resolve(unknown), includeChatWorktrees: true }),
        ),
        "When it was last used is unknown.",
      );
    }),
  );

  it.live("15d. nested repositories, loose installs, sizes and repository readings", () =>
    Effect.gen(function* () {
      const folder = NodePath.join(tmp, `nested-${counter++}`);
      write(NodePath.join(folder, "a", ".git", "HEAD"));
      write(NodePath.join(folder, "b", "c", ".git"), "gitdir: /nowhere\n");
      write(NodePath.join(folder, "node_modules", "x.js"));
      write(NodePath.join(folder, "package.json"), "{}\n");
      write(NodePath.join(folder, "d", "node_modules", "y.js"));
      write(NodePath.join(folder, "d", "pnpm-lock.yaml"), "lockfileVersion: 9\n");
      // Only a manifest or a lockfile beside it makes a node_modules an install.
      write(NodePath.join(folder, "e", "node_modules", "z.js"));
      write(NodePath.join(folder, "e", "notes.txt"));
      // A repository four folders down is still found.
      write(NodePath.join(folder, "f", "g", "h", "i", ".git", "HEAD"));
      const found = yield* Effect.promise(() => findNestedRepositories(folder));
      assert.isTrue(found.complete);
      assert.deepStrictEqual(found.repositories, [
        NodePath.join(folder, "a"),
        NodePath.join(folder, "b", "c"),
        NodePath.join(folder, "f", "g", "h", "i"),
      ]);
      assert.deepStrictEqual(found.looseInstalls, [
        NodePath.join(folder, "d", "node_modules"),
        NodePath.join(folder, "node_modules"),
      ]);
      // A folder deeper than the walk goes leaves the folder unknown.
      const deep = NodePath.join(tmp, `deep-${counter++}`);
      write(NodePath.join(deep, "a", "b", "c", "d", "e", "repo", ".git", "HEAD"));
      const deepFound = yield* Effect.promise(() => findNestedRepositories(deep));
      assert.isFalse(deepFound.complete);
      assert.deepStrictEqual(deepFound.repositories, []);
      assert.isFalse(
        (yield* Effect.promise(() => findNestedRepositories(NodePath.join(folder, "missing"))))
          .complete,
      );

      const sized = NodePath.join(tmp, `sized-${counter++}`);
      write(NodePath.join(sized, "one.bin"), "a".repeat(10_000));
      NodeFS.linkSync(NodePath.join(sized, "one.bin"), NodePath.join(sized, "two.bin"));
      const single = yield* Effect.promise(() => apparentBytes(NodePath.join(sized)));
      NodeFS.rmSync(NodePath.join(sized, "two.bin"));
      // A hard link is counted once.
      assert.strictEqual(yield* Effect.promise(() => apparentBytes(sized)), single);
      assert.isNull(yield* Effect.promise(() => apparentBytes(NodePath.join(sized, "missing"))));

      assert.isNull(
        yield* Effect.promise(() =>
          repositoriesLastUsedAt([{ path: folder, gitDir: null }], { changedFiles: false }),
        ),
      );
      const gitDir = git(main, ["rev-parse", "--absolute-git-dir"]);
      const reading = yield* Effect.promise(() =>
        repositoriesLastUsedAt([{ path: main, gitDir }], {
          changedFiles: true,
        }),
      );
      assert.isNumber(reading);
      assert.isAbove(reading!, 0);
    }),
  );

  it.live("keeps a folder reached through a link, and a repository of its own", () =>
    Effect.gen(function* () {
      const real = worktree();
      const link = NodePath.join(root, "proj", `link-${counter++}`);
      NodeFS.symlinkSync(real, link);
      kept(
        yield* Effect.promise(() => decide(link)),
        "It is reached through a symbolic link, or could not be read.",
      );
      const own = NodePath.join(root, "proj", `own-${counter++}`);
      git(tmp, ["clone", "--quiet", origin, own]);
      fill(own);
      kept(
        yield* Effect.promise(() => decide(own)),
        "It is a repository of its own, not a linked worktree.",
      );
      assert.isTrue(exists(NodePath.join(own, "node_modules")));
    }),
  );
});
