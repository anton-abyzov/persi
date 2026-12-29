/**
 * Sends the drain's interrupts (`ServiceUpdatePreparation` stop rounds) to
 * every thread at once instead of one run after another.
 *
 * Each command is a local write: it records the interrupt request with the
 * update as its cause and queues the provider's interrupt in the outbox, whose
 * worker talks to the provider. So nothing here reaches a provider directly,
 * and threads do not depend on each other. Runs of one thread keep their
 * order, and a thread whose interrupt was refused gets a Stop after its own
 * interrupts, as before. A command that fails is logged by the caller and does
 * not hold back the others. A command that hangs is not waited on past
 * `until`: it is never interrupted, so a late write still lands, and a run it
 * did not stop is ended by the forced end that follows.
 *
 * @module ServiceUpdateParallelStop
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/**
 * Threads stopped at once. Each command loads its thread and writes one
 * transaction; the cap keeps a machine with dozens of threads from loading
 * them all together, and is above the handful of turns a machine usually runs.
 */
export const STOP_CONCURRENCY = 8;

export interface RunToStop {
  readonly threadId: string;
  readonly runId: string;
}

/** Runs by thread, each run once, in the order they were read. */
export const groupByThread = (
  runs: ReadonlyArray<RunToStop>,
): ReadonlyArray<{ readonly threadId: string; readonly runIds: ReadonlyArray<string> }> => {
  const seen = new Set<string>();
  const groups = new Map<string, Array<string>>();
  for (const run of runs) {
    if (seen.has(run.runId)) continue;
    seen.add(run.runId);
    const group = groups.get(run.threadId) ?? [];
    group.push(run.runId);
    groups.set(run.threadId, group);
  }
  return [...groups].map(([threadId, runIds]) => ({ threadId, runIds }));
};

/**
 * Interrupts `runs`, threads in parallel, and Stops each thread with a refused
 * interrupt. `interrupt` answers whether it was accepted and must not fail;
 * neither may `stop`. Waits at most until `until` (at least `minWaitMs`).
 */
export const stopRunsInParallel = <R>(input: {
  readonly runs: ReadonlyArray<RunToStop>;
  readonly interrupt: (run: RunToStop) => Effect.Effect<boolean, never, R>;
  readonly stop: (threadId: string) => Effect.Effect<void, never, R>;
  readonly until: number;
  readonly minWaitMs: number;
}) =>
  Effect.gen(function* () {
    const groups = groupByThread(input.runs);
    if (groups.length === 0) return;
    const stopThread = (group: (typeof groups)[number]) =>
      Effect.gen(function* () {
        let refused = false;
        for (const runId of group.runIds) {
          if (!(yield* input.interrupt({ threadId: group.threadId, runId }))) refused = true;
        }
        if (refused) yield* input.stop(group.threadId);
      });
    const fiber = yield* Effect.forEach(groups, stopThread, {
      concurrency: STOP_CONCURRENCY,
      discard: true,
    }).pipe(Effect.forkDetach);
    const now = yield* Clock.currentTimeMillis;
    const waitMs = Math.max(input.minWaitMs, input.until - now);
    const done = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(Duration.millis(waitMs)));
    if (done._tag === "None")
      yield* Effect.logWarning("service-update.prepare.stop-commands-late", {
        threads: groups.length,
      });
  });
