// @effect-diagnostics nodeBuiltinImport:off - the module under test is plain async over node:fs.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { RunId, ThreadId } from "@specweave-studio/contracts";
import * as EffectVitest from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "./config.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as IdAllocator from "./orchestration-v2/IdAllocator.ts";
import type { ProviderAdapterV2SessionRuntime } from "./orchestration-v2/ProviderAdapter.ts";
import {
  PRUNED_DEPENDENCIES_FILE,
  PRUNED_ENTRIES_MAX,
  PRUNED_ENTRY_MAX_AGE_MS,
  makePrunedDependencyTurnNotice,
  notePrunedDependencies,
  peekPrunedDependencyNotice,
  takePrunedDependencyNotice,
  withPrunedDependencyNote,
} from "./prunedDependencyNotice.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
let root: string;
let stateDir: string;
let worktrees: string;

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pruned-deps-"));
  stateDir = NodePath.join(root, "state");
  worktrees = NodePath.join(root, "worktrees");
  await NodeFSP.mkdir(NodePath.join(worktrees, "alpha", "web"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(worktrees, "beta"), { recursive: true });
});

afterEach(async () => {
  await NodeFSP.rm(root, { recursive: true, force: true });
});

describe("prunedDependencyNotice", () => {
  it("returns a noted folder once, then nothing", async () => {
    const folder = NodePath.join(worktrees, "alpha");
    await notePrunedDependencies(stateDir, {
      folder,
      paths: [NodePath.join(folder, "node_modules"), "web/dist"],
      now: NOW,
    });
    const notice = await takePrunedDependencyNotice(stateDir, [folder], NOW + 1000);
    expect(notice?.paths).toEqual(["node_modules", "web/dist"]);
    expect(notice?.removedAt).toBe(NOW);
    expect(await takePrunedDependencyNotice(stateDir, [folder], NOW + 2000)).toBeNull();
  });

  it("tells a set folder every member's paths, relative to the set", async () => {
    const set = NodePath.join(worktrees, "set-x");
    await NodeFSP.mkdir(NodePath.join(set, "repo-a"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(set, "repo-b"), { recursive: true });
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(set, "repo-a"),
      paths: ["node_modules"],
      now: NOW,
    });
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(set, "repo-b"),
      paths: ["node_modules", "dist"],
      now: NOW + 1,
    });
    const notice = await takePrunedDependencyNotice(stateDir, [set], NOW + 2);
    expect(notice?.paths.toSorted()).toEqual(
      ["repo-a/node_modules", "repo-b/dist", "repo-b/node_modules"].toSorted(),
    );
    expect(await takePrunedDependencyNotice(stateDir, [set], NOW + 3)).toBeNull();
  });

  it("tells a member only its own paths from an entry for the whole set", async () => {
    const set = NodePath.join(worktrees, "set-y");
    await NodeFSP.mkdir(NodePath.join(set, "repo-a"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(set, "repo-b"), { recursive: true });
    await notePrunedDependencies(stateDir, {
      folder: set,
      paths: ["repo-a/node_modules", "repo-b/dist"],
      now: NOW,
    });
    expect(
      (await takePrunedDependencyNotice(stateDir, [NodePath.join(set, "repo-b")], NOW))?.paths,
    ).toEqual(["dist"]);
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(set, "repo-b")], NOW),
    ).toBeNull();
    expect(
      (await takePrunedDependencyNotice(stateDir, [NodePath.join(set, "repo-a")], NOW))?.paths,
    ).toEqual(["node_modules"]);
    expect(await takePrunedDependencyNotice(stateDir, [set], NOW)).toBeNull();
  });

  it("never matches a sibling folder that only shares a name prefix", async () => {
    await NodeFSP.mkdir(NodePath.join(worktrees, "alpha-2"));
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(worktrees, "alpha"),
      paths: ["node_modules"],
      now: NOW,
    });
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "alpha-2")], NOW),
    ).toBeNull();
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "alpha")], NOW),
    ).not.toBeNull();
  });

  it("clears an entry silently once every listed path is back", async () => {
    const folder = NodePath.join(worktrees, "alpha");
    await notePrunedDependencies(stateDir, { folder, paths: ["node_modules", "dist"], now: NOW });
    await NodeFSP.mkdir(NodePath.join(folder, "node_modules"));
    await NodeFSP.mkdir(NodePath.join(folder, "dist"));
    expect(await takePrunedDependencyNotice(stateDir, [folder], NOW)).toBeNull();
    await NodeFSP.rm(NodePath.join(folder, "dist"), { recursive: true });
    expect(await takePrunedDependencyNotice(stateDir, [folder], NOW)).toBeNull();
  });

  it("drops entries past 90 days and keeps at most the newest 500", async () => {
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(worktrees, "alpha"),
      paths: ["node_modules"],
      now: NOW - PRUNED_ENTRY_MAX_AGE_MS,
    });
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(worktrees, "beta"),
      paths: ["node_modules"],
      now: NOW - PRUNED_ENTRY_MAX_AGE_MS - 1,
    });
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "beta")], NOW),
    ).toBeNull();
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "alpha")], NOW),
    ).not.toBeNull();
    await notePrunedDependencies(stateDir, {
      folder: NodePath.join(worktrees, "beta"),
      paths: ["node_modules"],
      now: NOW - PRUNED_ENTRY_MAX_AGE_MS - 1,
    });
    for (let index = 0; index <= PRUNED_ENTRIES_MAX; index += 1) {
      await notePrunedDependencies(stateDir, {
        folder: NodePath.join(worktrees, `many-${index}`),
        paths: ["node_modules"],
        now: NOW + index,
      });
    }
    const stored = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, PRUNED_DEPENDENCIES_FILE), "utf8"),
    );
    expect(stored.entries).toHaveLength(PRUNED_ENTRIES_MAX);
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "beta")], NOW),
    ).toBeNull();
    expect(
      await takePrunedDependencyNotice(stateDir, [NodePath.join(worktrees, "many-0")], NOW),
    ).toBeNull();
  });

  it("reads a corrupt file as empty and writes over it", async () => {
    await NodeFSP.mkdir(stateDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(stateDir, PRUNED_DEPENDENCIES_FILE), "{not json");
    const folder = NodePath.join(worktrees, "alpha");
    expect(await takePrunedDependencyNotice(stateDir, [folder], NOW)).toBeNull();
    await notePrunedDependencies(stateDir, { folder, paths: ["node_modules"], now: NOW });
    expect((await takePrunedDependencyNotice(stateDir, [folder], NOW))?.paths).toEqual([
      "node_modules",
    ]);
  });

  it("ignores a recorded path that leaves its folder", async () => {
    const folder = NodePath.join(worktrees, "alpha");
    await notePrunedDependencies(stateDir, {
      folder,
      paths: ["../beta/node_modules", "/elsewhere/dist"],
      now: NOW,
    });
    expect(await takePrunedDependencyNotice(stateDir, [folder], NOW)).toBeNull();
  });

  it("takes the first of two folders and leaves the other's entry", async () => {
    const alpha = NodePath.join(worktrees, "alpha");
    const beta = NodePath.join(worktrees, "beta");
    await notePrunedDependencies(stateDir, { folder: alpha, paths: ["node_modules"], now: NOW });
    await notePrunedDependencies(stateDir, { folder: beta, paths: [".next"], now: NOW });
    expect((await takePrunedDependencyNotice(stateDir, [beta, alpha], NOW))?.paths).toEqual([
      ".next",
    ]);
    expect((await takePrunedDependencyNotice(stateDir, [beta, alpha], NOW))?.paths).toEqual([
      "node_modules",
    ]);
  });

  it("never puts the note in front of a command line", () => {
    const notice = { folder: "/w/alpha", paths: ["node_modules"], morePaths: 0, removedAt: NOW };
    expect(withPrunedDependencyNote("/compact", notice)).toBe("/compact");
    expect(withPrunedDependencyNote("Run the tests", notice)).toMatch(
      /^\[Persi: Cleanup removed .*pnpm install\)\.\]\n\nRun the tests$/u,
    );
  });

  describe("at a turn start", () => {
    const written: Array<unknown> = [];
    const turnNotice = (folder: string | null, text: string) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const tell = yield* makePrunedDependencyTurnNotice;
        return yield* tell({
          run: {
            id: RunId.make("run-1"),
            threadId: ThreadId.make("thread-1"),
            ordinal: 2,
            rootNodeId: "node-1" as never,
            providerInstanceId: "provider-1" as never,
          },
          providerThreadId: "provider-thread-1" as never,
          worktreePath: folder,
          text,
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            TestClock.layer(),
            Layer.succeed(EventSink.EventSinkV2, {
              write: (input: { readonly events: ReadonlyArray<unknown> }) =>
                Effect.sync(() => {
                  written.push(...input.events);
                }),
            } as never),
            Layer.succeed(ServerConfig.ServerConfig, { stateDir } as never),
          ),
        ),
      );
    const sessionThat = (startTurn: ProviderAdapterV2SessionRuntime["startTurn"]) =>
      ({ startTurn }) as unknown as ProviderAdapterV2SessionRuntime;
    const start = (session: ProviderAdapterV2SessionRuntime, text: string) =>
      Effect.exit(session.startTurn({ message: { text } } as never));

    beforeEach(() => {
      written.length = 0;
    });

    EffectVitest.it.effect(
      "tells the person and the agent, and clears only after a start carried the note",
      () =>
        Effect.gen(function* () {
          const folder = NodePath.join(worktrees, "alpha");
          yield* Effect.promise(() =>
            notePrunedDependencies(stateDir, { folder, paths: ["node_modules"], now: NOW }),
          );
          const turn = yield* turnNotice(folder, "Run the tests");
          expect(turn.text).toMatch(
            /^\[Persi: Cleanup removed .*: node_modules\. .*\]\n\nRun the tests$/u,
          );
          expect(written).toMatchObject([
            { payload: { type: "system_notice", title: "Dependencies were removed" } },
          ]);

          // A refused start and a start whose text lost the note keep the notice.
          yield* start(
            turn.clearOnDelivery(sessionThat(() => Effect.fail("refused" as never))),
            turn.text,
          );
          yield* start(turn.clearOnDelivery(sessionThat(() => Effect.void)), "a restart note");
          expect(
            yield* Effect.promise(() => peekPrunedDependencyNotice(stateDir, [folder], NOW)),
          ).not.toBeNull();

          yield* start(
            turn.clearOnDelivery(sessionThat(() => Effect.void)),
            `Earlier note\n\n${turn.text}`,
          );
          expect(
            yield* Effect.promise(() => peekPrunedDependencyNotice(stateDir, [folder], NOW)),
          ).toBeNull();
        }),
    );

    EffectVitest.it.effect("keeps a removal noted after the peek for the next turn", () =>
      Effect.gen(function* () {
        const folder = NodePath.join(worktrees, "alpha");
        yield* Effect.promise(() =>
          notePrunedDependencies(stateDir, { folder, paths: ["node_modules"], now: NOW }),
        );
        const turn = yield* turnNotice(folder, "Build it");
        yield* Effect.promise(() =>
          notePrunedDependencies(stateDir, { folder, paths: ["dist"], now: NOW + 5 }),
        );
        yield* start(turn.clearOnDelivery(sessionThat(() => Effect.void)), turn.text);
        expect(
          (yield* Effect.promise(() => peekPrunedDependencyNotice(stateDir, [folder], NOW + 6)))
            ?.paths,
        ).toEqual(["dist", "node_modules"]);
      }),
    );

    EffectVitest.it.effect(
      "leaves the notice for a command turn and a thread without a worktree",
      () =>
        Effect.gen(function* () {
          const folder = NodePath.join(worktrees, "alpha");
          yield* Effect.promise(() =>
            notePrunedDependencies(stateDir, { folder, paths: ["node_modules"], now: NOW }),
          );
          expect((yield* turnNotice(folder, "/compact")).text).toBe("/compact");
          expect((yield* turnNotice(null, "Run the tests")).text).toBe("Run the tests");
          expect(written).toEqual([]);
          expect(
            yield* Effect.promise(() => peekPrunedDependencyNotice(stateDir, [folder], NOW)),
          ).not.toBeNull();
        }),
    );
  });
});
