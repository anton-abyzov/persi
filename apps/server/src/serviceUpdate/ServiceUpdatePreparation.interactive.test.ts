import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as FolderWork from "../fleet/folderTransfer/folderWork.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Cleanup from "./ServiceUpdateCleanup.ts";
import * as Descendants from "./ServiceUpdateDescendants.ts";
import * as Hold from "./ServiceUpdateHold.ts";
import * as Preparation from "./ServiceUpdatePreparation.ts";

/** The columns update.py and this service read, nothing else. */
const schema = [
  `CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, provider_thread_id TEXT, payload_json TEXT, ordinal INTEGER, completed_at TEXT)`,
  `CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, run_id TEXT, thread_id TEXT, node_id TEXT, type TEXT, status TEXT, payload_json TEXT, updated_at TEXT, ordinal INTEGER)`,
  `CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT, kind TEXT DEFAULT 'command')`,
  `CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT, status TEXT, command_id TEXT, effect_type TEXT)`,
  `CREATE TABLE orchestration_v2_projection_provider_sessions (thread_id TEXT, status TEXT)`,
  `CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT, project_id TEXT)`,
  `CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_settings_json TEXT)`,
  `CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, provider_session_id TEXT)`,
  `CREATE TABLE orchestration_v2_projection_provider_turns (provider_thread_id TEXT, provider_turn_id TEXT, ordinal INTEGER, run_attempt_id TEXT)`,
];

/** Fleet and automatic installs: slow enough that a bounded drain is told apart. */
const slow: Preparation.ServiceUpdatePreparationTimings = {
  interruptGraceMs: 1_500,
  settleMs: 40,
  effectGraceMs: 300,
  deadlineMs: 10_000,
  pollMs: 5,
};

/** INTERACTIVE_TIMINGS scaled down. */
const interactive: Preparation.ServiceUpdatePreparationTimings = {
  interruptGraceMs: 40,
  settleMs: 30,
  effectGraceMs: 300,
  deadlineMs: 2_000,
  pollMs: 5,
  sharedEffectGrace: true,
};

interface Fixture {
  readonly dispatched: Array<{
    type: string;
    threadId?: string;
    runId?: string;
    cause?: string;
    reason?: string;
  }>;
  /** Runs before each command is recorded: a slow, blocked or failing orchestrator. */
  readonly beforeDispatch?: (command: { type: string; runId?: string }) => Effect.Effect<void>;
  /** A provider that answers its interrupt: the interrupt ends the run. */
  readonly stopEndsRun?: boolean;
  releasedIdle: number;
  readonly cleanupCalls: Array<string>;
  /** Runs handed to markStoppedForUpdate after a forced end. */
  readonly markedRuns: Array<string>;
  readonly hold?: Hold.ServiceUpdateHoldShape;
  readonly terminals?: { open: number };
  readonly folderWork?: FolderWork.FolderWorkActivity["Service"];
  /** What the process-table look answers, one per look; the last one repeats. */
  readonly leftover?: Array<Option.Option<number>>;
  looks: number;
  readonly timings?: Preparation.ServiceUpdatePreparationTimings;
  readonly interactiveTimings?: Preparation.ServiceUpdatePreparationTimings;
}

const newFixture = (extra: Partial<Fixture> = {}): Fixture => ({
  dispatched: [],
  releasedIdle: 0,
  cleanupCalls: [],
  markedRuns: [],
  looks: 0,
  ...extra,
});

const run = <E>(
  fixture: Fixture,
  body: Effect.Effect<void, E, SqlClient.SqlClient | Preparation.ServiceUpdatePreparation>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const statement of schema) yield* sql.unsafe(statement);
    yield* sql`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'EasyChamp')`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'Fix login', 'p1')`;
    const mocks = Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // A provider that never answers its interrupt: only the forced end settles the turn.
        dispatch: (command) =>
          Effect.gen(function* () {
            const runId = "runId" in command ? { runId: command.runId as string } : {};
            if (fixture.beforeDispatch !== undefined)
              yield* fixture.beforeDispatch({ type: command.type, ...runId });
            const fields = command as {
              readonly threadId?: string;
              readonly cause?: string;
              readonly reason?: string;
            };
            fixture.dispatched.push({
              type: command.type,
              ...runId,
              ...(fields.threadId === undefined ? {} : { threadId: fields.threadId }),
              ...(fields.cause === undefined ? {} : { cause: fields.cause }),
              ...(fields.reason === undefined ? {} : { reason: fields.reason }),
            });
            if (command.type === "run.interrupt" && fixture.stopEndsRun === true)
              yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted'
                WHERE run_id = ${command.runId}`;
            if (command.type === "thread.background-work.settle")
              yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted'
                WHERE thread_id = ${command.threadId} AND status = 'running'`;
          }).pipe(Effect.orDie) as never,
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        release: () => Effect.void as never,
        releaseIdle: () =>
          sql`UPDATE orchestration_v2_projection_provider_sessions SET status = 'stopped'`.pipe(
            Effect.orDie,
            Effect.as(1),
            Effect.tap(() => Effect.sync(() => (fixture.releasedIdle += 1))),
          ),
      }),
      Layer.mock(Cleanup.ServiceUpdateCleanup)({
        markStoppedForUpdate: (input) =>
          Effect.sync(() => {
            fixture.markedRuns.push(...input.runs.map((run) => run.runId));
            return 0;
          }),
        finalizeStuckRuns: () =>
          Effect.gen(function* () {
            fixture.cleanupCalls.push("finalize");
            yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE status = 'waiting'`;
            yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted'
              WHERE status IN ('preparing', 'starting', 'running')`;
            return { interrupted: 0, completed: 0 };
          }).pipe(Effect.orDie),
        listMessageModeRequests: Effect.succeed([]),
        cancelPendingRequests: () =>
          Effect.sync(() => {
            fixture.cleanupCalls.push("requests");
            return 0;
          }),
        reconcileOrphanedSessions: Effect.sync(() => {
          fixture.cleanupCalls.push("sessions");
          return 0;
        }),
        cancelUnsettledEffects: () =>
          Effect.gen(function* () {
            fixture.cleanupCalls.push("effects");
            yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'cancelled'
              WHERE status IS NULL OR status NOT IN ('succeeded', 'failed', 'cancelled')`;
            return [];
          }).pipe(Effect.orDie),
      }),
    );
    const optional = Layer.mergeAll(
      fixture.folderWork === undefined
        ? Layer.empty
        : Layer.succeed(FolderWork.FolderWorkActivity, fixture.folderWork),
      fixture.hold === undefined
        ? Layer.empty
        : Layer.succeed(Hold.ServiceUpdateHold, fixture.hold),
      fixture.terminals === undefined
        ? Layer.empty
        : Layer.mock(TerminalManager.TerminalManager)({
            closeAll: Effect.sync(() => {
              const closed = fixture.terminals!.open;
              fixture.terminals!.open = 0;
              fixture.cleanupCalls.push("terminals");
              return closed;
            }),
            countOpen: Effect.sync(() => fixture.terminals!.open),
          }),
      fixture.leftover === undefined
        ? Layer.empty
        : Layer.succeed(
            Descendants.ServiceUpdateDescendants,
            Descendants.ServiceUpdateDescendants.of({
              countLeftover: Effect.sync(() => {
                const answers = fixture.leftover!;
                const answer = answers[Math.min(fixture.looks, answers.length - 1)]!;
                fixture.looks += 1;
                return answer;
              }),
            }),
          ),
    );
    yield* body.pipe(
      Effect.provide(
        Layer.effect(
          Preparation.ServiceUpdatePreparation,
          Effect.map(
            Preparation.makePartsWithTimings(
              fixture.timings ?? slow,
              fixture.interactiveTimings ?? interactive,
            ),
            (parts) => parts.service,
          ),
        ).pipe(Layer.provide(Layer.merge(mocks, optional))),
      ),
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

/** A hold whose update agent reports a release ready to install. */
const holdFor = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "service-update-interactive-" });
    const agentStatePath = `${dir}/state.json`;
    yield* fs.writeFileString(agentStatePath, JSON.stringify({ status: "downloaded" }));
    return yield* Hold.makeWithOptions({ agentStatePath });
  });

const elapsedSince = (started: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => now - started);

/**
 * `count` running turns, one per thread (t1, t2, ...), each with its provider
 * thread, session and turn, so the forced end can settle them.
 */
const insertTurns = (count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let index = 1; index <= count; index += 1) {
      if (index > 1)
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${`t${index}`}, ${`Task ${index}`}, 'p1')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, provider_thread_id)
        VALUES (${`r${index}`}, ${`t${index}`}, 'running', ${`pt${index}`})`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads VALUES (${`pt${index}`}, ${`session-${index}`})`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns VALUES (${`pt${index}`}, ${`turn-${index}`}, 1, NULL)`;
    }
  });

/**
 * Runs `effect` on the test clock, moving it on by one poll each time the drain
 * sleeps for one. Asynchronous I/O consumes no virtual time.
 */
const onPollClock = <A, E, R>(pollMs: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const ticks = yield* Queue.unbounded<void>();
    const clock = yield* Clock.Clock;
    const pollingClock: Clock.Clock = {
      ...clock,
      sleep: (duration) =>
        Effect.gen(function* () {
          const sleeper = yield* Effect.forkChild(clock.sleep(duration));
          if (Duration.toMillis(duration) === pollMs) yield* Queue.offer(ticks, undefined);
          yield* Fiber.join(sleeper);
        }),
    };
    const driver = yield* Effect.forkChild(
      Effect.forever(Queue.take(ticks).pipe(Effect.andThen(TestClock.adjust(pollMs)))),
    );
    const result = yield* effect.pipe(
      Effect.provideService(Clock.Clock, pollingClock),
      Effect.forkChild,
      Effect.flatMap(Fiber.join),
    );
    yield* Fiber.interrupt(driver);
    return result;
  });

describe("leftoverDescendants", () => {
  const table = Descendants.parseDescendantTable(
    [
      "  100     1 /Applications/SpecWithCode.app/specweave-studio",
      "  101   100 /usr/bin/caffeinate",
      "  102   100 /Users/a/.specwithcode/tools/chrome-headless-shell/mac-arm64/1/chrome-headless-shell",
      "  103   102 /Users/a/.specwithcode/tools/chrome-headless-shell/mac-arm64/1/chrome-headless-shell Helper",
      "  104   100 /Users/a/.specwithcode/tools/cloudflared",
      "  105   100 /bin/ps",
      "  106   100 /Users/a/.local/bin/claude",
      "  107   106 /bin/zsh",
      "  108   107 /usr/bin/caffeinate",
      "  200     1 /usr/bin/caffeinate",
      "garbage",
    ].join("\n"),
  );

  it("reads pid, parent and executable, executables with spaces too", () => {
    expect(table).toHaveLength(10);
    expect(table[3]).toEqual({
      pid: 103,
      ppid: 102,
      executable:
        "/Users/a/.specwithcode/tools/chrome-headless-shell/mac-arm64/1/chrome-headless-shell Helper",
    });
  });

  it("leaves out the supervisor, the server browser with its helpers and the tunnel", () => {
    // An agent's own caffeinate, deeper in its tree, is work like any other.
    expect(Descendants.leftoverDescendants(table, 100).map((row) => row.pid)).toEqual([
      106, 107, 108,
    ]);
  });
});

describe("settleDescendants", () => {
  it.live("stops looking once nothing is left", () =>
    Effect.gen(function* () {
      const answers = [Option.some(2), Option.some(1), Option.some(0)];
      let looks = 0;
      const left = yield* Descendants.settleDescendants(
        Effect.sync(() => answers[Math.min(looks++, answers.length - 1)]!),
        2_000,
        5,
      );
      assert.deepEqual(left, Option.some(0));
      assert.equal(looks, 3);
    }),
  );

  it.live("gives up at its budget and says how many are left", () =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const left = yield* Descendants.settleDescendants(Effect.succeedSome(1), 60, 5);
      assert.deepEqual(left, Option.some(1));
      assert.isAtLeast(yield* elapsedSince(started), 60);
      assert.isBelow(yield* elapsedSince(started), 1_000);
    }),
  );
});

it.live("a pressed install ends a turn that ignores Stop within its short grace", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, provider_thread_id) VALUES ('r1', 't1', 'running', 'pt1')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt1', 'session-1')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns VALUES ('pt1', 'turn-1', 1, NULL)`;
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const started = yield* Clock.currentTimeMillis;
        const result = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        // Well inside the default 1.5 s grace: the interactive one ended it.
        assert.isBelow(yield* elapsedSince(started), 1_000);
        assert.isTrue(result.idle);
        assert.isTrue(result.held);
        assert.equal(result.interruptedRuns, 1);
        assert.deepEqual(
          fixture.dispatched.map((command) => command.type),
          ["run.interrupt", "thread.background-work.settle"],
        );
        // Ended `interrupted`, never failed: the restart or the person continues it.
        const left = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_runs WHERE run_id = 'r1'`;
        assert.equal(left[0]?.status, "interrupted");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a fleet drain and an app restart nobody confirmed keep the full grace", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold, timings: { ...slow, interruptGraceMs: 400 } });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        for (const input of [
          { stopWork: true, hold: true, reason: "install" as const },
          { stopWork: true, hold: true, reason: "app-restart" as const },
        ]) {
          yield* sql`DELETE FROM orchestration_v2_projection_runs`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, provider_thread_id) VALUES ('r1', 't1', 'running', 'pt1')`;
          const started = yield* Clock.currentTimeMillis;
          const result = yield* preparation.prepare(input);
          assert.isAtLeast(yield* elapsedSince(started), 400);
          assert.isTrue(result.idle);
          yield* preparation.prepare({ stopWork: false, releaseHold: true });
        }
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a confirmed app restart ends a turn that ignores Stop within its short grace", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold, timings: { ...slow, interruptGraceMs: 400 } });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* insertTurns(1);
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const started = yield* Clock.currentTimeMillis;
        const result = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "app-restart",
          interactive: true,
        });
        assert.isBelow(yield* elapsedSince(started), 400);
        assert.isTrue(result.idle);
        assert.equal(result.holdReason, "app-restart");
        assert.equal(result.interruptedRuns, 1);
        const left = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_runs WHERE run_id = 'r1'`;
        assert.equal(left[0]?.status, "interrupted");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an idle service is held without the stop pass", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold, terminals: { open: 0 }, leftover: [Option.some(0)] });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // An idle agent process between turns, a finished run and a settled effect.
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('t1', 'ready')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, provider_thread_id) VALUES ('r1', 't1', 'completed', NULL)`;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox (thread_id, status) VALUES ('t1', 'succeeded')`;
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const { holdUntil, ...result } = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        assert.isString(holdUntil);
        assert.deepEqual(result, {
          idle: true,
          stoppedThreads: 0,
          blockers: [],
          held: true,
          holdReason: "install",
          interruptedRuns: 0,
          openTerminals: 0,
          folderCopies: 0,
        });
        // Idle agent processes close, and nothing else is stopped or cleaned.
        assert.equal(fixture.releasedIdle, 1);
        assert.deepEqual(fixture.dispatched, []);
        assert.deepEqual(fixture.cleanupCalls, []);
        assert.equal(fixture.looks, 1);
        assert.isTrue(yield* hold.isHeld);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an open terminal takes the full drain, which closes it", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold, terminals: { open: 1 } });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const result = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        assert.isTrue(result.idle);
        assert.equal(result.openTerminals, 1);
        assert.deepEqual(fixture.cleanupCalls, ["finalize", "requests", "sessions", "terminals"]);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// #1041: a folder copy is work update.py cannot see, and a press never makes it look idle.
it.live("a folder copy in flight still blocks a pressed install", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({
      hold,
      folderWork: FolderWork.FolderWorkActivity.of({
        register: () => Effect.void,
        inFlight: Effect.succeed([{ operationId: "op-1", role: "source", state: "ready" }]),
      }),
    });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const result = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        assert.isFalse(result.idle);
        assert.equal(result.folderCopies, 1);
        // Not the idle path: the full drain ran, and stopped no copy.
        assert.include(fixture.cleanupCalls, "finalize");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("the checkpoint and effect graces share one window when a person waits", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({ hold });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const elapsed: Array<number> = [];
        for (const interactiveInput of [true, false]) {
          yield* sql`DELETE FROM orchestration_v2_projection_runs`;
          yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
          // A finished turn whose checkpoint never finishes, and another effect.
          yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status, provider_thread_id) VALUES ('r1', 't1', 'waiting', NULL)`;
          yield* sql`INSERT INTO orchestration_v2_effect_outbox (thread_id, status, command_id, effect_type) VALUES
            ('t1', 'pending', ${`${Cleanup.CHECKPOINT_CAPTURE_COMMAND_PREFIX}r1`}, 'checkpoint.capture'),
            ('t1', 'pending', 'other', 'provider-thread.rollback')`;
          const started = yield* Clock.currentTimeMillis;
          const ticks = yield* Queue.unbounded<void>();
          const clock = yield* Clock.Clock;
          const pollingClock: Clock.Clock = {
            ...clock,
            sleep: (duration) =>
              Effect.gen(function* () {
                const sleeper = yield* Effect.forkChild(clock.sleep(duration));
                if (Duration.toMillis(duration) === slow.pollMs)
                  yield* Queue.offer(ticks, undefined);
                yield* Fiber.join(sleeper);
              }),
          };
          const driver = yield* Effect.forkChild(
            Effect.forever(Queue.take(ticks).pipe(Effect.andThen(TestClock.adjust(slow.pollMs)))),
          );
          const drain = yield* preparation
            .prepare({
              stopWork: true,
              hold: true,
              reason: "install",
              interactive: interactiveInput,
            })
            .pipe(
              Effect.tap(() =>
                elapsedSince(started).pipe(Effect.tap((ms) => Effect.sync(() => elapsed.push(ms)))),
              ),
              Effect.provideService(Clock.Clock, pollingClock),
              Effect.forkChild,
            );
          // Advance only scheduled polls; asynchronous I/O consumes no virtual time.
          const result = yield* Fiber.join(drain);
          yield* Fiber.interrupt(driver);
          assert.isTrue(result.idle);
          yield* preparation.prepare({ stopWork: false, releaseHold: true });
        }
        // One 300 ms window, against 300 ms for checkpoints and 300 ms more for effects.
        assert.isBelow(elapsed[0]!, 550);
        assert.isAtLeast(elapsed[1]!, 600);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("waits for closed agent processes to exit before answering", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({
      hold,
      leftover: [Option.some(2), Option.some(1), Option.some(0)],
    });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('t1', 'running')`;
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const result = yield* preparation.prepare({ stopWork: true, hold: true });
        assert.isTrue(result.idle);
        assert.isUndefined(result.leftoverProcesses);
        assert.equal(fixture.looks, 3);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reports processes still left, so the press does not look idle", () =>
  Effect.gen(function* () {
    const hold = yield* holdFor();
    const fixture = newFixture({
      hold,
      leftover: [Option.some(1)],
      interactiveTimings: { ...interactive, deadlineMs: 300 },
    });
    yield* run(
      fixture,
      Effect.gen(function* () {
        const preparation = yield* Preparation.ServiceUpdatePreparation;
        const started = yield* Clock.currentTimeMillis;
        const result = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        // The wait ends with the drain's deadline, well before DESCENDANT_SETTLE_MS.
        assert.isBelow(yield* elapsedSince(started), 1_500);
        assert.isFalse(result.idle);
        assert.equal(result.leftoverProcesses, 1);
        assert.deepEqual(result.blockers, []);
        // A drain that cannot say leaves the helper's check to decide.
        fixture.leftover!.splice(0, 1, Option.none());
        fixture.looks = 0;
        yield* preparation.prepare({ stopWork: false, releaseHold: true });
        const unknown = yield* preparation.prepare({
          stopWork: true,
          hold: true,
          reason: "install",
          interactive: true,
        });
        assert.isTrue(unknown.idle);
        assert.isUndefined(unknown.leftoverProcesses);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("AC-07: a confirmed app restart with 5 running turns and 3 terminals", () => {
  it.effect("stops within the interactive budget, against the default one before", () =>
    Effect.gen(function* () {
      const hold = yield* holdFor();
      // Real budgets on the test clock; providers that never answer the interrupt.
      const fixture = newFixture({
        hold,
        terminals: { open: 3 },
        timings: Preparation.DEFAULT_TIMINGS,
        interactiveTimings: Preparation.INTERACTIVE_TIMINGS,
      });
      yield* run(
        fixture,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const preparation = yield* Preparation.ServiceUpdatePreparation;
          yield* insertTurns(5);
          const elapsed: Record<string, number> = {};
          for (const interactive of [false, true]) {
            yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running'`;
            fixture.terminals!.open = 3;
            fixture.dispatched.length = 0;
            const started = yield* Clock.currentTimeMillis;
            const result = yield* onPollClock(
              Preparation.DEFAULT_TIMINGS.pollMs,
              preparation.prepare({
                stopWork: true,
                hold: true,
                reason: "app-restart",
                ...(interactive ? { interactive: true } : {}),
              }),
            );
            elapsed[interactive ? "confirmed" : "default"] = yield* elapsedSince(started);
            assert.isTrue(result.idle);
            assert.equal(result.stoppedThreads, 5);
            assert.equal(result.interruptedRuns, 5);
            assert.equal(result.openTerminals, 3);
            assert.equal(fixture.terminals!.open, 0);
            // Each run got one interrupt naming the update, so the restart continues it
            // (RestartContinuation continues an interrupted run only for that cause).
            const interrupts = fixture.dispatched.filter(
              (command) => command.type === "run.interrupt",
            );
            assert.deepEqual(interrupts.map((command) => command.runId).sort(), [
              "r1",
              "r2",
              "r3",
              "r4",
              "r5",
            ]);
            for (const command of interrupts) {
              assert.equal(command.cause, "service_update");
              assert.equal(command.reason, Preparation.STOP_REASON);
            }
            const statuses = yield* sql<{ status: string }>`
              SELECT DISTINCT status FROM orchestration_v2_projection_runs`;
            assert.deepEqual(
              statuses.map((row) => row.status),
              ["interrupted"],
            );
            yield* preparation.prepare({ stopWork: false, releaseHold: true });
          }
          // Today's path waits out the 21 s grace; a confirmed restart ends hung turns
          // after 8 s and stays inside its 15 s deadline.
          assert.isAtLeast(elapsed.default!, Preparation.DEFAULT_TIMINGS.interruptGraceMs);
          assert.isAtMost(elapsed.confirmed!, Preparation.INTERACTIVE_TIMINGS.deadlineMs);
          assert.isAtLeast(elapsed.confirmed!, Preparation.INTERACTIVE_TIMINGS.interruptGraceMs);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("sends the interrupts to every thread at once", () =>
    Effect.gen(function* () {
      const hold = yield* holdFor();
      const allStarted = yield* Deferred.make<void>();
      let started = 0;
      let inFlight = 0;
      let mostInFlight = 0;
      let barrierOpened = true;
      const fixture = newFixture({
        hold,
        terminals: { open: 3 },
        stopEndsRun: true,
        beforeDispatch: (command) =>
          command.type !== "run.interrupt"
            ? Effect.void
            : Effect.gen(function* () {
                started += 1;
                inFlight += 1;
                mostInFlight = Math.max(mostInFlight, inFlight);
                if (started === 5) yield* Deferred.succeed(allStarted, undefined);
                // One after another, the first would wait here for good: give up instead.
                const opened = yield* Deferred.await(allStarted).pipe(
                  Effect.timeoutOption(Duration.millis(1_000)),
                );
                if (Option.isNone(opened)) barrierOpened = false;
                inFlight -= 1;
              }),
      });
      yield* run(
        fixture,
        Effect.gen(function* () {
          yield* insertTurns(5);
          const preparation = yield* Preparation.ServiceUpdatePreparation;
          const result = yield* preparation.prepare({
            stopWork: true,
            hold: true,
            reason: "app-restart",
            interactive: true,
          });
          assert.isTrue(result.idle);
          assert.isTrue(barrierOpened);
          assert.equal(mostInFlight, 5);
          assert.equal(result.interruptedRuns, 5);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("one failing and one hung interrupt hold back neither the others nor the deadline", () =>
    Effect.gen(function* () {
      const hold = yield* holdFor();
      const unblock = yield* Deferred.make<void>();
      const fixture = newFixture({
        hold,
        terminals: { open: 3 },
        stopEndsRun: true,
        interactiveTimings: { ...interactive, interruptGraceMs: 200, deadlineMs: 1_000 },
        beforeDispatch: (command) =>
          command.type !== "run.interrupt"
            ? Effect.void
            : command.runId === "r2"
              ? Effect.die(new Error("Run r2 is not interruptible."))
              : command.runId === "r4"
                ? Deferred.await(unblock)
                : Effect.void,
      });
      yield* run(
        fixture,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertTurns(5);
          const preparation = yield* Preparation.ServiceUpdatePreparation;
          const started = yield* Clock.currentTimeMillis;
          const result = yield* preparation.prepare({
            stopWork: true,
            hold: true,
            reason: "app-restart",
            interactive: true,
          });
          assert.isBelow(yield* elapsedSince(started), 1_000);
          assert.isTrue(result.idle);
          assert.equal(result.openTerminals, 3);
          // The others were interrupted; the refused one got a Stop for the update.
          const interrupted = fixture.dispatched
            .filter((command) => command.type === "run.interrupt")
            .map((command) => command.runId)
            .sort();
          assert.deepEqual(interrupted, ["r1", "r3", "r5"]);
          assert.deepEqual(
            fixture.dispatched
              .filter((command) => command.type === "thread.stop")
              .map((command) => [command.threadId, command.cause]),
            [["t2", "service_update"]],
          );
          // The forced end beat r4's interrupt, so the drain hands every run it tried to stop
          // to the cleanup, which records the update as the cause where none was written.
          assert.deepEqual(fixture.markedRuns.toSorted(), ["r1", "r2", "r3", "r4", "r5"]);
          // The hung one is ended by the forced end, still `interrupted`.
          const statuses = yield* sql<{ status: string }>`
            SELECT DISTINCT status FROM orchestration_v2_projection_runs`;
          assert.deepEqual(
            statuses.map((row) => row.status),
            ["interrupted"],
          );
          yield* Deferred.succeed(unblock, undefined);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops nothing at the look before the person confirms", () =>
    Effect.gen(function* () {
      const hold = yield* holdFor();
      const fixture = newFixture({ hold, terminals: { open: 3 } });
      yield* run(
        fixture,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertTurns(5);
          const preparation = yield* Preparation.ServiceUpdatePreparation;
          // What the restart dialog's look sends; `interactive` alone stops nothing.
          for (const input of [
            { stopWork: false },
            { stopWork: false, reason: "app-restart" as const, interactive: true },
          ]) {
            const looked = yield* preparation.prepare(input);
            assert.isFalse(looked.idle);
            assert.isFalse(looked.held);
            assert.equal(looked.openTerminals, 3);
          }
          assert.deepEqual(fixture.dispatched, []);
          assert.equal(fixture.terminals!.open, 3);
          assert.isFalse(yield* hold.isHeld);
          const statuses = yield* sql<{ status: string }>`
            SELECT DISTINCT status FROM orchestration_v2_projection_runs`;
          assert.deepEqual(
            statuses.map((row) => row.status),
            ["running"],
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
