// @effect-diagnostics nodeBuiltinImport:off globalDate:off - real clones of a local bare origin and real file times.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { type CloneSweepContext, normalizeRemoteUrl } from "./mergedCloneSweep.ts";
import { pruneMachineScratchInstalls } from "./storageCleanup.ts";

const DAY_MS = 24 * 60 * 60_000;

let root: string;
let origin: string;
let scratch: string;
let counter = 0;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

/** Dates every entry under `path`, the folder itself too: tests can set mtimes but not ctimes. */
function ageTree(path: string, ms = 2 * DAY_MS) {
  const at = (Date.now() - ms) / 1000;
  const stat = NodeFS.lstatSync(path);
  if (stat.isDirectory())
    for (const name of NodeFS.readdirSync(path)) ageTree(NodePath.join(path, name), ms);
  NodeFS.lutimesSync(path, at, at);
}

/** A clean clone in a machine scratch folder with an idle pnpm install. */
function cloneWithInstall(): string {
  counter += 1;
  const dated = NodePath.join(scratch, `2026-11-0${counter}-review`);
  const clone = NodePath.join(dated, "repo");
  NodeFS.mkdirSync(dated, { recursive: true });
  git(dated, "clone", "--quiet", origin, clone);
  const modules = NodePath.join(clone, "node_modules");
  NodeFS.mkdirSync(NodePath.join(modules, "left-pad"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(modules, "left-pad", "index.js"), "module.exports = 1\n");
  NodeFS.writeFileSync(NodePath.join(modules, ".modules.yaml"), "layoutVersion: 5\n");
  ageTree(dated);
  return clone;
}

const context = (): CloneSweepContext => ({
  registeredRemotes: new Set([normalizeRemoteUrl(origin)]),
  livePaths: [],
  processCwds: [],
  now: Date.now(),
  foldCase: false,
  openFilesIn: () => Promise.resolve(false),
  changedAt: (stat) => stat.mtimeMs,
});

/** Runs the pass with `removeIdleRebuildable` answering each read from `enabled` in turn. */
const run = (enabled: ReadonlyArray<boolean>) =>
  Effect.gen(function* () {
    const reads = [...enabled];
    const recorded: Array<string> = [];
    const applied = yield* pruneMachineScratchInstalls({
      roots: [scratch],
      find: { sourceTreeNames: [], excludeRoots: [], foldCase: false },
      context: context(),
      enabled: Effect.sync(() => (reads.length > 1 ? reads.shift()! : reads[0]!)),
      canApply: Effect.succeed(true),
      readContext: Effect.sync(context),
      record: (removed) => Effect.sync(() => recorded.push(...removed)),
    });
    return { applied, recorded };
  });

beforeAll(() => {
  root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "machine-scratch-")),
  );
  origin = NodePath.join(root, "origin.git");
  scratch = NodePath.join(root, "m5", "scratch");
  NodeFS.mkdirSync(scratch, { recursive: true });
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  const seed = NodePath.join(root, "seed");
  git(root, "clone", "--quiet", origin, seed);
  NodeFS.writeFileSync(NodePath.join(seed, "package.json"), JSON.stringify({ name: "widgets" }));
  NodeFS.writeFileSync(NodePath.join(seed, ".gitignore"), "node_modules/\n");
  NodeFS.writeFileSync(NodePath.join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "first");
  git(seed, "push", "--quiet", "origin", "HEAD:main");
});

afterAll(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("installs in clones in a machine scratch folder", () => {
  it.live("removes nothing while idle rebuildable removal is off", () =>
    Effect.gen(function* () {
      const clone = cloneWithInstall();
      const { applied, recorded } = yield* run([false]);
      assert.isTrue(applied);
      assert.deepStrictEqual(recorded, []);
      assert.isTrue(NodeFS.existsSync(NodePath.join(clone, "node_modules", "left-pad")));
      NodeFS.rmSync(NodePath.dirname(clone), { recursive: true, force: true });
    }),
  );

  it.live("reads the setting again before a removal and stops once it is off", () =>
    Effect.gen(function* () {
      const clone = cloneWithInstall();
      const { recorded } = yield* run([true, false]);
      assert.deepStrictEqual(recorded, []);
      assert.isTrue(NodeFS.existsSync(NodePath.join(clone, "node_modules", "left-pad")));
      NodeFS.rmSync(NodePath.dirname(clone), { recursive: true, force: true });
    }),
  );

  it.live("removes the idle install and keeps the clone while it is on", () =>
    Effect.gen(function* () {
      const clone = cloneWithInstall();
      const { applied, recorded } = yield* run([true]);
      assert.isTrue(applied);
      assert.deepStrictEqual(recorded, [NodePath.join(clone, "node_modules")]);
      assert.isFalse(NodeFS.existsSync(NodePath.join(clone, "node_modules")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(clone, "package.json")));
      NodeFS.rmSync(NodePath.dirname(clone), { recursive: true, force: true });
    }),
  );
});
