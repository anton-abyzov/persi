// @effect-diagnostics nodeBuiltinImport:off - two account homes in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeLivePathsPublisher, ownLivePaths } from "./accountLivePublisher.ts";

describe("what a home publishes for the other account homes", () => {
  it("includes every stored chat's worktree, as the home's own orphan sweep keeps them", () => {
    const published = ownLivePaths(
      { bindings: { projects: [], threads: [], sessions: [] }, terminalPaths: [] },
      // An archived or deleted chat is left out of the merged-clone sweep's list, not this one.
      [{ worktreePath: "/u/worktrees/feat-x" }, { worktreePath: 7 }, { worktreePath: "rel" }],
    );
    expect(published).toEqual([{ paths: ["/u/worktrees/feat-x"], owner: "stored thread" }]);
  });

  it.effect("publishes a requested change at stop, before the debounce has run out", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-live-publisher-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const home = NodePath.join(root, "accounts", "b2");
      NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
      const stored: Array<{ worktreePath: unknown }> = [];
      const publisher = yield* makeLivePathsPublisher(
        home,
        Effect.succeed({
          bindings: { projects: [], threads: [], sessions: [] },
          terminalPaths: [],
        }),
        Effect.sync(() => [...stored]),
      );
      const file = NodePath.join(root, "accounts", "live-paths", "b2.json");
      const read = () => JSON.parse(NodeFS.readFileSync(file, "utf8")).livePaths;
      const running = yield* Effect.forkChild(publisher.run);
      yield* Effect.yieldNow;
      expect(read()).toEqual([]);
      // A chat gets a worktree and the account quits within the debounce: the test clock never
      // lets it run out.
      stored.push({ worktreePath: "/u/worktrees/feat-y" });
      yield* publisher.request;
      yield* Fiber.interrupt(running);
      expect(read()).toEqual([{ paths: ["/u/worktrees/feat-y"], owner: "stored thread" }]);
    }).pipe(Effect.scoped),
  );
});
