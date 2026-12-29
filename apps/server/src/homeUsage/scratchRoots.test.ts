// @effect-diagnostics nodeBuiltinImport:off - builds real homes, links and repositories in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ServerSettings, StorageHomeUsage } from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as EffectVitest from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import type { CleanupRemoval } from "../storageCleanupState.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeHomeUsageGuard } from "./guard.ts";
import { homeUsageReport } from "./measure.ts";
import { SCRATCH_OFFERS_FILE } from "./scratchOffers.ts";
import {
  BORROWED_OBJECTS_REASON,
  discoverScratchRoots,
  mergeScratchParts,
  readScratchBorrowers,
  scratchBorrowReason,
  scratchRootCheck,
  type ScratchRootsFs,
  withScratchRoots,
} from "./scratchRoots.ts";

const temps: Array<string> = [];
afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

const tempDir = (prefix: string) => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};

const mkdir = (...parts: Array<string>) => {
  const dir = NodePath.join(...parts);
  NodeFS.mkdirSync(dir, { recursive: true });
  return dir;
};

/**
 * `<user>/.specwithcode`, an install of its own (it holds `userdata`), with
 * the primary scratch folder, two machine scratch roots and the folders
 * discovery must pass over. No other install lives in it.
 */
function home() {
  const user = tempDir("scratch-roots-");
  const baseDir = mkdir(user, ".specwithcode");
  mkdir(baseDir, "userdata");
  const primary = mkdir(baseDir, "scratch");
  const m4 = mkdir(baseDir, "m4", "scratch");
  const m5 = mkdir(baseDir, "m5", "scratch");
  // An agent's temp folder: unknown data, not a machine folder.
  const unknown = mkdir(baseDir, "review-40.Ab3xQ", "scratch");
  // A part of the layout that happens to hold a scratch folder.
  mkdir(baseDir, "worktrees", "scratch");
  // A machine folder that is a link, and a machine whose scratch folder is a link.
  const elsewhere = mkdir(user, "elsewhere");
  const linkedTarget = mkdir(elsewhere, "scratch");
  NodeFS.symlinkSync(elsewhere, NodePath.join(baseDir, "m6"));
  mkdir(baseDir, "m7");
  NodeFS.symlinkSync(linkedTarget, NodePath.join(baseDir, "m7", "scratch"));
  return { user, baseDir, primary, m4, m5, unknown, linkedTarget };
}

describe("discoverScratchRoots", () => {
  it("finds the primary root and every machine scratch root, and skips the rest", async () => {
    const h = home();
    const found = await discoverScratchRoots({ baseDir: h.baseDir });
    expect(found.roots.map((root) => [root.path, root.primary, root.key])).toEqual([
      [h.primary, true, "scratch"],
      [h.m4, false, "scratch:m4/scratch"],
      [h.m5, false, "scratch:m5/scratch"],
    ]);
    const skipped = Object.fromEntries(
      found.skipped.map((entry) => [NodePath.relative(h.baseDir, entry.path), entry.reason]),
    );
    expect(skipped).toEqual({
      "review-40.Ab3xQ/scratch": "its folder is not named like a machine folder",
      m6: "it is a symbolic link",
      "m7/scratch": "it is a symbolic link",
    });
  });

  it("takes a folder of another name only when the caller names it a machine folder", async () => {
    const h = home();
    const found = await discoverScratchRoots({
      baseDir: h.baseDir,
      machineFolderNames: ["review-40.Ab3xQ"],
    });
    expect(found.roots.map((root) => root.path)).toContain(h.unknown);
  });

  it("finds no machine root while another install lives in the home", async () => {
    const h = home();
    const lab = mkdir(h.baseDir, "lab", "userdata");
    mkdir(h.baseDir, "lab", "scratch");
    const found = await discoverScratchRoots({ baseDir: h.baseDir });
    expect(found.roots.map((root) => root.path)).toEqual([h.primary]);
    const beside = `another install beside this one may use it (${NodePath.dirname(lab)})`;
    expect(found.skipped).toContainEqual({ path: h.m4, reason: beside });
    expect(found.skipped).toContainEqual({ path: h.m5, reason: beside });
    // A machine folder that is an install itself is named as one.
    mkdir(h.baseDir, "m9", "userdata");
    const m9 = mkdir(h.baseDir, "m9", "scratch");
    expect((await discoverScratchRoots({ baseDir: h.baseDir })).skipped).toContainEqual({
      path: m9,
      reason: "another install keeps its chats there",
    });
    NodeFS.rmSync(NodePath.dirname(m9), { recursive: true });
    // A database file alone marks an install too.
    NodeFS.rmSync(NodePath.dirname(lab), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(mkdir(h.baseDir, "spare"), "statev2.sqlite"), "");
    const again = await discoverScratchRoots({ baseDir: h.baseDir });
    expect(again.roots.map((root) => root.path)).toEqual([h.primary]);
  });

  EffectVitest.it.effect("tells the last checks when a machine root stopped being one", () =>
    Effect.gen(function* () {
      const h = home();
      expect(yield* scratchRootCheck(h.baseDir, h.m4)).toBeNull();
      mkdir(h.baseDir, "lab", "userdata");
      expect(yield* scratchRootCheck(h.baseDir, h.m4)).toMatch(
        /^its scratch folder is no longer a scratch root: another install beside this one/,
      );
      expect(yield* scratchRootCheck(h.baseDir, h.primary)).toMatch(
        /^its scratch folder is no longer a scratch root/,
      );
    }),
  );

  it("skips a machine folder or scratch folder on another volume", async () => {
    const h = home();
    const otherVolume = new Set([NodePath.join(h.baseDir, "m4"), h.m5]);
    const fs: ScratchRootsFs = {
      lstat: async (path) => {
        const stat = await NodeFS.promises.lstat(path);
        return {
          dev: otherVolume.has(path) ? stat.dev + 1 : stat.dev,
          isDirectory: () => stat.isDirectory(),
          isSymbolicLink: () => stat.isSymbolicLink(),
        };
      },
      realpath: (path) => NodeFS.promises.realpath(path),
      readdir: (path) => NodeFS.promises.readdir(path),
    };
    const found = await discoverScratchRoots({ baseDir: h.baseDir, fs });
    expect(found.roots.map((root) => root.path)).toEqual([h.primary]);
    expect(found.skipped).toContainEqual({
      path: NodePath.join(h.baseDir, "m4"),
      reason: "it is on another volume",
    });
    expect(found.skipped).toContainEqual({ path: h.m5, reason: "it is on another volume" });
  });

  it("on a fleet install takes the machine's own scratch as primary and skips installs beside it", async () => {
    const user = tempDir("scratch-fleet-");
    const appHome = mkdir(user, ".specwithcode");
    const baseDir = mkdir(appHome, "m4");
    mkdir(baseDir, "userdata");
    const own = mkdir(baseDir, "scratch");
    // Sibling machine folders that only hold scratch, and the home's own.
    const m5 = mkdir(appHome, "m5", "scratch");
    const shared = mkdir(appHome, "m6", "scratch");
    const homeScratch = mkdir(appHome, "scratch");
    const found = await discoverScratchRoots({ baseDir });
    expect(found.roots.map((root) => root.path)).toEqual([own, homeScratch, m5, shared]);
    // A sibling install may use any shared scratch folder: none counts then.
    mkdir(appHome, "m5", "userdata");
    const sibling = await discoverScratchRoots({ baseDir });
    expect(sibling.roots.map((root) => root.path)).toEqual([own]);
    // So does an install in the home folder itself.
    NodeFS.rmSync(NodePath.join(appHome, "m5", "userdata"), { recursive: true });
    mkdir(appHome, "userdata");
    const inHome = await discoverScratchRoots({ baseDir });
    expect(inHome.roots.map((root) => root.path)).toEqual([own]);
    expect(inHome.skipped).toContainEqual({
      path: homeScratch,
      reason: "another install keeps its chats there",
    });
  });

  it("lists every spelling of a root reached through a linked home", async () => {
    const h = home();
    const link = NodePath.join(h.user, "linked-home");
    NodeFS.symlinkSync(h.baseDir, link);
    const found = await discoverScratchRoots({ baseDir: link });
    const m4 = found.roots.find((root) => root.path === h.m4);
    expect(m4?.spellings).toEqual([h.m4, NodePath.join(link, "m4", "scratch")]);
  });
});

describe("walk parts per root", () => {
  it("measures each root in its own part and reports them as one scratch part", async () => {
    const h = home();
    const { roots } = await discoverScratchRoots({ baseDir: h.baseDir });
    const parts = withScratchRoots(
      [
        { key: "logs", paths: [] },
        { key: "scratch", paths: [h.primary], children: true },
        { key: "worktrees", paths: [] },
      ],
      roots,
    );
    expect(parts.map((part) => part.key)).toEqual([
      "logs",
      "scratch",
      "scratch:m4/scratch",
      "scratch:m5/scratch",
      "worktrees",
    ]);
    const merged = mergeScratchParts([
      { key: "logs", bytes: 1, checkouts: 0, children: [] },
      { key: "scratch", bytes: 10, checkouts: 0, children: [] },
      { key: "scratch:m4/scratch", bytes: 20, checkouts: 0, children: [] },
      { key: "worktrees", bytes: 5, checkouts: 2, children: [] },
    ]);
    expect(merged.map((part) => [part.key, part.bytes])).toEqual([
      ["logs", 1],
      ["scratch", 30],
      ["worktrees", 5],
    ]);
  });
});

describe("growth when roots join the scratch part", () => {
  const walk = (scratchBytes: number, machineBytes: number) => ({
    totalBytes: scratchBytes + machineBytes,
    parts: [
      { key: "scratch", bytes: scratchBytes, checkouts: 0, children: [] },
      { key: "scratch:m5/scratch", bytes: machineBytes, checkouts: 0, children: [] },
    ],
    entries: 1,
    otherDevice: 0,
    unreadable: 0,
    complete: true,
    stopped: null,
  });
  const previous: StorageHomeUsage = {
    level: "ok",
    path: "/home",
    totalBytes: 40e9,
    warnAboveBytes: null,
    parts: [{ key: "scratch", bytes: 1e9 }],
    worktreeCount: 0,
    complete: true,
    checkedAt: "2026-01-01T00:00:00.000Z",
  };
  const report = (noGrowthParts: ReadonlyArray<string>) =>
    homeUsageReport({
      root: "/home",
      walk: walk(1e9, 30e9),
      warnAboveGb: null,
      previous,
      noGrowthParts,
      checkedAt: "2026-01-02T00:00:00.000Z",
    });

  it("leaves a part out of growth when its roots changed, and compares it otherwise", () => {
    const joined = report(["scratch"]);
    expect(joined.level).toBe("ok");
    expect(joined.parts.find((part) => part.key === "scratch")?.grewBytes).toBeUndefined();
    const same = report([]);
    expect(same.level).toBe("growing");
    expect(same.parts.find((part) => part.key === "scratch")?.grewBytes).toBe(30e9);
  });
});

describe("scratch borrowers", () => {
  it("keeps a folder a checks copy reads Git objects from, by absolute or relative line", async () => {
    const h = home();
    const borrowed = mkdir(h.m4, "campaign", "lanes", "scenes", ".git", "objects");
    mkdir(h.m5, "relative", ".git", "objects");
    const info = mkdir(h.baseDir, "verify", "copy-a", ".git", "objects", "info");
    NodeFS.writeFileSync(NodePath.join(info, "alternates"), `# shared\n${borrowed}\n`);
    const bare = mkdir(h.baseDir, "verify", "copy-b", "objects", "info");
    const objectsDir = NodePath.dirname(bare);
    NodeFS.writeFileSync(
      NodePath.join(bare, "alternates"),
      `${NodePath.relative(objectsDir, NodePath.join(h.m5, "relative", ".git", "objects"))}\n`,
    );
    const borrowers = await readScratchBorrowers([h.baseDir]);
    expect(borrowers.unreadable).toBeNull();
    const reason = (path: string) => scratchBorrowReason(borrowers, [path], false);
    expect(reason(NodePath.join(h.m4, "campaign"))).toBe(BORROWED_OBJECTS_REASON);
    expect(reason(NodePath.join(h.m5, "relative"))).toBe(BORROWED_OBJECTS_REASON);
    expect(reason(NodePath.join(h.m4, "other"))).toBeNull();
  });

  it("keeps every folder when an alternates file cannot be read", async () => {
    const h = home();
    const info = mkdir(h.baseDir, "verify", "copy-a", ".git", "objects", "info");
    // A folder where the file belongs: present, but not readable as text.
    mkdir(info, "alternates");
    const borrowers = await readScratchBorrowers([h.baseDir]);
    expect(borrowers.unreadable).not.toBeNull();
    expect(scratchBorrowReason(borrowers, [NodePath.join(h.m4, "anything")], false)).toContain(
      "could not be read",
    );
  });

  it("follows a linked checks copy's .git file to the shared Git folder", async () => {
    const h = home();
    const borrowed = mkdir(h.m4, "seed", ".git", "objects");
    const common = mkdir(h.user, "main.git");
    const worktreeGitDir = mkdir(common, "worktrees", "copy");
    NodeFS.writeFileSync(NodePath.join(worktreeGitDir, "commondir"), "../..\n");
    mkdir(common, "objects", "info");
    NodeFS.writeFileSync(NodePath.join(common, "objects", "info", "alternates"), `${borrowed}\n`);
    const copy = mkdir(h.baseDir, "verify", "copy");
    NodeFS.writeFileSync(NodePath.join(copy, ".git"), `gitdir: ${worktreeGitDir}\n`);
    const borrowers = await readScratchBorrowers([h.baseDir]);
    expect(scratchBorrowReason(borrowers, [NodePath.join(h.m4, "seed")], false)).toBe(
      BORROWED_OBJECTS_REASON,
    );
  });

  it("reads a checks copy through a symbolic link, and keeps everything when the link is broken", async () => {
    const h = home();
    const borrowed = mkdir(h.m4, "linked", ".git", "objects");
    const elsewhere = mkdir(h.user, "copies", "copy", ".git", "objects", "info");
    NodeFS.writeFileSync(NodePath.join(elsewhere, "alternates"), `${borrowed}\n`);
    mkdir(h.baseDir, "verify");
    NodeFS.symlinkSync(
      NodePath.join(h.user, "copies", "copy"),
      NodePath.join(h.baseDir, "verify", "copy"),
    );
    const borrowers = await readScratchBorrowers([h.baseDir]);
    expect(scratchBorrowReason(borrowers, [NodePath.join(h.m4, "linked")], false)).toBe(
      BORROWED_OBJECTS_REASON,
    );
    NodeFS.symlinkSync(NodePath.join(h.user, "gone"), NodePath.join(h.baseDir, "verify", "broken"));
    const broken = await readScratchBorrowers([h.baseDir]);
    expect(scratchBorrowReason(broken, [NodePath.join(h.m5, "anything")], false)).toContain(
      "could not be read",
    );
  });

  it("follows a chain of alternates into a scratch folder", async () => {
    const h = home();
    const seed = mkdir(h.m5, "seed", ".git", "objects");
    // The copy borrows from a cache, which borrows from the scratch folder.
    const cache = mkdir(h.user, "cache.git", "objects");
    mkdir(cache, "info");
    NodeFS.writeFileSync(NodePath.join(cache, "info", "alternates"), `${seed}\n`);
    const info = mkdir(h.baseDir, "verify", "copy", ".git", "objects", "info");
    NodeFS.writeFileSync(NodePath.join(info, "alternates"), `${cache}\n`);
    const borrowers = await readScratchBorrowers([h.baseDir]);
    expect(borrowers.unreadable).toBeNull();
    expect(scratchBorrowReason(borrowers, [NodePath.join(h.m5, "seed")], false)).toBe(
      BORROWED_OBJECTS_REASON,
    );
  });
});

const testLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-scratch-roots-" })),
  Layer.provideMerge(NodeServices.layer),
);

const settings = {
  storageCleanup: { homeSizeWarningGb: null, scratchAfterDays: 14 },
} as unknown as ServerSettings;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"]
      .concat(args)
      .slice(),
    { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  );

/** A home whose machine roots hold one old folder per case. */
function guardHome() {
  const h = home();
  const put = (root: string, name: string, file = "run.log") => {
    const dir = mkdir(root, name);
    NodeFS.writeFileSync(NodePath.join(dir, file), "x");
    return dir;
  };
  // Same names in two roots: each decided in its own root.
  put(h.primary, "plain");
  put(h.m4, "plain");
  put(h.m5, "plain");
  put(h.m4, "shots", "Screen.png");
  const big = NodePath.join(mkdir(h.m4, "big"), "dump.dat");
  NodeFS.closeSync(NodeFS.openSync(big, "w"));
  NodeFS.truncateSync(big, 600e6);
  const dirty = mkdir(h.m4, "dirty");
  git(dirty, "init", "-q");
  NodeFS.writeFileSync(NodePath.join(dirty, "notes.md"), "draft");
  // Hand-written work with no Git, no media and little data: scripts, notes and a config backup.
  const handWork = (root: string) => {
    const dir = put(root, "setup", "install-x.sh");
    NodeFS.writeFileSync(NodePath.join(dir, "notes.md"), "steps\n");
    NodeFS.writeFileSync(NodePath.join(mkdir(dir, "backup"), "config.toml"), "token = 1\n", {
      mode: 0o600,
    });
  };
  handWork(h.primary);
  handWork(h.m4);
  // Only a package install and an empty folder: the one kind of folder the pass removes.
  const deps = mkdir(h.primary, "deps");
  NodeFS.writeFileSync(NodePath.join(mkdir(deps, "node_modules", "pkg"), "index.js"), "x");
  mkdir(deps, "empty");
  const busy = put(h.m4, "busy");
  put(h.m4, "owned");
  // Kept and 2 MB of real data: the held size must include machine roots.
  NodeFS.writeFileSync(NodePath.join(mkdir(h.m5, "borrowed"), "data.bin"), Buffer.alloc(2e6, 1));
  const info = mkdir(h.baseDir, "verify", "copy", ".git", "objects", "info");
  NodeFS.writeFileSync(
    NodePath.join(info, "alternates"),
    `${NodePath.join(h.m5, "borrowed", ".git", "objects")}\n`,
  );
  put(h.unknown, "plain");
  put(h.linkedTarget, "plain");
  const builtAt = NodeFS.statSync(h.m4).ctimeMs;
  return { ...h, busy, builtAt, later: builtAt + 21 * DAY };
}

/** What the guard needs of a test home. */
type GuardHome = Pick<ReturnType<typeof guardHome>, "baseDir" | "user" | "busy">;

const buildGuard = (
  h: GuardHome,
  /** Runs as each lease is taken, before the last checks. */
  onLease: Effect.Effect<void> = Effect.void,
  /** Owners and process folders a test adds after the pass, read at every check. */
  live: { readonly owned: Set<string>; readonly cwds: Array<string> } = {
    owned: new Set(),
    cwds: [],
  },
) =>
  Effect.gen(function* () {
    const removals: Array<CleanupRemoval> = [];
    const published: Array<StorageHomeUsage> = [];
    const guard = yield* makeHomeUsageGuard({
      baseDir: h.baseDir,
      stateDir: NodePath.join(h.baseDir, "userdata"),
      worktreesDir: NodePath.join(h.baseDir, "worktrees"),
      logsDir: NodePath.join(h.baseDir, "userdata", "logs"),
      foldCase: false,
      userHome: h.user,
      publish: (usage) => Effect.sync(() => void published.push(usage)),
      processCwds: Effect.sync(() => [NodePath.join(h.busy, "deep"), ...live.cwds]),
      isOwned: (path) =>
        Effect.sync(() => NodePath.basename(path) === "owned" || live.owned.has(path)),
      anotherInstance: Effect.succeed(null),
      guardRemoval: (_path, effect) => Effect.andThen(onLease, effect),
      recordRemovals: (entries) => Effect.sync(() => void removals.push(...entries)),
    });
    return { guard, removals, published };
  });

const readOffers = (h: Pick<GuardHome, "baseDir">) =>
  (
    JSON.parse(
      NodeFS.readFileSync(NodePath.join(h.baseDir, "userdata", SCRATCH_OFFERS_FILE), "utf8"),
    ) as { offers: Array<{ path: string; reasons: Array<string>; detail: string }> }
  ).offers;

const offeredNames = (h: Pick<GuardHome, "baseDir">) =>
  Object.fromEntries(
    readOffers(h).map((offer) => [NodePath.relative(h.baseDir, offer.path), offer.reasons]),
  );

describe.skipIf(HostProcessPlatform.defaultValue() === "win32")(
  "scratch retention over every root",
  () => {
    EffectVitest.it.effect(
      "removes old folders only in the primary root, offers every old folder of a machine root, keeps used, owned and borrowed ones",
      () =>
        Effect.gen(function* () {
          const h = guardHome();
          const { guard, removals, published } = yield* buildGuard(h);

          // Recent activity: two days after the folders changed, nothing goes.
          yield* guard.run(settings, h.builtAt + 2 * DAY);
          expect(removals).toEqual([]);
          const m4Folders = ["big", "busy", "dirty", "owned", "plain", "setup", "shots"];
          expect(NodeFS.readdirSync(h.m4).toSorted()).toEqual(m4Folders);

          yield* guard.run(settings, h.later);
          // The primary root loses only the folder of installs; folders with
          // files of their own are offered. Nothing in a machine root is
          // removed or recorded.
          expect(
            removals
              .map((entry) => [entry.rule, NodePath.relative(h.baseDir, entry.path)])
              .toSorted(),
          ).toEqual([["scratch", "scratch/deps"]]);
          for (const entry of removals) expect(entry.apparentBytes).toBeGreaterThan(0);
          expect(NodeFS.readdirSync(h.primary).toSorted()).toEqual(["plain", "setup"]);
          expect(NodeFS.readdirSync(h.m4).toSorted()).toEqual(m4Folders);
          expect(NodeFS.readdirSync(h.m5).toSorted()).toEqual(["borrowed", "plain"]);
          expect(NodeFS.existsSync(NodePath.join(h.m4, "setup", "backup", "config.toml"))).toBe(
            true,
          );
          // Every old machine-root folder is offered with its root; used, owned
          // and borrowed ones are not.
          expect(offeredNames(h)).toEqual({
            "scratch/plain": ["own-files"],
            "scratch/setup": ["own-files"],
            "m4/scratch/big": ["machine-scratch", "large"],
            "m4/scratch/dirty": ["machine-scratch", "git-work"],
            "m4/scratch/plain": ["machine-scratch"],
            "m4/scratch/setup": ["machine-scratch"],
            "m4/scratch/shots": ["machine-scratch", "media"],
            "m5/scratch/plain": ["machine-scratch"],
          });
          const detailOf = (relative: string) =>
            readOffers(h).find((offer) => offer.path === NodePath.join(h.baseDir, relative))
              ?.detail ?? "";
          expect(detailOf("m4/scratch/setup")).toContain("m4 machine's scratch folder");
          expect(detailOf("m4/scratch/setup")).toContain("only copy of scripts");
          expect(detailOf("m5/scratch/plain")).toContain("m5 machine's scratch folder");
          expect(detailOf("m4/scratch/shots")).toContain("media or evidence file");
          // Unknown and linked scratch folders are never touched or offered.
          expect(NodeFS.existsSync(NodePath.join(h.unknown, "plain"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(h.linkedTarget, "plain"))).toBe(true);
          // Reclaim's held size counts every root.
          const scratchPart = published.at(-1)?.parts.find((part) => part.key === "scratch");
          expect(scratchPart?.bytes).toBeGreaterThanOrEqual(2e6);
          expect(published.at(-1)?.parts.some((part) => part.key.startsWith("scratch:"))).toBe(
            false,
          );
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "keeps an old unowned primary folder of scripts, notes and a config backup and offers it as files of its own",
      () =>
        Effect.gen(function* () {
          const h = home();
          const setup = mkdir(h.primary, "setup");
          NodeFS.writeFileSync(NodePath.join(setup, "install-x.sh"), "x");
          NodeFS.writeFileSync(NodePath.join(setup, "notes.md"), "steps\n");
          NodeFS.writeFileSync(NodePath.join(mkdir(setup, "backup"), "config.toml"), "token = 1\n");
          const guardHomeOf = { ...h, busy: mkdir(h.user, "busy") };
          const { guard, removals } = yield* buildGuard(guardHomeOf);

          yield* guard.run(settings, NodeFS.statSync(setup).ctimeMs + 21 * DAY);
          expect(removals).toEqual([]);
          expect(NodeFS.existsSync(NodePath.join(setup, "install-x.sh"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(setup, "notes.md"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(setup, "backup", "config.toml"))).toBe(true);
          expect(offeredNames(h)).toEqual({ "scratch/setup": ["own-files"] });
          expect(readOffers(h)[0]?.detail).toMatch(
            /^It holds files of its own that may be the only copy, such as (install-x\.sh|notes\.md), so it is never removed automatically\.$/,
          );
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "removes an offered primary folder of its own files on request, with its checks, and records no automatic removal for it",
      () =>
        Effect.gen(function* () {
          const h = guardHome();
          const live = { owned: new Set<string>(), cwds: new Array<string>() };
          const { guard, removals } = yield* buildGuard(h, Effect.void, live);
          yield* guard.run(settings, h.later);
          yield* TestClock.setTime(h.later);
          const setup = NodePath.join(h.primary, "setup");
          expect(offeredNames(h)["scratch/setup"]).toEqual(["own-files"]);
          expect(removals.some((entry) => entry.path === setup)).toBe(false);

          // A process works in it now.
          live.cwds.push(NodePath.join(setup, "backup"));
          expect(yield* guard.removeOffered(setup)).toMatchObject({
            removed: false,
            reason: expect.stringContaining("a running process"),
          });
          expect(NodeFS.existsSync(setup)).toBe(true);
          live.cwds.length = 0;

          const result = yield* guard.removeOffered(setup);
          expect(result.removed).toBe(true);
          expect(result.bytes).toBeGreaterThan(0);
          expect(NodeFS.existsSync(setup)).toBe(false);
          expect(offeredNames(h)["scratch/setup"]).toBeUndefined();
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "offers, never removes, old folders of a primary root that really is a machine scratch folder",
      () =>
        Effect.gen(function* () {
          const user = tempDir("scratch-linked-primary-");
          const baseDir = mkdir(user, ".specwithcode");
          mkdir(baseDir, "userdata");
          // The Scratch project's folder is a link to the m5 machine's scratch folder.
          const m5 = mkdir(baseDir, "m5", "scratch");
          NodeFS.symlinkSync(m5, NodePath.join(baseDir, "scratch"));
          const setup = mkdir(m5, "setup");
          NodeFS.writeFileSync(NodePath.join(setup, "install-x.sh"), "x");
          NodeFS.writeFileSync(
            NodePath.join(mkdir(setup, "backup"), "config.toml"),
            "token = 1\n",
            {
              mode: 0o600,
            },
          );
          const h = { baseDir, user, busy: mkdir(user, "busy") };
          const { guard, removals } = yield* buildGuard(h);

          yield* guard.run(settings, NodeFS.statSync(setup).ctimeMs + 21 * DAY);
          expect(removals).toEqual([]);
          expect(NodeFS.existsSync(NodePath.join(setup, "backup", "config.toml"))).toBe(true);
          expect(offeredNames(h)).toEqual({ "m5/scratch/setup": ["machine-scratch"] });
          expect(readOffers(h)[0]?.detail).toContain("m5 machine's scratch folder");
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "on a fleet install offers old folders of its own machine scratch folder and of the home's, naming no machine for the home's",
      () =>
        Effect.gen(function* () {
          const user = tempDir("scratch-fleet-");
          const home = mkdir(user, ".specwithcode");
          // The install lives in <home>/m4; the home holds no install of its own.
          const baseDir = mkdir(home, "m4");
          mkdir(baseDir, "userdata");
          const setup = mkdir(baseDir, "scratch", "setup");
          NodeFS.writeFileSync(NodePath.join(setup, "install-x.sh"), "x");
          const shared = mkdir(home, "scratch", "plain");
          NodeFS.writeFileSync(NodePath.join(shared, "notes.md"), "x");
          const h = { baseDir, user, busy: mkdir(user, "busy") };
          const { guard, removals } = yield* buildGuard(h);

          yield* guard.run(settings, NodeFS.statSync(shared).ctimeMs + 21 * DAY);
          expect(removals).toEqual([]);
          expect(NodeFS.existsSync(NodePath.join(setup, "install-x.sh"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(shared, "notes.md"))).toBe(true);
          const details = Object.fromEntries(
            readOffers(h).map((offer) => [NodePath.relative(home, offer.path), offer.detail]),
          );
          expect(Object.keys(details).toSorted()).toEqual(["m4/scratch/setup", "scratch/plain"]);
          expect(details["m4/scratch/setup"]).toContain("the m4 machine's scratch folder");
          expect(details["scratch/plain"]).toContain("Old work in a shared scratch folder.");
          expect(details["scratch/plain"]).not.toContain("machine's");
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "removes an offer from a machine root on request, and refuses a parent that is no root",
      () =>
        Effect.gen(function* () {
          const h = guardHome();
          const { guard } = yield* buildGuard(h);
          yield* guard.run(settings, h.later);
          yield* TestClock.setTime(h.later);

          const offersPath = NodePath.join(h.baseDir, "userdata", SCRATCH_OFFERS_FILE);
          const state = JSON.parse(NodeFS.readFileSync(offersPath, "utf8"));
          const template = state.offers[0];
          // An unknown folder's scratch folder and a folder nested in a root are no roots.
          const foreign = NodePath.join(h.unknown, "plain");
          const nested = mkdir(h.m4, "dirty", "inner");
          state.offers.push({ ...template, path: foreign }, { ...template, path: nested });
          NodeFS.writeFileSync(offersPath, JSON.stringify(state));
          for (const path of [foreign, nested]) {
            const refused = yield* guard.removeOffered(path);
            expect(refused).toMatchObject({
              removed: false,
              reason: "it is not directly in the scratch folder",
            });
            expect(NodeFS.existsSync(path)).toBe(true);
          }

          const shots = NodePath.join(h.m4, "shots");
          const result = yield* guard.removeOffered(shots);
          expect(result.removed).toBe(true);
          expect(NodeFS.existsSync(shots)).toBe(false);
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "removes an offered machine-root folder of scripts on request only after its owner and process checks pass again",
      () =>
        Effect.gen(function* () {
          const h = guardHome();
          const live = { owned: new Set<string>(), cwds: new Array<string>() };
          const { guard, removals } = yield* buildGuard(h, Effect.void, live);
          yield* guard.run(settings, h.later);
          yield* TestClock.setTime(h.later);
          const setup = NodePath.join(h.m4, "setup");
          expect(offeredNames(h)["m4/scratch/setup"]).toEqual(["machine-scratch"]);

          // A thread took the folder since the pass.
          live.owned.add(setup);
          expect(yield* guard.removeOffered(setup)).toMatchObject({
            removed: false,
            reason: "a thread, session, terminal or project uses it",
          });
          expect(NodeFS.existsSync(setup)).toBe(true);
          live.owned.clear();

          // A process works in it now.
          live.cwds.push(NodePath.join(setup, "backup"));
          expect(yield* guard.removeOffered(setup)).toMatchObject({
            removed: false,
            reason: expect.stringContaining("a running process"),
          });
          expect(NodeFS.existsSync(setup)).toBe(true);
          live.cwds.length = 0;

          const result = yield* guard.removeOffered(setup);
          expect(result.removed).toBe(true);
          expect(result.bytes).toBeGreaterThan(0);
          expect(NodeFS.existsSync(setup)).toBe(false);
          // The same-named folder in the other root is untouched, and the
          // automatic pass recorded no machine-root removal.
          expect(NodeFS.existsSync(NodePath.join(h.m5, "plain"))).toBe(true);
          expect(removals.every((entry) => NodePath.dirname(entry.path) === h.primary)).toBe(true);
          expect(offeredNames(h)["m4/scratch/setup"]).toBeUndefined();
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect(
      "refuses an offered machine-root folder when another install appears before the last checks",
      () =>
        Effect.gen(function* () {
          const h = guardHome();
          const lab = NodePath.join(h.baseDir, "lab", "userdata");
          let armed = false;
          const { guard, removals } = yield* buildGuard(
            h,
            Effect.sync(() => {
              if (armed) NodeFS.mkdirSync(lab, { recursive: true });
            }),
          );
          yield* guard.run(settings, h.later);
          yield* TestClock.setTime(h.later);
          // The primary root is this install's own; the machine roots stay.
          expect(removals.map((entry) => NodePath.relative(h.baseDir, entry.path))).toEqual([
            "scratch/deps",
          ]);
          // An install appears while the request waits for the lease.
          armed = true;
          const plain = NodePath.join(h.m4, "plain");
          const result = yield* guard.removeOffered(plain);
          expect(result.removed).toBe(false);
          expect(result.reason).toContain("no longer a scratch root");
          expect(NodeFS.existsSync(plain)).toBe(true);
        }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect("records which scratch roots the scratch part was summed from", () =>
      Effect.gen(function* () {
        const h = guardHome();
        const { guard, published } = yield* buildGuard(h);
        yield* guard.run(settings, h.builtAt + 2 * DAY);
        expect(published.at(-1)?.parts.some((part) => part.key === "scratch")).toBe(true);
        // The roots are recorded, so the next measurement compares like with like.
        const state = JSON.parse(
          NodeFS.readFileSync(NodePath.join(h.baseDir, "userdata", "home-usage.json"), "utf8"),
        ) as { scratchRoots?: Array<string> };
        expect(state.scratchRoots).toEqual(["scratch", "scratch:m4/scratch", "scratch:m5/scratch"]);
      }).pipe(Effect.provide(testLayer)),
    );

    EffectVitest.it.effect("refuses an offered folder a checks copy started borrowing from", () =>
      Effect.gen(function* () {
        const h = guardHome();
        const { guard } = yield* buildGuard(h);
        yield* guard.run(settings, h.later);
        yield* TestClock.setTime(h.later);
        const dirty = NodePath.join(h.m4, "dirty");
        const info = mkdir(h.baseDir, "verify", "late", ".git", "objects", "info");
        NodeFS.writeFileSync(
          NodePath.join(info, "alternates"),
          `${NodePath.join(dirty, ".git", "objects")}\n`,
        );
        const result = yield* guard.removeOffered(dirty);
        expect(result).toMatchObject({ removed: false, reason: BORROWED_OBJECTS_REASON });
        expect(NodeFS.existsSync(dirty)).toBe(true);
      }).pipe(Effect.provide(testLayer)),
    );
  },
);
