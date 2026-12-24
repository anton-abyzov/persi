// @effect-diagnostics nodeBuiltinImport:off - homes of several accounts in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import * as Effect from "effect/Effect";

import {
  LIVE_PATHS_STALE_MS,
  livePathsOrFail,
  otherHomeUses,
  otherHomesUsingFolder,
  publishLivePaths,
  readOtherHomesLivePaths,
} from "./accountLivePaths.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function makeRoot(accounts: ReadonlyArray<string>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-account-live-paths-"));
  roots.push(root);
  NodeFS.mkdirSync(NodePath.join(root, "userdata"));
  for (const id of accounts) {
    NodeFS.mkdirSync(NodePath.join(root, "accounts", id, "userdata"), { recursive: true });
    // A home whose server has run: its database may bind folders.
    NodeFS.writeFileSync(NodePath.join(root, "accounts", id, "userdata", "statev2.sqlite"), "");
  }
  return root;
}

const NOW = 1_800_000_000_000;
const clone = (root: string) => [
  { paths: [NodePath.join(root, "repo", "scratch", "c1")], owner: "thread t1" },
];

describe("live paths of the other account homes", () => {
  it("writes and needs nothing with one account", () => {
    const root = makeRoot([]);
    publishLivePaths(root, clone(root), NOW);
    expect(NodeFS.existsSync(NodePath.join(root, "accounts"))).toBe(false);
    expect(readOtherHomesLivePaths(root, NOW)).toEqual({ ok: true, livePaths: [] });
  });

  it("keeps what each other home uses, and removes nothing while one has not said", () => {
    const root = makeRoot(["b2"]);
    const b2 = NodePath.join(root, "accounts", "b2");
    // b2 has not published yet: main must not sweep.
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(false);
    publishLivePaths(b2, clone(root), NOW);
    expect(readOtherHomesLivePaths(root, NOW)).toEqual({
      ok: true,
      livePaths: [{ paths: clone(root)[0]!.paths, owner: "account b2: thread t1" }],
    });
    // b2 sees main as another home too.
    expect(readOtherHomesLivePaths(b2, NOW).ok).toBe(false);
    publishLivePaths(root, [], NOW);
    expect(readOtherHomesLivePaths(b2, NOW)).toEqual({ ok: true, livePaths: [] });

    // Stale while b2's server runs.
    const record = { pid: process.pid };
    NodeFS.writeFileSync(
      NodePath.join(b2, "userdata", "server-runtime.json"),
      JSON.stringify(record),
    );
    expect(readOtherHomesLivePaths(root, NOW + LIVE_PATHS_STALE_MS).ok).toBe(false);
    NodeFS.writeFileSync(NodePath.join(root, "accounts", "live-paths", "b2.json"), "{");
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(false);
  });

  it("shares the app's folder when the main account is the installed service", () => {
    const root = makeRoot(["b2"]);
    const service = NodePath.join(root, "identity-a");
    NodeFS.mkdirSync(service);
    const list = JSON.stringify({ entries: [{ id: "main" }, { id: "b2" }] });
    NodeFS.writeFileSync(NodePath.join(root, "userdata", "accounts.json"), list);
    // Without the service's receipt the folder above is some other program's.
    expect(readOtherHomesLivePaths(service, NOW)).toEqual({ ok: true, livePaths: [] });
    NodeFS.writeFileSync(NodePath.join(service, "installation.json"), "{}");
    expect(readOtherHomesLivePaths(service, NOW).ok).toBe(false);
    publishLivePaths(service, clone(root), NOW);
    expect(readOtherHomesLivePaths(NodePath.join(root, "accounts", "b2"), NOW)).toMatchObject({
      ok: true,
      livePaths: [{ owner: "account main: thread t1" }],
    });
  });

  it("leaves out an account removed from the app's list", () => {
    const root = makeRoot(["b2", "c3"]);
    publishLivePaths(NodePath.join(root, "accounts", "b2"), [], NOW);
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(false);
    NodeFS.writeFileSync(
      NodePath.join(root, "userdata", "accounts.json"),
      JSON.stringify({ entries: [{ id: "main" }, { id: "b2" }] }),
    );
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(true);
  });

  it("needs nothing from a home that never held data, but waits while its server may run", () => {
    // An "Add account" cancelled before its server started: an empty home, still on the list.
    const root = makeRoot([]);
    const slot = NodePath.join(root, "accounts", "e6");
    NodeFS.mkdirSync(NodePath.join(slot, "userdata"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "userdata", "accounts.json"),
      JSON.stringify({
        entries: [
          { id: "main", profile: null },
          { id: "e6", profile: null },
        ],
      }),
    );
    expect(readOtherHomesLivePaths(root, NOW)).toEqual({ ok: true, livePaths: [] });
    const record = NodePath.join(slot, "userdata", "server-runtime.json");
    NodeFS.writeFileSync(record, JSON.stringify({ pid: process.pid }));
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(false);
    NodeFS.rmSync(record);
    // A database, removed from the list or not, may still bind folders.
    NodeFS.writeFileSync(NodePath.join(slot, "userdata", "statev2.sqlite"), "");
    expect(readOtherHomesLivePaths(root, NOW).ok).toBe(false);
  });

  it("keeps a worktree another home uses, but not for a project around it", () => {
    const root = makeRoot(["b2"]);
    const project = NodePath.join(root, "code");
    const worktree = NodePath.join(project, "wt", "a");
    publishLivePaths(
      NodePath.join(root, "accounts", "b2"),
      [
        { paths: [project], owner: `project ${project}` },
        { paths: [NodePath.join(worktree, "src")], owner: "agent session" },
      ],
      NOW,
    );
    const others = readOtherHomesLivePaths(root, NOW);
    expect(otherHomeUses(others, worktree, false)).toBe(true);
    expect(otherHomeUses(others, NodePath.join(project, "wt", "b"), false)).toBe(false);
    expect(otherHomeUses({ ok: false, reason: "unknown" }, worktree, false)).toBe(true);
  });

  it.effect("fails a sweep's fresh look once the other homes turn unreadable", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(livePathsOrFail({ ok: false, reason: "gone" }));
      expect(error.message).toBe("gone, so nothing is removed");
      expect(yield* livePathsOrFail({ ok: true, livePaths: [] })).toEqual([]);
    }),
  );

  it("publishes the real path of a linked folder, which other homes' candidates use", () => {
    const root = makeRoot(["b2"]);
    const real = NodePath.join(root, "volume", "wt");
    NodeFS.mkdirSync(NodePath.join(real, "feat-x"), { recursive: true });
    const link = NodePath.join(root, "worktrees");
    NodeFS.symlinkSync(real, link);
    publishLivePaths(
      NodePath.join(root, "accounts", "b2"),
      [{ paths: [NodePath.join(link, "feat-x")], owner: "thread t1" }],
      NOW,
    );
    const others = readOtherHomesLivePaths(root, NOW);
    expect(otherHomeUses(others, NodePath.join(NodeFS.realpathSync(real), "feat-x"), false)).toBe(
      true,
    );
  });

  it("trusts a stale list of an extra account whose server is not running", () => {
    const root = makeRoot(["b2"]);
    const b2 = NodePath.join(root, "accounts", "b2");
    publishLivePaths(b2, clone(root), NOW);
    const later = NOW + LIVE_PATHS_STALE_MS;
    // No runtime record: b2 stopped and cannot have changed what it keeps.
    expect(readOtherHomesLivePaths(root, later)).toMatchObject({ ok: true });
    // A record naming a live process: b2 runs and has not published.
    const record = NodePath.join(b2, "userdata", "server-runtime.json");
    NodeFS.writeFileSync(record, JSON.stringify({ pid: process.pid }));
    expect(readOtherHomesLivePaths(root, later).ok).toBe(false);
    NodeFS.writeFileSync(record, "{");
    expect(readOtherHomesLivePaths(root, later).ok).toBe(false);
    // The main account may be the installed service: its stale list never counts.
    publishLivePaths(root, [], NOW);
    expect(readOtherHomesLivePaths(b2, later).ok).toBe(false);
  });

  it("names the homes with a project at, in or around a folder, and those not known", () => {
    const root = makeRoot(["b2", "c3"]);
    const umbrella = NodePath.join(root, "Umb");
    const nested = NodePath.join(umbrella, "repos", "app");
    // Only one account: nothing to say.
    expect(otherHomesUsingFolder(makeRoot([]), [nested], false)).toEqual({
      using: [],
      unknown: [],
    });
    publishLivePaths(
      NodePath.join(root, "accounts", "b2"),
      [
        { paths: [umbrella], owner: `project ${umbrella}` },
        { paths: [NodePath.join(root, "other", "wt")], owner: "thread t1" },
      ],
      NOW - 10 * LIVE_PATHS_STALE_MS,
    );
    // b2's list is stale and still counts; c3 has data but no file, so it is not known.
    expect(otherHomesUsingFolder(root, [nested], false)).toEqual({
      using: ["b2"],
      unknown: ["c3"],
    });
    const b2 = NodePath.join(root, "accounts", "b2");
    expect(otherHomesUsingFolder(b2, [umbrella], false)).toEqual({
      using: [],
      unknown: ["c3", "main"],
    });
    publishLivePaths(NodePath.join(root, "accounts", "c3"), [], NOW);
    // b2's project is inside the folder, or the folder differs only in case.
    expect(otherHomesUsingFolder(root, [root], false).using).toEqual(["b2"]);
    expect(otherHomesUsingFolder(root, [umbrella.toLowerCase()], true).using).toEqual(["b2"]);
    expect(otherHomesUsingFolder(root, [umbrella.toLowerCase()], false).using).toEqual([]);
    // A chat's folder is not a project.
    expect(otherHomesUsingFolder(root, [NodePath.join(root, "other")], false).using).toEqual([]);
    // An account taken off the menu works nowhere, whatever its old file says.
    const list = { entries: [{ id: "main" }, { id: "b2", removed: true }, { id: "c3" }] };
    const listFile = NodePath.join(root, "userdata", "accounts.json");
    NodeFS.writeFileSync(listFile, JSON.stringify(list));
    expect(otherHomesUsingFolder(root, [nested], false).using).toEqual([]);
    NodeFS.rmSync(listFile);
    NodeFS.writeFileSync(NodePath.join(root, "accounts", "live-paths", "b2.json"), "{");
    expect(otherHomesUsingFolder(root, [nested], false)).toEqual({ using: [], unknown: ["b2"] });
  });
});
