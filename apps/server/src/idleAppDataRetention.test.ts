// @effect-diagnostics nodeBuiltinImport:off globalDate:off - builds a data folder with real repositories in a temp dir and dates it against the wall clock.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import {
  heavyCheckPaths,
  releaseHeavyCheckLock,
  tryAcquireHeavyCheckLock,
} from "./cli/heavyCheckLock.ts";
import * as ServerConfig from "./config.ts";
import { inspectScratchFolder } from "./homeUsage/scratchOffers.ts";
import {
  hasFileOpen,
  type IdleAppDataContext,
  type IdleAppDataDecision,
  planIdleAppData,
  removeIdleAppData,
} from "./idleAppDataRetention.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

const DAY = 86_400_000;
/** Everything the test writes is two months old at this time, unless it sets a time itself. */
const NOW = Date.now() + 60 * DAY;

let root: string;
let home: string;
let seed: string;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const touch = (path: string, atMs: number) => NodeFS.utimesSync(path, atMs / 1000, atMs / 1000);

const write = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
  return path;
};

const context = (over: Partial<IdleAppDataContext> = {}): IdleAppDataContext => ({
  home,
  now: NOW,
  processCwds: [],
  processCommandLines: async () => [],
  openFilesIn: async () => false,
  foldCase: false,
  heavyCheckPaths: heavyCheckPaths(NodePath.join(root, "locks")),
  changedAt: (stat) => stat.mtimeMs,
  inspectFolder: async () => ({ reasons: [], detail: "" }),
  ...over,
});

const decisionFor = (decisions: ReadonlyArray<IdleAppDataDecision>, path: string) => {
  const found = decisions.find((decision) => decision.path === path);
  assert.isDefined(found, `no decision for ${path}`);
  return found!;
};

/** A checks copy as `checks copy` makes it: cloned from the seed, detached at its HEAD. */
function checksCopy(name = "widgets"): string {
  const copy = NodePath.join(home, "verify", name);
  NodeFS.mkdirSync(NodePath.dirname(copy), { recursive: true });
  git(
    NodePath.dirname(copy),
    "clone",
    "--quiet",
    "--no-checkout",
    "--origin",
    "source",
    seed,
    copy,
  );
  git(copy, "checkout", "--quiet", "--detach", "HEAD");
  return copy;
}

beforeEach(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "idle-data-")));
  home = NodePath.join(root, "home");
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  seed = NodePath.join(root, "seed");
  NodeFS.mkdirSync(seed);
  git(seed, "init", "--quiet", "--initial-branch=main");
  write(NodePath.join(seed, "README.md"), "seed\n");
  write(NodePath.join(seed, ".gitignore"), "node_modules/\n.env.local\n");
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "seed");
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("checks copies", () => {
  it("removes an idle copy under the heavy-check lock and measures it first", async () => {
    const copy = checksCopy();
    write(NodePath.join(copy, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    const plan = await planIdleAppData(context());
    assert.strictEqual(decisionFor(plan, copy).action, "remove");

    const removal = await removeIdleAppData(decisionFor(plan, copy), context());
    assert.isNotNull(removal);
    assert.strictEqual(removal!.rule, "checks-copy");
    assert.isTrue((removal!.apparentBytes ?? 0) > 0);
    assert.isFalse(NodeFS.existsSync(copy));
    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(home, "verify")), []);
    // The lock is released again.
    assert.isFalse(NodeFS.existsSync(context().heavyCheckPaths.lockFile));
  });

  it("removes a copy whose detached commit is on no remote ref but reachable in its source", async () => {
    const copy = checksCopy();
    write(NodePath.join(seed, "two.txt"), "two\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "two");
    const two = git(seed, "rev-parse", "HEAD");
    // `checks copy` fetches a commit by hash, which updates no remote-tracking ref.
    git(copy, "fetch", "--quiet", "source", two);
    git(copy, "checkout", "--quiet", "--detach", two);
    assert.strictEqual(decisionFor(await planIdleAppData(context()), copy).action, "remove");

    NodeFS.rmSync(seed, { recursive: true, force: true });
    const gone = decisionFor(await planIdleAppData(context()), copy);
    assert.deepInclude(gone, { action: "keep" });
    assert.include(gone.reason, "commits on no remote");
  });

  it("keeps a copy whose repository has no Git remote configured", async () => {
    const copy = checksCopy();
    git(copy, "remote", "remove", "source");
    assert.strictEqual(git(copy, "remote"), "");
    const decision = decisionFor(await planIdleAppData(context()), copy);
    assert.deepInclude(decision, {
      action: "keep",
      reason: "has commits on no remote",
    });
    assert.isNull(await removeIdleAppData({ ...decision, action: "remove" }, context()));
    assert.isTrue(NodeFS.existsSync(NodePath.join(copy, ".git")));
  });

  it("keeps a copy that holds work, is used, or cannot be proven idle", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly arrange: (copy: string) => Partial<IdleAppDataContext> | void;
      readonly reason: RegExp;
    }> = [
      {
        name: "uncommitted",
        arrange: (copy) => void write(NodePath.join(copy, "README.md"), "changed\n"),
        reason: /uncommitted or untracked/,
      },
      {
        name: "unpushed",
        arrange: (copy) => {
          write(NodePath.join(copy, "local.txt"), "mine\n");
          git(copy, "add", "-A");
          git(copy, "commit", "--quiet", "-m", "made in the copy");
        },
        reason: /^the reflog records work made in the copy \(commit: made in the copy\)$/,
      },
      {
        name: "reflog-only",
        // The commit is no longer at HEAD: only the reflog still knows it.
        arrange: (copy) => {
          const start = git(copy, "rev-parse", "HEAD");
          write(NodePath.join(copy, "local.txt"), "mine\n");
          git(copy, "add", "-A");
          git(copy, "commit", "--quiet", "-m", "made in the copy");
          git(copy, "checkout", "--quiet", "--detach", start);
        },
        reason: /^the reflog records work made in the copy \(commit: made in the copy\)$/,
      },
      {
        name: "unpushed-without-reflog",
        arrange: (copy) => {
          write(NodePath.join(copy, "local.txt"), "mine\n");
          git(copy, "add", "-A");
          git(copy, "commit", "--quiet", "-m", "made in the copy");
          git(copy, "reflog", "expire", "--expire=now", "--all");
        },
        reason: /^has commits on no remote or in its source's branches$/,
      },
      {
        name: "untracked",
        arrange: (copy) => void write(NodePath.join(copy, "draft.md"), "new\n"),
        reason: /^uncommitted or untracked files \(1\)$/,
      },
      {
        name: "stash",
        arrange: (copy) => {
          write(NodePath.join(copy, "README.md"), "changed\n");
          git(copy, "stash", "push", "--quiet", "--include-untracked");
        },
        reason: /^has a stash$/,
      },
      {
        name: "secret",
        arrange: (copy) => void write(NodePath.join(copy, ".env.local"), "TOKEN=1\n"),
        reason: /secret or evidence/,
      },
      {
        name: "borrowed",
        arrange: (copy) => {
          const other = checksCopy("borrower");
          write(
            NodePath.join(other, ".git", "objects", "info", "alternates"),
            `${NodePath.join(copy, ".git", "objects")}\n`,
          );
        },
        reason: /borrower borrows its objects/,
      },
      {
        name: "recently-used",
        arrange: (copy) =>
          void write(
            NodePath.join(copy, ".git", "specwithcode-verify-used.json"),
            JSON.stringify({ usedAtMs: NOW - DAY }),
          ),
        reason: /used 1 d ago/,
      },
      {
        name: "process",
        arrange: (copy) => ({ processCwds: [NodePath.join(copy, "src")] }),
        reason: /a process is working in/,
      },
      {
        name: "open-file",
        arrange: (copy) => ({ openFilesIn: async (folder) => folder === copy }),
        reason: /a process has a file open in it/,
      },
      {
        name: "thread",
        arrange: (copy) => ({ livePaths: [{ paths: [copy], owner: "thread t-1" }] }),
        reason: /in use by thread t-1/,
      },
      {
        name: "processes-unknown",
        arrange: () => ({ processCwds: null }),
        reason: /cannot list running processes/,
      },
      {
        name: "other-volume",
        arrange: (copy) => ({
          deviceOf: (path) => (path === copy ? 2n : 1n),
        }),
        reason: /another volume/,
      },
      {
        name: "another-instance",
        arrange: () => void write(NodePath.join(home, "dev", "statev2.sqlite"), ""),
        reason: /another instance/,
      },
    ];
    for (const entry of cases) {
      const copy = checksCopy(entry.name);
      const over = entry.arrange(copy) ?? {};
      const decision = decisionFor(await planIdleAppData(context(over)), copy);
      assert.strictEqual(decision.action, "keep", entry.name);
      assert.match(decision.reason, entry.reason, entry.name);
      // Removal decides again and keeps it too, even when handed a "remove".
      const removal = await removeIdleAppData({ ...decision, action: "remove" }, context(over));
      assert.isNull(removal, entry.name);
      assert.isTrue(NodeFS.existsSync(NodePath.join(copy, ".git")), entry.name);
      NodeFS.rmSync(NodePath.join(home, "dev"), { recursive: true, force: true });
      NodeFS.rmSync(NodePath.join(home, "verify"), { recursive: true, force: true });
    }
  });

  it("keeps every copy while another caller holds the heavy-check lock", async () => {
    const copy = checksCopy();
    const paths = context().heavyCheckPaths;
    const held = tryAcquireHeavyCheckLock({ paths, label: "test", command: ["test"], cwd: root });
    assert.isNotNull(held);
    try {
      const decision = decisionFor(await planIdleAppData(context()), copy);
      assert.deepInclude(decision, { action: "keep", reason: "heavy-check gate is held" });
      assert.isNull(await removeIdleAppData({ ...decision, action: "remove" }, context()));
      assert.isTrue(NodeFS.existsSync(copy));
    } finally {
      releaseHeavyCheckLock(paths, held!.id);
    }
  });

  it("never removes through a symbolic link", async () => {
    const real = checksCopy();
    const outside = NodePath.join(root, "outside");
    NodeFS.renameSync(real, outside);
    NodeFS.symlinkSync(outside, real);
    const removal = await removeIdleAppData(
      { rule: "checks-copy", path: real, action: "remove", reason: "forged", apparentBytes: null },
      context(),
    );
    assert.isNull(removal);
    assert.isTrue(NodeFS.existsSync(NodePath.join(outside, ".git")));
  });
});

describe("tool versions", () => {
  const codex = () => NodePath.join(home, "tools", "codex");
  const version = (name: string) => {
    write(NodePath.join(codex(), name, "bin", "codex"), "#!/bin/sh\n");
    return NodePath.join(codex(), name);
  };

  beforeEach(() => {
    write(NodePath.join(codex(), "active.json"), JSON.stringify({ version: "0.2.0" }));
    NodeFS.mkdirSync(NodePath.join(home, "commands"));
    NodeFS.symlinkSync(
      NodePath.join(codex(), "0.2.0", "bin", "codex"),
      NodePath.join(home, "commands", "codex"),
    );
  });

  it("removes an old version and keeps the current one", async () => {
    const old = version("0.1.0");
    const current = version("0.2.0");
    const plan = await planIdleAppData(context());
    assert.strictEqual(decisionFor(plan, current).reason, "the current version");
    assert.strictEqual(decisionFor(plan, old).action, "remove");
    const removal = await removeIdleAppData(decisionFor(plan, old), context());
    assert.deepInclude(removal, { rule: "tool-version", path: old });
    assert.isFalse(NodeFS.existsSync(old));
    assert.isTrue(NodeFS.existsSync(current));
  });

  it("keeps old versions a process runs, a command links to, or when the current one is unknown", async () => {
    const old = version("0.1.0");
    version("0.2.0");
    const running = context({
      processCommandLines: async () => [`${NodePath.join(old, "bin", "codex")} app-server`],
    });
    assert.deepInclude(decisionFor(await planIdleAppData(running), old), {
      action: "keep",
      reason: "a running process uses it",
    });

    assert.match(
      decisionFor(await planIdleAppData(context({ processCwds: [NodePath.join(old, "bin")] })), old)
        .reason,
      /a process is working in/,
    );
    const holding = context({ openFilesIn: async (folder) => folder === old });
    assert.match(decisionFor(await planIdleAppData(holding), old).reason, /file open in it/);
    assert.isNull(
      await removeIdleAppData({ ...decisionFor(await planIdleAppData(context()), old) }, holding),
    );
    assert.isTrue(NodeFS.existsSync(old));

    NodeFS.symlinkSync(NodePath.join(old, "bin", "codex"), NodePath.join(home, "commands", "old"));
    assert.match(decisionFor(await planIdleAppData(context()), old).reason, /points into it/);
    NodeFS.unlinkSync(NodePath.join(home, "commands", "old"));

    NodeFS.unlinkSync(NodePath.join(codex(), "active.json"));
    assert.deepInclude(decisionFor(await planIdleAppData(context()), old), {
      action: "keep",
      reason: "the current version is unknown",
    });
  });
});

describe("update downloads", () => {
  const cache = () => NodePath.join(home, "backups", "desktop-app-updates");

  it("removes an old download and leaves names it does not know", async () => {
    const zip = write(NodePath.join(cache(), "Persi-1.2.3-arm64.zip"), "zip");
    const other = write(NodePath.join(cache(), "notes.txt"), "mine");
    const folder = NodePath.join(cache(), "kept");
    NodeFS.mkdirSync(folder);
    const plan = await planIdleAppData(context());
    assert.strictEqual(decisionFor(plan, zip).action, "remove");
    assert.isUndefined(
      plan.find((decision) => decision.path === other || decision.path === folder),
    );
    assert.deepInclude(await removeIdleAppData(decisionFor(plan, zip), context()), {
      rule: "update-download",
      path: zip,
    });
    assert.isFalse(NodeFS.existsSync(zip));
    assert.isTrue(NodeFS.existsSync(other) && NodeFS.existsSync(folder));
  });

  it("keeps a download a process holds open, found by the default open-file check", async () => {
    const zip = write(NodePath.join(cache(), "Persi-1.2.3-arm64.zip"), "zip");
    const fd = NodeFS.openSync(zip, "a");
    const holder = NodeChildProcess.spawn("sleep", ["60"], { stdio: ["ignore", fd, "ignore"] });
    NodeFS.closeSync(fd);
    try {
      assert.isTrue(await hasFileOpen(zip));
      const plan = await planIdleAppData(context());
      assert.isNull(await removeIdleAppData(decisionFor(plan, zip), context()));
      assert.isTrue(NodeFS.existsSync(zip));
    } finally {
      holder.kill();
    }
  });

  it("keeps every download while an update holds the lock or a download is fresh", async () => {
    const zip = write(NodePath.join(cache(), "Persi-1.2.3-arm64.zip"), "zip");
    write(NodePath.join(cache(), ".lock", "pid"), `${process.pid}\nstarted\n`);
    assert.deepInclude(decisionFor(await planIdleAppData(context()), zip), {
      action: "keep",
      reason: `an update runs (pid ${process.pid})`,
    });
    NodeFS.rmSync(NodePath.join(cache(), ".lock", "pid"));
    // The update script makes the lock folder before it writes its pid.
    assert.deepInclude(decisionFor(await planIdleAppData(context()), zip), {
      action: "keep",
      reason: "an update holds the lock or is starting",
    });
    NodeFS.rmSync(NodePath.join(cache(), ".lock"), { recursive: true });

    touch(write(NodePath.join(cache(), "Persi-1.2.4-arm64.zip.part"), "pa"), NOW - 60_000);
    assert.deepInclude(decisionFor(await planIdleAppData(context()), zip), {
      action: "keep",
      reason: "a download changed within a day",
    });
  });

  it("never removes a download that is a symbolic link", async () => {
    const outside = write(NodePath.join(root, "outside.zip"), "zip");
    NodeFS.mkdirSync(cache(), { recursive: true });
    const link = NodePath.join(cache(), "Persi-1.2.5-arm64.zip");
    NodeFS.symlinkSync(outside, link);
    assert.deepInclude(decisionFor(await planIdleAppData(context()), link), {
      action: "keep",
      reason: "a symbolic link",
    });
    const forged: IdleAppDataDecision = {
      rule: "update-download",
      path: link,
      action: "remove",
      reason: "forged",
      apparentBytes: null,
    };
    assert.isNull(await removeIdleAppData(forged, context()));
    assert.isTrue(NodeFS.existsSync(outside) && NodeFS.lstatSync(link).isSymbolicLink());
  });
});

describe("leftover review folders", () => {
  const testLayer = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-idle-data-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  it.live(
    "removes an idle folder of rebuildable folders only, and keeps notes, media or recent changes",
    () =>
      Effect.gen(function* () {
        // The real scratch inspection, as the storage sweep passes it.
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const runPromise = yield* FiberSet.makeRuntimePromise<Layer.Success<typeof testLayer>>();
        const inspectFolder = (folder: string) => runPromise(inspectScratchFolder(driver, folder));
        const plain = NodePath.join(home, "review-1.AbCd");
        write(NodePath.join(plain, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
        const notes = NodePath.join(home, "review-6.UvWx");
        write(NodePath.join(notes, "notes.md"), "draft\n");
        const media = NodePath.join(home, "review-2.EfGh");
        write(NodePath.join(media, "shot.png"), "png");
        const recent = NodePath.join(home, "review-3.IjKl");
        touch(write(NodePath.join(recent, "notes.md"), "draft\n"), NOW - DAY);
        const plan = yield* Effect.promise(() => planIdleAppData(context({ inspectFolder })));
        assert.strictEqual(decisionFor(plan, plain).action, "remove");
        assert.deepInclude(decisionFor(plan, notes), {
          action: "keep",
          reason: "holds files that may be the only copy and stays: holds notes.md",
        });
        assert.deepInclude(decisionFor(plan, media), { action: "keep" });
        assert.include(decisionFor(plan, media).reason, "media");
        assert.notInclude(decisionFor(plan, media).reason, "offered");
        assert.match(decisionFor(plan, recent).reason, /inside the 7 d idle period/);

        const removal = yield* Effect.promise(() =>
          removeIdleAppData(decisionFor(plan, plain), context({ inspectFolder })),
        );
        assert.deepInclude(removal, { rule: "temp-folder", path: plain });
        assert.isFalse(NodeFS.existsSync(plain));
        assert.isTrue(NodeFS.existsSync(media) && NodeFS.existsSync(recent));
        assert.isTrue(NodeFS.existsSync(NodePath.join(notes, "notes.md")));
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it("keeps a 10-day-old folder with a report and source, even when told to remove it", async () => {
    const at = NOW - 10 * DAY;
    const folder = NodePath.join(home, "review-7.YzAb");
    touch(write(NodePath.join(folder, "report.md"), "# Review\n"), at);
    touch(write(NodePath.join(folder, "review.test.tsx"), "it('works', () => {});\n"), at);
    touch(folder, at);
    const decision = decisionFor(await planIdleAppData(context()), folder);
    assert.deepInclude(decision, { rule: "temp-folder", action: "keep" });
    assert.match(decision.reason, /^holds files that may be the only copy and stays: holds /);
    assert.notInclude(decision.reason, "offered");

    const forged: IdleAppDataDecision = { ...decision, action: "remove", reason: "forged" };
    assert.isNull(await removeIdleAppData(forged, context()));
    assert.deepStrictEqual(NodeFS.readdirSync(folder).toSorted(), ["report.md", "review.test.tsx"]);
  });

  it("removes a 10-day-old folder holding only an install and an empty folder", async () => {
    const at = NOW - 10 * DAY;
    const folder = NodePath.join(home, "review-8.CdEf");
    const dep = write(NodePath.join(folder, "node_modules", "dep", "index.js"), "1;\n");
    const empty = NodePath.join(folder, "out", "empty");
    NodeFS.mkdirSync(empty, { recursive: true });
    for (const path of [
      dep,
      NodePath.dirname(dep),
      NodePath.join(folder, "node_modules"),
      empty,
      NodePath.dirname(empty),
      folder,
    ])
      touch(path, at);
    const decision = decisionFor(await planIdleAppData(context()), folder);
    assert.deepInclude(decision, { rule: "temp-folder", action: "remove" });
    assert.deepInclude(await removeIdleAppData(decision, context()), {
      rule: "temp-folder",
      path: folder,
    });
    assert.isFalse(NodeFS.existsSync(folder));
  });

  it("keeps notes inside cache and build output folders, and removes only installs", async () => {
    const kept: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ["review-cache", [".cache/report.md"]],
      ["review-output", [".output/notes.md"]],
      ["review-venv", [".venv/notes.md"]],
      ["review-pycache", ["__pycache__/findings.md"]],
      ["review-dist", ["dist/report.md", "dist/.tsbuildinfo"]],
      ["review-build", ["build/notes.md", "build/CMakeCache.txt"]],
      ["review-dd", ["DerivedData/report.md"]],
      // pip puts editable checkouts in `src`, so this environment is walked.
      ["review-pip", [".venv/pyvenv.cfg", ".venv/src/pkg/.git/HEAD"]],
    ];
    const removed: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ["review-nm", ["node_modules/dep/index.js"]],
      ["review-store", [".pnpm-store/v3/files/00/abc"]],
      ["review-env", [".venv/pyvenv.cfg", ".venv/lib/site.py", "venv/pyvenv.cfg"]],
    ];
    for (const [name, files] of [...kept, ...removed])
      for (const file of files) write(NodePath.join(home, name, file), "x\n");
    const plan = await planIdleAppData(context());
    for (const [name, files] of kept) {
      const folder = NodePath.join(home, name);
      const decision = decisionFor(plan, folder);
      assert.strictEqual(decision.action, "keep", name);
      assert.match(decision.reason, /^holds files that may be the only copy and stays: holds /);
      assert.isNull(await removeIdleAppData({ ...decision, action: "remove" }, context()));
      for (const file of files) assert.isTrue(NodeFS.existsSync(NodePath.join(folder, file)), file);
    }
    for (const [name] of removed) {
      const folder = NodePath.join(home, name);
      const decision = decisionFor(plan, folder);
      assert.strictEqual(decision.action, "remove", name);
      assert.isNotNull(await removeIdleAppData(decision, context()));
      assert.isFalse(NodeFS.existsSync(folder), name);
    }
  });

  it("puts a folder back when a file appears in it after it is set aside", async () => {
    const folder = NodePath.join(home, "review-11.OpQr");
    write(NodePath.join(folder, "node_modules", "dep", "index.js"), "1;\n");
    const decision = decisionFor(await planIdleAppData(context()), folder);
    assert.strictEqual(decision.action, "remove");
    // An agent writes its report while the folder is measured and renamed.
    const late = context({
      openFilesIn: async (path) => {
        if (path !== folder) write(NodePath.join(path, "report.md"), "# Review\n");
        return false;
      },
    });
    assert.isNull(await removeIdleAppData(decision, late));
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(folder, "report.md"), "utf8"),
      "# Review\n",
    );
    assert.deepStrictEqual(
      NodeFS.readdirSync(home).filter((name) => name.includes("retire")),
      [],
    );
  });

  it("keeps a folder holding one file of unknown kind or a link inside", async () => {
    const unknown = NodePath.join(home, "review-9.GhIj");
    write(NodePath.join(unknown, "deep", "blob.bin"), "?");
    const linked = NodePath.join(home, "review-10.KlMn");
    NodeFS.mkdirSync(linked);
    NodeFS.symlinkSync(NodePath.join(root, "elsewhere"), NodePath.join(linked, "pointer"));
    const plan = await planIdleAppData(context());
    assert.deepInclude(decisionFor(plan, unknown), {
      action: "keep",
      reason: `holds files that may be the only copy and stays: holds ${NodePath.join("deep", "blob.bin")}`,
    });
    assert.deepInclude(decisionFor(plan, linked), {
      action: "keep",
      reason: "holds files that may be the only copy and stays: holds a symbolic link (pointer)",
    });
    for (const folder of [unknown, linked])
      assert.isNull(
        await removeIdleAppData({ ...decisionFor(plan, folder), action: "remove" }, context()),
      );
    assert.isTrue(NodeFS.existsSync(NodePath.join(unknown, "deep", "blob.bin")));
    assert.isTrue(NodeFS.lstatSync(NodePath.join(linked, "pointer")).isSymbolicLink());
  });

  it("keeps a folder in use, not inspected, or reached through a symbolic link", async () => {
    const folder = NodePath.join(home, "review-4.MnOp");
    write(NodePath.join(folder, "notes.md"), "draft\n");
    const { inspectFolder: _, ...uninspected } = context();
    const cases: ReadonlyArray<readonly [IdleAppDataContext, RegExp]> = [
      [context({ processCwds: [folder] }), /a process is working in/],
      [context({ openFilesIn: async (path) => path === folder }), /file open in it/],
      [uninspected, /its contents were not inspected/],
      [context({ inspectFolder: async () => null }), /could not be inspected/],
    ];
    for (const [over, reason] of cases) {
      const decision = decisionFor(await planIdleAppData(over), folder);
      assert.match(decision.reason, reason);
      assert.isNull(await removeIdleAppData({ ...decision, action: "remove" }, over));
      assert.isTrue(NodeFS.existsSync(folder));
    }

    const outside = NodePath.join(root, "outside-review");
    write(NodePath.join(outside, "notes.md"), "draft\n");
    const link = NodePath.join(home, "review-5.QrSt");
    NodeFS.symlinkSync(outside, link);
    assert.isUndefined((await planIdleAppData(context())).find((d) => d.path === link));
    const forged: IdleAppDataDecision = {
      rule: "temp-folder",
      path: link,
      action: "remove",
      reason: "forged",
      apparentBytes: null,
    };
    assert.isNull(await removeIdleAppData(forged, context()));
    assert.isTrue(NodeFS.existsSync(NodePath.join(outside, "notes.md")));
  });
});
