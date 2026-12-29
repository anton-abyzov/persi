// @effect-diagnostics nodeBuiltinImport:off - builds real scratch folders and repositories in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerSettings } from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as EffectVitest from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeHomeUsageGuard } from "./guard.ts";
import {
  inspectScratchFolder,
  inspectScratchFolderForRemoval,
  scratchOwnFilesNow,
  removeOfferedScratch,
  SCRATCH_OFFERS_FILE,
  writeScratchOffers,
} from "./scratchOffers.ts";

const temps: Array<string> = [];
afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

const testLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-scratch-offers-" })),
  Layer.provideMerge(NodeServices.layer),
);

const settings = { storageCleanup: { homeSizeWarningGb: null, scratchAfterDays: 14 } };

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
    ].concat(args),
    { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  );

let stamps = 0;
/** The newest change time the file system gives a file written in `dir` now. */
const changeStamp = (dir: string): number => {
  const probe = NodePath.join(dir, "clock-probe");
  NodeFS.writeFileSync(probe, String((stamps += 1)));
  const stat = NodeFS.lstatSync(probe, { bigint: true });
  return Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);
};

/**
 * `<tmp>/.specwithcode/desk/scratch` holding one old folder per case, and a
 * seed repository outside it that the clones treat as their remote.
 */
function scratchFolder() {
  const user = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "offers-")));
  temps.push(user);
  const baseDir = NodePath.join(user, ".specwithcode", "desk");
  const stateDir = NodePath.join(baseDir, "userdata");
  const scratch = NodePath.join(baseDir, "scratch");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.mkdirSync(scratch);
  const dir = (name: string) => {
    const target = NodePath.join(scratch, name);
    NodeFS.mkdirSync(target);
    return target;
  };
  const seed = NodePath.join(user, "seed");
  NodeFS.mkdirSync(seed);
  git(seed, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(seed, "README.md"), "seed\n");
  NodeFS.writeFileSync(NodePath.join(seed, ".gitignore"), "node_modules/\n.env.local\n");
  git(seed, "add", "README.md", ".gitignore");
  git(seed, "commit", "-q", "-m", "seed");
  const clone = (name: string) => {
    git(scratch, "clone", "-q", seed, name);
    return NodePath.join(scratch, name);
  };

  NodeFS.writeFileSync(NodePath.join(dir("plain"), "run.log"), "x");
  // Rebuildable folders hide what they hold: media in node_modules is no reason.
  const pushed = clone("pushed");
  NodeFS.mkdirSync(NodePath.join(pushed, "node_modules", "pkg"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(pushed, "node_modules", "pkg", "logo.png"), "x");
  NodeFS.writeFileSync(NodePath.join(dir("shots"), "Screen.PNG"), "x");
  const big = NodePath.join(dir("big"), "dump.dat");
  NodeFS.closeSync(NodeFS.openSync(big, "w"));
  NodeFS.truncateSync(big, 600e6);
  const dirty = dir("dirty");
  git(dirty, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(dirty, "notes.md"), "draft");
  const unpushed = clone("unpushed");
  NodeFS.writeFileSync(NodePath.join(unpushed, "README.md"), "local\n");
  git(unpushed, "commit", "-q", "-am", "local only");
  const stashed = clone("stashed");
  NodeFS.writeFileSync(NodePath.join(stashed, "README.md"), "stashed\n");
  git(stashed, "stash", "-q");
  NodeFS.writeFileSync(NodePath.join(dir("broken"), ".git"), "gitdir: /nonexistent/repo\n");
  dir("empty");
  // A `.git` file that is not a linked worktree owns its stash.
  git(
    scratch,
    "clone",
    "-q",
    "--separate-git-dir",
    NodePath.join(user, "apart.git"),
    seed,
    "apart",
  );
  NodeFS.writeFileSync(NodePath.join(scratch, "apart", "README.md"), "stashed\n");
  git(NodePath.join(scratch, "apart"), "stash", "-q");
  NodeFS.writeFileSync(NodePath.join(dir("report"), "review.PDF"), "x");
  NodeFS.writeFileSync(NodePath.join(dir("snapshot"), "statev2.sqlite"), "x");
  // A clean clone whose only remote is a bare repository beside it: both go together.
  const paired = dir("paired");
  git(paired, "clone", "-q", "--bare", seed, "remote.git");
  git(paired, "clone", "-q", "remote.git", "main");
  // A partial clone's `git remote -v` lines end in its filter, `(fetch) [blob:none]`.
  git(paired, "clone", "-q", "--filter=blob:none", `file://${paired}/remote.git`, "partial");
  // A clean, pushed clone whose linked worktree elsewhere holds a detached commit.
  const shared = clone("shared");
  git(shared, "worktree", "add", "-q", "--detach", NodePath.join(user, "elsewhere"));
  git(NodePath.join(user, "elsewhere"), "commit", "-q", "--allow-empty", "-m", "detached");
  // Clean and pushed, but holding an ignored secret or a change Git is told to skip.
  NodeFS.writeFileSync(NodePath.join(clone("secret"), ".env.local"), "KEY=1\n");
  const hidden = clone("hidden");
  git(hidden, "update-index", "--assume-unchanged", "README.md");
  NodeFS.writeFileSync(NodePath.join(hidden, "README.md"), "edited\n");
  // The walk reads ages from ctime too, which tests cannot set back: judge from
  // three weeks after the fixture was built instead.
  const later = NodeFS.statSync(scratch).ctimeMs + 21 * DAY;
  return { user, baseDir, stateDir, scratch, later };
}

const build = (
  folder: ReturnType<typeof scratchFolder>,
  owned: ReadonlySet<string>,
  /** Runs as the lease on a path is taken: a turn that started there first. */
  onLease: (path: string) => void = () => undefined,
) =>
  makeHomeUsageGuard({
    baseDir: folder.baseDir,
    stateDir: folder.stateDir,
    worktreesDir: NodePath.join(folder.baseDir, "worktrees"),
    logsDir: NodePath.join(folder.stateDir, "logs"),
    foldCase: false,
    userHome: folder.user,
    publish: () => Effect.void,
    processCwds: Effect.succeed([]),
    isOwned: (path) => Effect.sync(() => owned.has(NodePath.basename(path))),
    anotherInstance: Effect.succeed(null),
    guardRemoval: (path, effect) => Effect.sync(() => onLease(path)).pipe(Effect.andThen(effect)),
  });

const reasonsByName = (stateDir: string) => {
  const state = JSON.parse(
    NodeFS.readFileSync(NodePath.join(stateDir, SCRATCH_OFFERS_FILE), "utf8"),
  ) as { offers: Array<{ path: string; reasons: Array<string> }> };
  return Object.fromEntries(
    state.offers.map((offer) => [NodePath.basename(offer.path), offer.reasons]),
  );
};

describe("scratch offers", () => {
  EffectVitest.it.effect(
    "removes empty and fully pushed old folders and offers the rest with their reason",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const guard = yield* build(folder, new Set());
        yield* guard.run(settings as unknown as ServerSettings, folder.later);
        expect(NodeFS.readdirSync(folder.scratch).toSorted()).toEqual([
          "apart",
          "big",
          "broken",
          "dirty",
          "hidden",
          "paired",
          "plain",
          "report",
          "secret",
          "shared",
          "shots",
          "snapshot",
          "stashed",
          "unpushed",
        ]);
        expect(reasonsByName(folder.stateDir)).toEqual({
          // A log outside any repository may be the only copy.
          plain: ["own-files"],
          shots: ["media"],
          big: ["large"],
          dirty: ["git-work"],
          unpushed: ["git-work"],
          stashed: ["git-work"],
          broken: ["check-failed"],
          apart: ["git-work"],
          report: ["media"],
          snapshot: ["media"],
          paired: ["git-work"],
          shared: ["git-work"],
          secret: ["git-work"],
          hidden: ["git-work"],
        });
        const { offers } = yield* guard.scratchOffers;
        expect(offers).toHaveLength(14);
        const detail = (name: string) =>
          offers.find((offer) => NodePath.basename(offer.path) === name)?.detail;
        expect(detail("paired")).toContain("remote.git: a bare repository");
        expect(detail("paired")).toContain("main: its remote origin is in the scratch folder");
        expect(detail("paired")).toContain("partial: its remote origin is in the scratch folder");
        expect(detail("shared")).toContain("has worktrees elsewhere");
        expect(detail("secret")).toContain(".env.local");
        expect(detail("hidden")).toContain("README.md");
        expect(detail("plain")).toContain("such as run.log");
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "removes an offered folder only by its listed path and when nothing owns it",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const owned = new Set<string>();
        const guard = yield* build(folder, owned);
        yield* guard.run(settings as unknown as ServerSettings, folder.later);
        yield* TestClock.setTime(folder.later);
        const shots = NodePath.join(folder.scratch, "shots");
        const dirty = NodePath.join(folder.scratch, "dirty");

        const unlisted = yield* guard.removeOffered(NodePath.join(folder.scratch, "plain-x"));
        expect(unlisted).toMatchObject({ removed: false, reason: "it is not offered" });
        // Only direct children of the scratch folder go, even when the file lists more.
        const offersPath = NodePath.join(folder.stateDir, SCRATCH_OFFERS_FILE);
        const state = JSON.parse(NodeFS.readFileSync(offersPath, "utf8"));
        state.offers.push({ ...state.offers[0], path: folder.stateDir });
        NodeFS.writeFileSync(offersPath, JSON.stringify(state));
        const outside = yield* guard.removeOffered(folder.stateDir);
        expect(outside).toMatchObject({
          removed: false,
          reason: "it is not directly in the scratch folder",
        });
        expect(NodeFS.existsSync(folder.stateDir)).toBe(true);

        owned.add("shots");
        const taken = yield* guard.removeOffered(shots);
        expect(taken).toMatchObject({
          removed: false,
          reason: "a thread, session, terminal or project uses it",
        });
        expect(NodeFS.existsSync(shots)).toBe(true);

        const result = yield* guard.removeOffered(dirty);
        expect(result.removed).toBe(true);
        expect(NodeFS.existsSync(dirty)).toBe(false);
        expect(Object.keys(reasonsByName(folder.stateDir))).not.toContain("dirty");
        expect(Object.keys(reasonsByName(folder.stateDir))).toContain("shots");
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "keeps an offered folder a turn took while the removal waited for its lease",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const owned = new Set<string>();
        const leased: Array<string> = [];
        const guard = yield* build(folder, owned, (path) => {
          leased.push(path);
          // The turn start recorded its thread, then held the lease first.
          if (NodePath.basename(path) === "dirty") owned.add("dirty");
        });
        yield* guard.run(settings as unknown as ServerSettings, folder.later);
        yield* TestClock.setTime(folder.later);
        const dirty = NodePath.join(folder.scratch, "dirty");
        const result = yield* guard.removeOffered(dirty);
        expect(result).toMatchObject({
          removed: false,
          reason: "a thread, session, terminal or project uses it",
        });
        expect(NodeFS.existsSync(dirty)).toBe(true);
        expect(leased).toContain(dirty);
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "measures an offered folder before its lease and holds the lease only for the last checks and the removal",
    () =>
      Effect.gen(function* () {
        const user = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "offer-")),
        );
        temps.push(user);
        const scratch = NodePath.join(user, "scratch");
        const stateDir = NodePath.join(user, "state");
        const big = NodePath.join(scratch, "big");
        NodeFS.mkdirSync(big, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true });
        const now = Date.UTC(2026, 11, 10);
        const newestMs = now - 30 * DAY;
        yield* writeScratchOffers(stateDir, {
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          offers: [{ path: big, bytes: 6e9, newestMs, reasons: ["large"], detail: "" }],
        });
        // Each step with whether the lease was held at that moment.
        const steps: Array<readonly [string, boolean]> = [];
        let leased = false;
        const step = (name: string) => steps.push([name, leased]);
        const result = yield* removeOfferedScratch({
          stateDir,
          requested: big,
          scratchRoots: [scratch],
          foldCase: false,
          now: Effect.succeed(now),
          processCwds: Effect.sync(() => {
            step("processes");
            return [];
          }),
          measureChild: (name) =>
            Effect.sync(() => {
              step("measure");
              return { name, kind: "directory" as const, bytes: 6e9, newestMs };
            }),
          isOwned: () =>
            Effect.sync(() => {
              step("owners");
              return false;
            }),
          remove: (path) =>
            Effect.sync(() => {
              step("remove");
              NodeFS.rmSync(path, { recursive: true });
            }),
          lease: (_path, effect) =>
            Effect.sync(() => {
              leased = true;
            }).pipe(
              Effect.andThen(effect),
              Effect.ensuring(
                Effect.sync(() => {
                  leased = false;
                }),
              ),
            ),
        });
        expect(result).toEqual({ removed: true, bytes: 6e9 });
        expect(steps).toEqual([
          ["measure", false],
          ["processes", true],
          ["owners", true],
          ["remove", true],
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect("offers a repository whose Git check times out", () =>
    Effect.gen(function* () {
      const folder = scratchFolder();
      const started = yield* Deferred.make<void>();
      // A Git that never answers: only the check's own timeout ends the wait.
      const stuck = {
        execute: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      } as unknown as GitVcsDriver.GitVcsDriver["Service"];
      const fiber = yield* Effect.forkChild(
        inspectScratchFolder(stuck, NodePath.join(folder.scratch, "pushed")),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 minute");
      const inspection = yield* Fiber.join(fiber);
      expect(inspection.reasons).toEqual(["check-failed"]);
      expect(inspection.detail).toContain("Git could not read it");
    }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "before a removal finds files of a folder's own outside Git checkouts and package installs",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const reasonsOf = (name: string) =>
          inspectScratchFolderForRemoval(driver, NodePath.join(folder.scratch, name)).pipe(
            Effect.map((inspection) => inspection.reasons),
          );
        const make = (...parts: Array<string>) => {
          const target = NodePath.join(folder.scratch, ...parts);
          NodeFS.mkdirSync(target, { recursive: true });
          return target;
        };
        // Installs, empty folders and a clean, pushed clone: nothing of its own.
        NodeFS.writeFileSync(NodePath.join(make("deps", "node_modules", "pkg"), "index.js"), "x");
        make("deps", "empty", "deeper");
        const venv = make("deps", "tools", ".venv");
        NodeFS.writeFileSync(NodePath.join(venv, "pyvenv.cfg"), "home = /usr\n");
        NodeFS.writeFileSync(NodePath.join(make("deps", "tools", ".venv", "lib"), "site.py"), "x");
        expect(yield* reasonsOf("deps")).toEqual([]);
        expect(yield* reasonsOf("pushed")).toEqual([]);
        expect(yield* reasonsOf("empty")).toEqual([]);
        // A clone beside a note: the note is the folder's own.
        const beside = make("beside");
        git(beside, "clone", "-q", NodePath.join(folder.user, "seed"), "repo");
        NodeFS.writeFileSync(NodePath.join(beside, "notes.md"), "x");
        expect(yield* reasonsOf("beside")).toEqual(["own-files"]);
        // A virtual environment with an editable checkout in `src` is entered.
        NodeFS.writeFileSync(NodePath.join(make("editable", ".venv"), "pyvenv.cfg"), "x");
        NodeFS.writeFileSync(NodePath.join(make("editable", ".venv", "src", "pkg"), "a.py"), "x");
        expect(yield* reasonsOf("editable")).toEqual(["own-files"]);
        // A checkout inside a cache folder is one the Git checks never see.
        const cached = make("cached", ".cache", "repo");
        NodeFS.mkdirSync(NodePath.join(cached, ".git"));
        NodeFS.writeFileSync(NodePath.join(cached, "draft.txt"), "x");
        expect(yield* reasonsOf("cached")).toEqual(["own-files"]);
        // A link is never followed and keeps the folder.
        NodeFS.symlinkSync(folder.user, NodePath.join(make("linked"), "home"));
        const linked = yield* inspectScratchFolderForRemoval(
          driver,
          NodePath.join(folder.scratch, "linked"),
        );
        expect(linked.reasons).toEqual(["own-files"]);
        expect(linked.detail).toContain("such as home");
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "before a removal looks inside the caches and environments a clean, pushed clone ignores",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const write = (path: string, text = "x") => {
          NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, text);
        };
        const ignoringClone = (name: string) => {
          git(folder.scratch, "clone", "-q", NodePath.join(folder.user, "seed"), name);
          const clone = NodePath.join(folder.scratch, name);
          write(
            NodePath.join(clone, ".git", "info", "exclude"),
            ".cache/\n.venv/\ndist/\n.next/\n",
          );
          return clone;
        };
        // Installs and build output in a clean, pushed clone may still go.
        const built = ignoringClone("built");
        write(NodePath.join(built, "node_modules", "pkg", "index.js"));
        write(NodePath.join(built, "dist", "tsconfig.tsbuildinfo"));
        write(NodePath.join(built, "dist", "index.js"));
        write(NodePath.join(built, ".next", "server", "page.js"));
        NodeFS.mkdirSync(NodePath.join(built, ".cache", "empty"), { recursive: true });
        expect(
          (yield* inspectScratchFolderForRemoval(driver, NodePath.join(folder.scratch, "built")))
            .reasons,
        ).toEqual([]);
        // A note in an ignored cache: Git reads only `.cache/`, which it excuses.
        const noted = ignoringClone("noted");
        write(NodePath.join(noted, ".cache", "notes.md"));
        expect((yield* inspectScratchFolder(driver, noted)).reasons).toEqual([]);
        const notedInspection = yield* inspectScratchFolderForRemoval(driver, noted);
        expect(notedInspection.reasons).toEqual(["own-files"]);
        expect(notedInspection.detail).toContain(NodePath.join(".cache", "notes.md"));
        // An editable install's checkout in an ignored environment, with a commit of its own.
        const editable = ignoringClone("editable");
        write(NodePath.join(editable, ".venv", "pyvenv.cfg"), "home = /usr\n");
        const pkg = NodePath.join(editable, ".venv", "src", "pkg");
        write(NodePath.join(pkg, "a.py"));
        git(pkg, "init", "-q");
        git(pkg, "add", "a.py");
        git(pkg, "commit", "-q", "-m", "local only");
        expect((yield* inspectScratchFolder(driver, editable)).reasons).toEqual([]);
        expect((yield* inspectScratchFolderForRemoval(driver, editable)).reasons).toEqual([
          "own-files",
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect("reads files of a folder's own again right before a removal", () =>
    Effect.gen(function* () {
      const folder = scratchFolder();
      const target = NodePath.join(folder.scratch, "late");
      NodeFS.mkdirSync(NodePath.join(target, "node_modules", "pkg"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(target, ".cache", "sub"), { recursive: true });
      const checks = { checkouts: [], unchangedSince: changeStamp(folder.user) };
      expect(yield* scratchOwnFilesNow(target, checks)).toBeNull();
      NodeFS.writeFileSync(NodePath.join(target, ".cache", "sub", "notes.md"), "x");
      expect(yield* scratchOwnFilesNow(target, checks)).toContain(
        NodePath.join(".cache", "sub", "notes.md"),
      );
    }),
  );
  EffectVitest.it.effect(
    "right before a removal passes over only the checkouts the checks verified, while unchanged",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pushed = NodePath.join(folder.scratch, "pushed");
        const inspection = yield* inspectScratchFolderForRemoval(driver, pushed);
        expect(inspection.reasons).toEqual([]);
        expect(inspection.checkouts).toEqual([pushed]);
        // Folders the checks found work in verify no checkout.
        expect(
          (yield* inspectScratchFolderForRemoval(driver, NodePath.join(folder.scratch, "stashed")))
            .checkouts,
        ).toEqual([]);
        // An installs-only folder that gains a repository and a note after its checks.
        const deps = NodePath.join(folder.scratch, "deps");
        NodeFS.mkdirSync(NodePath.join(deps, "node_modules", "pkg"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(deps, "node_modules", "pkg", "index.js"), "x");
        const depsInspection = yield* inspectScratchFolderForRemoval(driver, deps);
        expect(depsInspection.reasons).toEqual([]);
        expect(depsInspection.checkouts).toEqual([]);
        const since = changeStamp(folder.user);
        const depsChecks = { checkouts: depsInspection.checkouts, unchangedSince: since };
        expect(yield* scratchOwnFilesNow(deps, depsChecks)).toBeNull();
        git(deps, "init", "-q");
        NodeFS.writeFileSync(NodePath.join(deps, "notes.md"), "x");
        expect(yield* scratchOwnFilesNow(deps, depsChecks)).not.toBeNull();
        // A local commit in the clean, pushed clone after its checks.
        const checks = { checkouts: inspection.checkouts, unchangedSince: since };
        expect(yield* scratchOwnFilesNow(pushed, checks)).toBeNull();
        while (changeStamp(folder.user) <= since) {
          // The commit must come after the stamp by the file system's clock.
        }
        NodeFS.writeFileSync(NodePath.join(pushed, "README.md"), "local\n");
        git(pushed, "commit", "-q", "-am", "local only");
        expect(yield* scratchOwnFilesNow(pushed, checks)).toContain("since its checks");
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "offers a clone whose unpushed commit only a tag or a removed submodule's Git folder keeps",
    () =>
      Effect.gen(function* () {
        const folder = scratchFolder();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const seed = NodePath.join(folder.user, "seed");
        // A tag on a local commit after the branch went back to the remote's.
        git(folder.scratch, "clone", "-q", seed, "tagged");
        const tagged = NodePath.join(folder.scratch, "tagged");
        NodeFS.writeFileSync(NodePath.join(tagged, "README.md"), "local\n");
        git(tagged, "commit", "-q", "-am", "local only");
        git(tagged, "tag", "keep");
        git(tagged, "reset", "-q", "--hard", "HEAD~1");
        const taggedInspection = yield* inspectScratchFolder(driver, tagged);
        expect(taggedInspection.reasons).toEqual(["git-work"]);
        expect(taggedInspection.checkouts).toEqual([]);
        // A submodule with a local commit, then removed with `git submodule deinit`.
        const lib = NodePath.join(folder.user, "lib");
        NodeFS.mkdirSync(lib);
        git(lib, "init", "-q");
        NodeFS.writeFileSync(NodePath.join(lib, "lib.txt"), "lib\n");
        git(lib, "add", "lib.txt");
        git(lib, "commit", "-q", "-m", "lib");
        const fileAllowed = ["-c", "protocol.file.allow=always"];
        git(seed, ...fileAllowed, "submodule", "add", "-q", lib, "lib");
        git(seed, "commit", "-q", "-m", "add lib");
        git(folder.scratch, ...fileAllowed, "clone", "-q", "--recurse-submodules", seed, "parent");
        const parent = NodePath.join(folder.scratch, "parent");
        expect((yield* inspectScratchFolder(driver, parent)).reasons).toEqual([]);
        const checkout = NodePath.join(parent, "lib");
        NodeFS.writeFileSync(NodePath.join(checkout, "new.txt"), "only here\n");
        git(checkout, "add", "new.txt");
        git(checkout, "commit", "-q", "-m", "local only");
        git(parent, "submodule", "deinit", "-q", "-f", "lib");
        expect(NodeFS.readdirSync(checkout)).toEqual([]);
        const parentInspection = yield* inspectScratchFolder(driver, parent);
        expect(parentInspection.reasons).toEqual(["git-work"]);
        expect(parentInspection.detail).toContain(NodePath.join("modules", "lib"));
        expect(parentInspection.checkouts).toEqual([]);
      }).pipe(Effect.provide(testLayer)),
  );
});
