import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import {
  groupByThread,
  STOP_CONCURRENCY,
  stopRunsInParallel,
} from "./ServiceUpdateParallelStop.ts";

describe("groupByThread", () => {
  it("keeps each run once, in its thread's order", () => {
    assert.deepEqual(
      groupByThread([
        { threadId: "t1", runId: "a" },
        { threadId: "t2", runId: "b" },
        { threadId: "t1", runId: "c" },
        { threadId: "t1", runId: "a" },
      ]),
      [
        { threadId: "t1", runIds: ["a", "c"] },
        { threadId: "t2", runIds: ["b"] },
      ],
    );
  });
});

describe("stopRunsInParallel", () => {
  it.live("interrupts a thread's runs in order and Stops it after a refusal", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const until = (yield* Clock.currentTimeMillis) + 1_000;
      yield* stopRunsInParallel({
        runs: [
          { threadId: "t1", runId: "a" },
          { threadId: "t1", runId: "b" },
          { threadId: "t1", runId: "c" },
        ],
        interrupt: (run) =>
          Effect.sync(() => {
            log.push(`interrupt ${run.runId}`);
            return run.runId !== "b";
          }),
        stop: (threadId) => Effect.sync(() => void log.push(`stop ${threadId}`)),
        until,
        minWaitMs: 5,
      });
      assert.deepEqual(log, ["interrupt a", "interrupt b", "interrupt c", "stop t1"]);
    }),
  );

  it.effect("runs no more threads at once than its cap", () =>
    Effect.gen(function* () {
      let inFlight = 0;
      let most = 0;
      yield* stopRunsInParallel({
        runs: Array.from({ length: STOP_CONCURRENCY * 2 }, (_, index) => ({
          threadId: `t${index}`,
          runId: `r${index}`,
        })),
        interrupt: () =>
          Effect.gen(function* () {
            inFlight += 1;
            most = Math.max(most, inFlight);
            for (let turn = 0; turn < 3; turn += 1) yield* Effect.yieldNow;
            inFlight -= 1;
            return true;
          }),
        stop: () => Effect.void,
        until: (yield* Clock.currentTimeMillis) + 2_000,
        minWaitMs: 5,
      });
      assert.equal(most, STOP_CONCURRENCY);
    }),
  );

  it.effect("stops waiting at its time limit and leaves the late command running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const started = yield* Clock.currentTimeMillis;
      const waiting = yield* stopRunsInParallel({
        runs: [{ threadId: "t1", runId: "r1" }],
        interrupt: () =>
          Deferred.await(gate).pipe(
            Effect.andThen(Deferred.succeed(written, undefined)),
            Effect.as(true),
          ),
        stop: () => Effect.void,
        until: started + 30,
        minWaitMs: 5,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(30);
      yield* Fiber.join(waiting);
      assert.equal((yield* Clock.currentTimeMillis) - started, 30);
      assert.isFalse(yield* Deferred.isDone(written));
      // Never interrupted: its write still lands.
      yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(written);
    }),
  );
});
