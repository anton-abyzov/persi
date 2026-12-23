import { assert, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as Fiber from "effect/Fiber";

import { parentIsGone, untilAppIsGone } from "./accountParentWatch.ts";

const probe = (state: { parent: number; alive: boolean }) => ({
  parentPid: () => state.parent,
  isAlive: () => state.alive,
});
const extra = { mode: "desktop", baseDir: "/home/a/.specwithcode/accounts/ab12" };
const main = { mode: "desktop", baseDir: "/home/a/.specwithcode" };

describe("accountParentWatch", () => {
  it("notices a gone parent on each platform", () => {
    assert.isTrue(parentIsGone(7, "darwin", probe({ parent: 1, alive: true })));
    assert.isFalse(parentIsGone(7, "darwin", probe({ parent: 7, alive: true })));
    // The app died before the watch began: the server was already left to init.
    assert.isTrue(parentIsGone(1, "linux", probe({ parent: 1, alive: true })));
    assert.isTrue(parentIsGone(7, "win32", probe({ parent: 7, alive: false })));
    assert.isFalse(parentIsGone(7, "win32", probe({ parent: 7, alive: true })));
  });

  it.effect("stops an extra account's server cleanly, and only then", () =>
    Effect.gen(function* () {
      const state = { parent: 7, alive: true };
      let closed = 0;
      const server = Effect.never.pipe(Effect.ensuring(Effect.sync(() => void (closed += 1))));
      const options = { probe: probe(state), onGone: () => undefined };
      const own = yield* Effect.forkChild(untilAppIsGone(server, extra, options));
      const first = yield* Effect.forkChild(untilAppIsGone(server, main, options));
      yield* TestClock.adjust("5 seconds");
      assert.equal(closed, 0);
      state.parent = 1;
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(own);
      assert.equal(closed, 1);
      yield* Fiber.interrupt(first);
    }).pipe(Effect.provideService(HostProcessPlatform, "darwin")),
  );
});
