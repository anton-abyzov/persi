// @effect-diagnostics nodeBuiltinImport:off - builds real worktree folders, repositories and Unreal projects in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectVitest from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import type { TerminalSummary } from "@specweave-studio/contracts";

import type { OtherHomesLivePaths } from "./accountLivePaths.ts";
import * as ServerConfig from "./config.ts";
import type {
  WorktreeBindings,
  WorktreeSessionOwner,
  WorktreeThreadOwner,
} from "./git/worktreeOwnership.ts";
import {
  makeReclaimLeftoverOffers,
  RECLAIM_OFFERS_FILE,
  type ReclaimOffer,
} from "./reclaimLeftoverOffers.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

const temps: Array<string> = [];
afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

const testLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-reclaim-offers-" })),
  Layer.provideMerge(NodeServices.layer),
);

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

const write = (file: string, text = "x") => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

/** A data folder `<tmp>/home` with its worktree folder and a seed repository outside it. */
function dataFolder() {
  const user = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reclaim-")));
  temps.push(user);
  const baseDir = NodePath.join(user, "home");
  const stateDir = NodePath.join(baseDir, "userdata");
  const worktrees = NodePath.join(baseDir, "worktrees");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.mkdirSync(worktrees);
  const seed = NodePath.join(user, "seed");
  NodeFS.mkdirSync(seed);
  git(seed, "init", "-q");
  write(NodePath.join(seed, "README.md"), "seed\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-q", "-m", "seed");
  return { user, baseDir, stateDir, worktrees, seed };
}

/**
 * `<worktrees>/demo/<chat>` folders, one per case, and two direct children
 * of the worktree folder: one with an origin record, one made by hand.
 */
function leftoverFixture() {
  const home = dataFolder();
  const project = NodePath.join(home.worktrees, "demo");
  const chat = (name: string) => NodePath.join(project, name);
  git(home.seed, "worktree", "add", "-q", "-b", "alive", chat("alive"));
  write(NodePath.join(chat("gone"), "out.log"));
  write(NodePath.join(chat("gone"), "node_modules", "pkg", "index.js"));
  const manifest = (name: string) =>
    write(
      NodePath.join(project, `.${name}.worktree-set.json`),
      JSON.stringify({
        version: 1,
        members: [{ repository: home.seed, relativePath: "repositories/app" }],
      }),
    );
  manifest("set-alive");
  NodeFS.mkdirSync(NodePath.join(chat("set-alive"), "repositories"), { recursive: true });
  git(
    home.seed,
    "worktree",
    "add",
    "-q",
    "-b",
    "set-alive",
    NodePath.join(chat("set-alive"), "repositories", "app"),
  );
  manifest("set-gone");
  write(NodePath.join(chat("set-gone"), "repositories", "app", "build.log"));
  // A repository inside with a commit that exists nowhere else.
  NodeFS.mkdirSync(chat("nested"));
  git(chat("nested"), "clone", "-q", home.seed, "lib");
  write(NodePath.join(chat("nested"), "lib", "README.md"), "local\n");
  git(NodePath.join(chat("nested"), "lib"), "commit", "-q", "-am", "local only");
  for (const name of ["running", "session", "process", "recorded"])
    write(NodePath.join(chat(name), "out.log"));
  // A linked worktree that still lives, deep inside an otherwise leftover folder.
  NodeFS.mkdirSync(NodePath.join(chat("inner-worktree"), "tools"), { recursive: true });
  git(
    home.seed,
    "worktree",
    "add",
    "-q",
    "-b",
    "inner",
    NodePath.join(chat("inner-worktree"), "tools", "app"),
  );
  // Origin records beside each; "recorded" is named only by its chat.
  for (const name of ["gone", "nested", "running", "session", "process", "inner-worktree"])
    write(NodePath.join(project, `.${name}.worktree-origin.json`), "{}");
  write(NodePath.join(home.worktrees, "flat", "out.log"));
  write(NodePath.join(home.worktrees, ".flat.worktree-origin.json"), "{}");
  write(NodePath.join(home.worktrees, "handmade", "notes.txt"));
  // Folders a person made, holding only folders: nothing names them as a chat's.
  write(NodePath.join(home.worktrees, "archive", "old-designs", "sketch.txt"));
  write(NodePath.join(home.worktrees, "archive", "client-x", "notes.txt"));
  write(NodePath.join(project, "unnamed", "out.log"));
  // Ages read ctime too, which tests cannot set back: judge from three weeks later.
  const later = NodeFS.statSync(home.worktrees).ctimeMs + 21 * DAY;
  return { ...home, project, chat, later };
}

const thread = (
  id: string,
  folder: string,
  extra: Partial<WorktreeThreadOwner> = {},
): WorktreeThreadOwner => ({
  kind: "thread",
  threadId: id,
  projectId: null,
  title: null,
  worktreePath: folder,
  path: folder,
  paths: [folder],
  archived: false,
  settled: false,
  deleted: false,
  cleanupPending: false,
  cleanupFailed: false,
  busy: false,
  ...extra,
});

const session = (folder: string): WorktreeSessionOwner => ({
  kind: "session",
  threadId: null,
  status: "ready",
  cwd: folder,
  path: folder,
  paths: [folder],
});

const terminal = (threadId: string, cwd: string): TerminalSummary => ({
  threadId,
  terminalId: "term-1",
  cwd,
  worktreePath: null,
  status: "running",
  pid: 4242,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: false,
  label: "zsh",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const NO_BINDINGS: WorktreeBindings = { projects: [], threads: [], sessions: [] };

/** What a test can change after a pass, before a removal. */
interface World {
  cwds: ReadonlyArray<string> | null;
  bindings: WorktreeBindings | null;
  terminals: ReadonlyArray<TerminalSummary>;
  anotherInstance: string | null;
  otherHomes: OtherHomesLivePaths;
  openFiles: boolean | null;
  /** Runs when the outermost lease is taken, before the checks under it. */
  onLease: (() => void) | null;
  leaseKeys: Array<string>;
}

const world = (extra: Partial<World> = {}): World => ({
  cwds: [],
  bindings: NO_BINDINGS,
  terminals: [],
  anotherInstance: null,
  otherHomes: { ok: true, livePaths: [] },
  openFiles: false,
  onLease: null,
  leaseKeys: [],
  ...extra,
});

const build = (home: ReturnType<typeof dataFolder>, state: World = world()) =>
  makeReclaimLeftoverOffers({
    stateDir: home.stateDir,
    baseDir: home.baseDir,
    worktreeRoots: Effect.succeed([home.worktrees]),
    scratchRoots: Effect.succeed([]),
    foldCase: false,
    anotherInstance: Effect.sync(() => state.anotherInstance),
    processCwds: Effect.sync(() => state.cwds),
    readBindings: Effect.suspend(() =>
      state.bindings === null ? Effect.fail("unreadable") : Effect.succeed(state.bindings),
    ),
    liveTerminals: () => state.terminals,
    otherHomes: Effect.sync(() => state.otherHomes),
    guardRemoval: (key, effect) =>
      Effect.suspend(() => {
        state.leaseKeys.push(key);
        const hook = state.onLease;
        state.onLease = null;
        hook?.();
        return effect;
      }),
    openFilesIn: () => Promise.resolve(state.openFiles),
  });

const byLabel = (offers: ReadonlyArray<ReclaimOffer>) =>
  Object.fromEntries(offers.map((offer) => [offer.label, offer.reasons]));

const leftovers = (offers: ReadonlyArray<ReclaimOffer>) =>
  offers.filter((offer) => offer.kind === "leftover-worktree");

describe("leftover worktree offers", () => {
  EffectVitest.it.effect(
    "offers only unused old chat folders with no worktree left, Git work first",
    () =>
      Effect.gen(function* () {
        const home = leftoverFixture();
        const offers = yield* build(
          home,
          world({
            cwds: [NodePath.join(home.chat("process"), "src")],
            bindings: {
              projects: [],
              threads: [
                thread("t-running", home.chat("running"), { busy: true }),
                thread("t-recorded", home.chat("recorded")),
              ],
              sessions: [session(home.chat("session"))],
            },
          }),
        );
        yield* offers.refresh(home.later);
        // Not offered: alive and set-alive (a worktree), inner-worktree (a living linked
        // worktree inside), running, session, process (in use), and handmade, archive/*
        // and demo/unnamed (no record and no chat names them).
        expect(byLabel(leftovers((yield* offers.read).offers))).toEqual({
          gone: ["no-worktree"],
          "set-gone": ["no-worktree"],
          nested: ["git-work", "no-worktree"],
          recorded: ["open-chat", "no-worktree"],
          flat: ["no-worktree"],
        });
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect("offers nothing while any entry changed in the last three days", () =>
    Effect.gen(function* () {
      const home = leftoverFixture();
      const offers = yield* build(home);
      yield* offers.refresh(home.later - 20 * DAY);
      expect(leftovers((yield* offers.read).offers)).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect("offers nothing while chats or other accounts cannot be read", () =>
    Effect.gen(function* () {
      const home = leftoverFixture();
      const state = world({ bindings: null });
      const offers = yield* build(home, state);
      yield* offers.refresh(home.later);
      expect(leftovers((yield* offers.read).offers)).toEqual([]);
      state.bindings = NO_BINDINGS;
      state.otherHomes = { ok: false, reason: "unreadable" };
      yield* offers.refresh(home.later);
      expect(leftovers((yield* offers.read).offers)).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "removes an offered folder on request and refuses one that changed, became a link or gained a process",
    () =>
      Effect.gen(function* () {
        const home = leftoverFixture();
        const state = world();
        const offers = yield* build(home, state);
        yield* offers.refresh(home.later);

        const removed = yield* offers.removeOffered("leftover-worktree", home.chat("gone"));
        expect(removed.removed).toBe(true);
        expect(removed.removal).toEqual({
          rule: "reclaim-leftover",
          path: home.chat("gone"),
          apparentBytes: removed.bytes,
        });
        expect(NodeFS.existsSync(home.chat("gone"))).toBe(false);
        expect((yield* offers.read).offers.map((offer) => offer.label)).not.toContain("gone");

        write(NodePath.join(home.chat("set-gone"), "new.log"));
        expect(yield* offers.removeOffered("leftover-worktree", home.chat("set-gone"))).toEqual({
          removed: false,
          bytes: 0,
          reason: "it changed since it was offered",
        });

        state.cwds = [NodePath.join(home.chat("nested"), "lib")];
        expect(yield* offers.removeOffered("leftover-worktree", home.chat("nested"))).toEqual({
          removed: false,
          bytes: 0,
          reason: "a running process works in it",
        });
        state.cwds = null;
        expect(
          (yield* offers.removeOffered("leftover-worktree", home.chat("process"))).reason,
        ).toBe("running processes' folders are unknown");
        expect(NodeFS.existsSync(home.chat("nested"))).toBe(true);
        expect(NodeFS.existsSync(home.chat("process"))).toBe(true);

        // Only the offers file names what may go: a folder it does not list stays.
        expect((yield* offers.removeOffered("leftover-worktree", home.chat("alive"))).reason).toBe(
          "it is not offered",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "refuses a folder swapped for a link, or reached through one, after it was measured",
    () =>
      Effect.gen(function* () {
        const home = leftoverFixture();
        const state = world();
        const offers = yield* build(home, state);
        yield* offers.refresh(home.later);

        // The swap lands after the second measurement, as the lease is taken.
        const flat = NodePath.join(home.worktrees, "flat");
        state.onLease = () => {
          NodeFS.renameSync(flat, `${flat}-moved`);
          NodeFS.symlinkSync(`${flat}-moved`, flat);
        };
        expect((yield* offers.removeOffered("leftover-worktree", flat)).reason).toBe(
          "it is gone or is a link",
        );
        expect(NodeFS.existsSync(NodePath.join(`${flat}-moved`, "out.log"))).toBe(true);

        // Its parent becomes a link: the folder itself is still a folder.
        state.onLease = () => {
          NodeFS.renameSync(home.project, `${home.project}-moved`);
          NodeFS.symlinkSync(`${home.project}-moved`, home.project);
        };
        expect((yield* offers.removeOffered("leftover-worktree", home.chat("gone"))).reason).toBe(
          "it is reached through a link",
        );
        expect(NodeFS.existsSync(NodePath.join(`${home.project}-moved`, "gone", "out.log"))).toBe(
          true,
        );
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect("checks owners again at removal and refuses when any moved in", () =>
    Effect.gen(function* () {
      const home = leftoverFixture();
      const state = world();
      const offers = yield* build(home, state);
      yield* offers.refresh(home.later);
      const gone = home.chat("gone");
      const reason = () =>
        offers.removeOffered("leftover-worktree", gone).pipe(Effect.map((result) => result.reason));

      state.bindings = { ...NO_BINDINGS, threads: [thread("t-1", gone, { busy: true })] };
      expect(yield* reason()).toBe("a chat on it is running, waiting or queued");
      state.bindings = { ...NO_BINDINGS, sessions: [session(gone)] };
      expect(yield* reason()).toBe("an agent session works in it");
      state.bindings = NO_BINDINGS;
      state.terminals = [terminal("t-1", NodePath.join(gone, "node_modules"))];
      expect(yield* reason()).toBe("a terminal is open in it");
      state.terminals = [];
      state.bindings = null;
      expect(yield* reason()).toBe("its chats, sessions or other Persi accounts could not be read");
      state.bindings = NO_BINDINGS;
      state.otherHomes = { ok: false, reason: "unreadable" };
      expect(yield* reason()).toBe("its chats, sessions or other Persi accounts could not be read");
      state.otherHomes = { ok: true, livePaths: [] };
      state.anotherInstance = "/elsewhere/statev2.sqlite";
      expect(yield* reason()).toBe("another copy of the app keeps its chats in this folder");
      expect(NodeFS.existsSync(gone)).toBe(true);

      state.anotherInstance = null;
      expect((yield* offers.removeOffered("leftover-worktree", gone)).removed).toBe(true);
    }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "refuses an offers file entry outside a managed worktree folder or too deep",
    () =>
      Effect.gen(function* () {
        const home = leftoverFixture();
        const offers = yield* build(home);
        yield* offers.refresh(home.later);
        const listed = leftovers((yield* offers.read).offers).find(
          (offer) => offer.label === "gone",
        )!;
        const deep = NodePath.join(home.chat("gone"), "node_modules");
        const outside = NodePath.join(home.user, "seed");
        const file = NodePath.join(home.stateDir, RECLAIM_OFFERS_FILE);
        const state = JSON.parse(NodeFS.readFileSync(file, "utf8"));
        state.offers.push(
          { ...listed, path: deep, label: "deep" },
          { ...listed, path: outside, label: "outside" },
        );
        NodeFS.writeFileSync(file, JSON.stringify(state));
        for (const [path, expected] of [
          [deep, "it is not in a worktree folder the app manages"],
          [outside, "it is not in a worktree folder the app manages"],
        ] as const)
          expect((yield* offers.removeOffered("leftover-worktree", path)).reason).toBe(expected);
        expect(NodeFS.existsSync(deep)).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(outside, "README.md"))).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );
});

/** Unreal projects in a machine folder, behind a link, and in an identity home. */
function unrealFixture() {
  const home = dataFolder();
  const game = NodePath.join(home.baseDir, "m9", "scratch", "game");
  write(NodePath.join(game, "Game.uproject"), "{}");
  write(NodePath.join(game, "Intermediate", "Build", "a.o"));
  write(NodePath.join(game, "DerivedDataCache", "b.ddp"));
  write(NodePath.join(game, "Saved", "c.log"));
  write(NodePath.join(game, "Source", "Main.cpp"));
  write(NodePath.join(home.baseDir, "m9", "scratch", "plain", "Intermediate", "d.o"));
  const outside = NodePath.join(home.user, "outside", "linked");
  write(NodePath.join(outside, "Linked.uproject"), "{}");
  write(NodePath.join(outside, "Intermediate", "e.o"));
  NodeFS.symlinkSync(outside, NodePath.join(home.baseDir, "m9", "scratch", "linked"));
  const account = NodePath.join(home.baseDir, "other-account");
  NodeFS.mkdirSync(NodePath.join(account, "userdata"), { recursive: true });
  write(NodePath.join(account, "work", "Other.uproject"), "{}");
  write(NodePath.join(account, "work", "Intermediate", "f.o"));
  // A game inside a chat's worktree: the chat works from its folder, not the game's.
  const chat = NodePath.join(home.worktrees, "demo", "chat");
  write(NodePath.join(home.worktrees, "demo", ".chat.worktree-origin.json"), "{}");
  write(NodePath.join(chat, "Game", "Game.uproject"), "{}");
  write(NodePath.join(chat, "Game", "Intermediate", "g.o"));
  return { ...home, game, chat };
}

describe("Unreal Engine cache offers", () => {
  EffectVitest.it.effect(
    "offers only caches beside a .uproject, never through a link or in an identity home",
    () =>
      Effect.gen(function* () {
        const home = unrealFixture();
        const offers = yield* build(home);
        yield* offers.refresh(Date.parse("2026-01-01T00:00:00Z"));
        const caches = (yield* offers.read).offers.filter((offer) => offer.kind === "build-cache");
        expect(caches.map((offer) => offer.path).toSorted()).toEqual([
          NodePath.join(home.game, "DerivedDataCache"),
          NodePath.join(home.game, "Intermediate"),
          NodePath.join(home.chat, "Game", "Intermediate"),
        ]);
        expect(caches.every((offer) => offer.reasons.join() === "slow-rebuild")).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "removes a cache on request, refusing while a process works in the project, a file is open or the .uproject is gone",
    () =>
      Effect.gen(function* () {
        const home = unrealFixture();
        const state = world({ cwds: [NodePath.join(home.game, "Source")] });
        const intermediate = NodePath.join(home.game, "Intermediate");
        const cache = NodePath.join(home.game, "DerivedDataCache");
        const offers = yield* build(home, state);
        yield* offers.refresh(Date.parse("2026-01-01T00:00:00Z"));

        expect((yield* offers.removeOffered("build-cache", intermediate)).reason).toBe(
          "a running process works in its project",
        );
        state.cwds = [];
        state.openFiles = true;
        expect((yield* offers.removeOffered("build-cache", intermediate)).reason).toBe(
          "a process has a file open in it",
        );
        state.openFiles = false;

        const removed = yield* offers.removeOffered("build-cache", intermediate);
        expect(removed.removed).toBe(true);
        expect(removed.removal?.rule).toBe("reclaim-build-cache");
        expect(NodeFS.existsSync(intermediate)).toBe(false);

        NodeFS.rmSync(NodePath.join(home.game, "Game.uproject"));
        expect((yield* offers.removeOffered("build-cache", cache)).reason).toBe(
          "its .uproject file is gone, so it may not be a cache",
        );
        expect(NodeFS.existsSync(cache)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
  );

  EffectVitest.it.effect(
    "keeps a cache in a chat's worktree while that chat runs, a session works or a process works in the chat folder",
    () =>
      Effect.gen(function* () {
        const home = unrealFixture();
        const state = world();
        const offers = yield* build(home, state);
        yield* offers.refresh(Date.parse("2026-01-01T00:00:00Z"));
        const cache = NodePath.join(home.chat, "Game", "Intermediate");
        const reason = () =>
          offers.removeOffered("build-cache", cache).pipe(Effect.map((result) => result.reason));

        state.bindings = { ...NO_BINDINGS, threads: [thread("t-1", home.chat, { busy: true })] };
        expect(yield* reason()).toBe("a chat on its project is running, waiting or queued");
        state.bindings = {
          ...NO_BINDINGS,
          sessions: [{ ...session(home.chat), status: "running" }],
        };
        expect(yield* reason()).toBe("an agent session is working in its project");
        state.bindings = NO_BINDINGS;
        state.terminals = [terminal("t-1", home.chat)];
        expect(yield* reason()).toBe("a terminal is open in its project");
        state.terminals = [];
        // A build tool started from the chat folder, outside the game's own folder.
        state.cwds = [home.chat];
        expect(yield* reason()).toBe("a running process works in the chat folder around it");
        expect(NodeFS.existsSync(cache)).toBe(true);

        // An idle chat and a session at rest do not keep a rebuildable cache.
        state.cwds = [];
        state.bindings = {
          ...NO_BINDINGS,
          threads: [thread("t-1", home.chat)],
          sessions: [session(home.chat)],
        };
        state.leaseKeys = [];
        expect((yield* offers.removeOffered("build-cache", cache)).removed).toBe(true);
        // The chat folder's lease is held too, so a turn start there waits.
        expect(state.leaseKeys).toContain(home.chat);
      }).pipe(Effect.provide(testLayer)),
  );
});
