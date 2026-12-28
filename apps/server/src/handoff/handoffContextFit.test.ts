// @effect-diagnostics nodeBuiltinImport:off - disposable real Git fixtures and record files only.
/**
 * A thread with more children and receipts than an opening message holds (2068):
 * it opens small, the rest is readable on the machine it arrived on, and what
 * cannot travel is refused before the thread is held.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HandoffCheckpoint,
  type HandoffChildDisposition,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  LIVE_SILENT_RUN_REASON,
  STALE_FINISHED_RUN_REASON,
} from "../orchestration-v2/systemInterruptReasons.ts";

import {
  firstTurnRefusal,
  HANDOFF_CONTEXT_PAGE_CHARS,
  handoffContextPage,
  loadHandoffContext,
  openContinuation,
} from "./HandoffContextStore.ts";
import { HANDOFF_SEED_MAX_CHARS, handoffSeed } from "./handoffPreflight.ts";
import { HandoffRefusal } from "./HandoffReceiver.ts";
import { UNKNOWN_CHILD_REFUSAL, UNSETTLED_CHILD_REFUSAL } from "./handoffResume.ts";
import {
  type HandoffContextSource,
  idleSeed,
  olderDestinationFailure,
  planHandoffSeed,
} from "./handoffSeedPlan.ts";
import { EMPTY_HANDOFF_DOCUMENT } from "./handoffState.ts";
import { turnRefusal } from "./HandoffTurnGate.ts";
import { makeRig, type Rig, type RigMachine } from "./handoffTransfer.test.fixture.ts";
import { ProgramSupport } from "../fleet/programSupport.ts";
import {
  HANDOFF_CAPABILITIES,
  HANDOFF_CONTEXT_FIT_CAPABILITY,
  HANDOFF_NEEDS_CAPABILITY,
} from "./handoffWire.ts";

const temporary: Array<string> = [];
afterEach(() => {
  for (const path of temporary.splice(0))
    NodeFS.rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const t1 = ThreadId.make("thread:one");
const runId = `run:${t1}`;
const source = EnvironmentId.make("env-a");

const receipt = (target: string): HandoffCheckpoint["sideEffects"][number] => ({
  turnKey: `${t1}/run-1`,
  kind: "git-push",
  target,
  epoch: 1,
  environmentId: source,
  at: "2026-11-19T14:00:00.000Z",
  result: "done",
});

/** Reads as text whose every part can be found again, with characters outside the BMP. */
const brief = (index: number, length: number) =>
  `child ${index} \u{1F9E9} result. `.repeat(Math.ceil(length / 10)).slice(0, length - 1) + "|";

const child = (
  index: number,
  length: number,
  disposition: HandoffChildDisposition["disposition"] = "settled",
): HandoffChildDisposition => ({
  taskId: `task-${index}`,
  parentThreadId: t1,
  childThreadId: ThreadId.make(`child:${index}`),
  sourceEnvironmentId: source,
  ownerEpoch: 1,
  origin: "app_owned",
  providerThreadId: null,
  status: disposition === "settled" ? "completed" : "running",
  disposition,
  context: brief(index, length),
});

/** The context sizes of the thread that could not move. */
const LARGE = [26_205, 26_194, 12_559, 25_655, 11_590, 9_851, 13_143, 21_691].map((length, index) =>
  child(index + 1, length),
);

const olderRelease = HANDOFF_CAPABILITIES.filter((name) => name !== HANDOFF_CONTEXT_FIT_CAPABILITY);

const start = (
  children: ReadonlyArray<HandoffChildDisposition>,
  options: { readonly running?: boolean; readonly capabilities?: ReadonlyArray<string> } = {},
) =>
  Effect.gen(function* () {
    const rig = yield* makeRig(temporary, [
      { name: "a" },
      { name: "b", ...(options.capabilities ? { capabilities: options.capabilities } : {}) },
    ]);
    const [a, b] = rig.machines as [RigMachine, RigMachine];
    rig.addThread(a, t1, { running: options.running === true });
    const thread = a.threads.get(t1)!;
    thread.latestRunId = runId;
    thread.children = children;
    return { rig, a, b, thread };
  });

const move = (a: RigMachine, b: RigMachine) =>
  a.moves.handOff({ threadId: t1, destinationEnvironmentId: b.environmentId });
const check = (a: RigMachine, b: RigMachine) =>
  a.moves.preflight({ destinationEnvironmentId: b.environmentId, threadIds: [t1] });
const restarts = (machine: RigMachine) =>
  machine.dispatched.filter((command) => command.type === "message.dispatch");
const interrupts = (machine: RigMachine) =>
  machine.dispatched.filter((command) => command.type === "run.interrupt");
const lease = (machine: RigMachine) => machine.document.threads[t1]?.lease;
const recordFile = (machine: RigMachine) => {
  const folder = NodePath.join(machine.stateDir, "handoff-context");
  const [name, ...rest] = NodeFS.readdirSync(folder);
  expect(rest).toEqual([]);
  return NodePath.join(folder, name!);
};
const refuseTakeover = (rig: Rig, b: RigMachine) => {
  rig.network.rule = (call) =>
    call.path === "takeover" && call.to === b.environmentId
      ? { refuse: new HandoffRefusal({ status: 409, code: "invalid", message: "B: not now." }) }
      : undefined;
};

describe("a thread larger than its opening message", () => {
  it.effect.each(["resumed", "idle"] as const)("%s: opens small and keeps the rest", (kind) =>
    Effect.gen(function* () {
      const { rig, a, b, thread } = yield* start(LARGE, { running: kind === "resumed" });
      if (kind === "idle") a.runEnding = "completed";
      thread.sideEffects = [receipt("branch:feat/report")];
      // What an earlier release would have opened it with, and refused.
      const before = handoffSeed({
        sourceLabel: "A",
        reason: "handoff",
        checkpoint: {
          note: null,
          branch: "main",
          commit: "a".repeat(40),
          runEnding: "handoff",
          skipped: [],
          sideEffects: thread.sideEffects,
          children: LARGE,
        },
        lastMessages: [],
      });
      expect(before.length).toBeGreaterThan(140_000);

      expect((yield* check(a, b))[0]).toMatchObject({ ok: true, failures: [] });
      const { threadId } = yield* move(a, b);

      const first = b.launches[0]?.initialMessage as { readonly text: string } | undefined;
      const seed = kind === "resumed" ? first?.text : b.document.threads[threadId]?.pendingSeed;
      expect(seed!.length).toBeLessThanOrEqual(HANDOFF_SEED_MAX_CHARS);
      expect(seed).toContain("8 of 8 children settled; 0 still belong");
      expect(seed).toContain(`studio_handoff_context({threadId:"${threadId}",offset:0})`);
      expect(seed).toContain("read every receipt in the record");
      expect(seed).toContain("branch:feat/report");
      if (kind === "idle") expect(first).toBeUndefined();

      // The source goes away and B restarts: the record is B's own.
      rig.network.rule = () => "lose-request";
      yield* rig.restart(b);
      const file = recordFile(b);
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      const read = yield* Effect.promise(() =>
        loadHandoffContext(b.stateDir, b.document, threadId),
      );
      if (read.kind !== "read") throw new Error(`The record is ${read.kind}.`);
      let joined = "";
      let offset: number | null = 0;
      while (offset !== null) {
        const page: ReturnType<typeof handoffContextPage> = handoffContextPage(
          read.text,
          offset,
          HANDOFF_CONTEXT_PAGE_CHARS,
        );
        expect(page.text.length).toBeLessThanOrEqual(HANDOFF_CONTEXT_PAGE_CHARS);
        // No page ends inside a character.
        expect(page.text.isWellFormed()).toBe(true);
        joined += page.text;
        offset = page.nextOffset;
      }
      expect(joined).toBe(read.text);
      for (const entry of LARGE) expect(joined).toContain(entry.context);
      expect(joined).toContain("branch:feat/report");
    }),
  );

  it.effect("starts no first turn on a record that is lost, and builds it again when it can", () =>
    Effect.gen(function* () {
      const { a, b } = yield* start(LARGE);
      const { threadId } = yield* move(a, b);
      const file = recordFile(b);
      const whole = NodeFS.readFileSync(file, "utf8");
      const refusal = () =>
        Effect.promise(() => firstTurnRefusal(b.stateDir, b.document, threadId));
      expect(yield* refusal()).toBeNull();

      // Changed, then gone: this machine's copy of the thread still proves the text.
      for (const damage of [
        () => NodeFS.writeFileSync(file, whole.replace("child 1", "child 9")),
        () => NodeFS.rmSync(file),
      ]) {
        damage();
        expect(yield* refusal()).toBeNull();
        expect(NodeFS.readFileSync(file, "utf8")).toBe(whole);
      }

      NodeFS.writeFileSync(file, whole.replace("child 1", "child 9"));
      b.document = { ...b.document, incomingDetails: {} };
      expect(yield* refusal()).toContain("handoff record from A is missing or was changed");
      const read = yield* Effect.promise(() =>
        loadHandoffContext(b.stateDir, b.document, threadId),
      );
      expect(read.kind).toBe("lost");

      // A thread that already ran once has read it.
      const ran = { ...b.document.threads[threadId]!, runEpochs: { "run-1": 2 } };
      b.document = { ...b.document, threads: { ...b.document.threads, [threadId]: ran } };
      expect(yield* refusal()).toBeNull();
    }),
  );

  it.effect("keeps a thread that fits as it was, with no record", () =>
    Effect.gen(function* () {
      const { a, b } = yield* start([]);
      const { threadId } = yield* move(a, b);
      expect(b.document.threads[threadId]?.contextRecord ?? null).toBeNull();
      expect(NodeFS.existsSync(NodePath.join(b.stateDir, "handoff-context"))).toBe(false);
    }),
  );
});

describe("a record no thread names yet", () => {
  it.effect("is kept by the repeat that uses it, however old, and removed otherwise", () =>
    Effect.gen(function* () {
      const { a, b } = yield* start(LARGE);
      yield* move(a, b);
      const replica = b.document.incoming[0]!;
      const open = (text: string) =>
        Effect.promise(() =>
          openContinuation(b.stateDir, EMPTY_HANDOFF_DOCUMENT, {
            replica,
            detail: { transcript: [{ role: "user", text }] },
            request: { reason: "handoff", epoch: 2 },
            threadId: ThreadId.make("thread:retried"),
            resume: true,
          }),
        );
      const folder = NodePath.join(b.stateDir, "handoff-context");
      const file = (digest: string | undefined) =>
        NodePath.join(
          folder,
          NodeFS.readdirSync(folder).find((name) => name.endsWith(`-${digest}.txt`)) ?? "missing",
        );
      const refused = file((yield* open("First")).saved.contextRecord?.digest);
      const retried = file((yield* open("Second")).saved.contextRecord?.digest);
      expect(retried).not.toBe(refused);
      for (const path of [refused, retried]) NodeFS.utimesSync(path, 1, 1);
      yield* open("Second");
      expect(NodeFS.existsSync(retried)).toBe(true);
      expect(NodeFS.existsSync(refused)).toBe(false);
    }),
  );
});

describe("a destination from before the record", () => {
  it.effect("takes a small thread and is told to update for a large one, before any hold", () =>
    Effect.gen(function* () {
      const small = yield* start([], { capabilities: olderRelease });
      yield* move(small.a, small.b);
      expect(small.b.launches).toHaveLength(1);

      const { a, b } = yield* start(LARGE, { running: true, capabilities: olderRelease });
      const [asked] = yield* check(a, b);
      expect(asked?.failures).toEqual([
        { check: "version", message: expect.stringContaining("Update B first.") },
      ]);
      const refused = yield* move(a, b).pipe(Effect.flip);
      expect(refused.message).toContain("Update B first.");
      expect(lease(a)).toMatchObject({ state: "active", epoch: 1 });
      expect(interrupts(a)).toEqual([]);
      expect(b.launches).toEqual([]);
    }),
  );

  it.effect("is asked again after the turn stops, and the turn goes on here", () =>
    Effect.gen(function* () {
      const { a, b, thread } = yield* start([], { running: true, capabilities: olderRelease });
      // The turn finished its children between the check and the stop.
      a.onDispatch = (command) =>
        Effect.sync(() => {
          if (command.type === "run.interrupt") thread.children = LARGE;
        });
      const refused = yield* move(a, b).pipe(Effect.flip);
      expect(refused.message).toContain("Update B first.");
      expect(lease(a)).toMatchObject({ state: "active", epoch: 1 });
      expect(b.launches).toEqual([]);
      expect(restarts(a)).toEqual([
        expect.objectContaining({ threadId: t1, manualContinuationOfRunId: runId }),
      ]);
    }),
  );
});

describe("machine requirements on an oversized running thread", () => {
  it.effect.each(["missing", "legacy"] as const)(
    "%s: leaves the turn and lease with the source",
    (kind) =>
      Effect.gen(function* () {
        // Both destinations can keep large context records. Only one checks programs.
        const { rig, a, b, thread } = yield* start(LARGE, {
          running: true,
          capabilities: HANDOFF_CAPABILITIES.filter(
            (name) => kind !== "legacy" || name !== HANDOFF_NEEDS_CAPABILITY,
          ),
        });
        thread.machineNeeds = ["ffmpeg"];
        const before = { ...lease(a)! };
        const refused = yield* move(a, b).pipe(Effect.flip);
        if (kind === "legacy") {
          expect(refused.message).toContain("cannot verify machine requirements");
          expect(rig.callsOf("replicate", b)).toEqual([]);
        } else {
          expect(refused.message).toContain("FFmpeg not installed");
          expect(rig.callsOf("replicate", b).length).toBeGreaterThan(0);
        }
        expect(rig.callsOf("takeover", b)).toEqual([]);
        expect(b.launches).toHaveLength(0);
        expect(thread.activeRunId).toBe(runId);
        expect(lease(a)).toEqual(before);
        expect(lease(a)).toMatchObject({
          state: "active",
          epoch: 1,
          holderThreadId: t1,
          holderEnvironmentId: a.environmentId,
        });
        expect(a.document.threads[t1]?.continuedOn).toBeNull();
        expect(interrupts(a)).toEqual([]);
        expect(restarts(a)).toEqual([]);
      }).pipe(Effect.provideService(ProgramSupport, { check: async () => "missing" })),
  );
});

describe("the check says what the takeover would", () => {
  it.effect("refuses a child nobody can answer for", () =>
    Effect.gen(function* () {
      const { a, b } = yield* start([child(1, 50, "unknown")], { running: true });
      const [asked] = yield* check(a, b);
      expect(asked?.ok).toBe(false);
      expect(
        asked?.failures.filter(
          (failure) =>
            failure.message.endsWith(UNKNOWN_CHILD_REFUSAL) ||
            failure.message === UNSETTLED_CHILD_REFUSAL,
        ),
      ).toHaveLength(1);
      yield* move(a, b).pipe(Effect.flip);
      expect(interrupts(a)).toEqual([]);
      expect(lease(a)?.state).toBe("active");
    }),
  );

  it.effect("refuses metadata over one frame with its size, before any hold", () =>
    Effect.gen(function* () {
      const { rig, a, b } = yield* start([child(1, 4_300_000)], { running: true });
      const refused = yield* move(a, b).pipe(Effect.flip);
      expect(refused.message).toMatch(
        /come to 4\.\d\d MiB and a handoff carries at most 3\.99 MiB/u,
      );
      expect(rig.callsOf("replicate")).toEqual([]);
      expect(interrupts(a)).toEqual([]);
      expect(lease(a)?.state).toBe("active");
    }),
  );
});

describe("a turn stopped for a handoff that was refused", () => {
  it.effect("starts again once, only after the thread is back here on record", () =>
    Effect.gen(function* () {
      const { rig, a, b } = yield* start([], { running: true });
      refuseTakeover(rig, b);
      // The write that gives the thread back fails.
      a.failDocument = (next) =>
        lease(a)?.state === "handing-off" && next.threads[t1]?.lease?.state === "active";
      const refused = yield* move(a, b).pipe(Effect.flip);
      expect(refused.message).toContain("B: not now.");
      expect(refused.message).toContain("could not save that the thread is back here");
      expect(lease(a)?.state).toBe("handing-off");
      expect(restarts(a)).toEqual([]);

      a.failDocument = null;
      yield* a.moves.tick;
      expect(lease(a)).toMatchObject({ state: "active", epoch: 2 });
      expect(restarts(a)).toHaveLength(1);
      yield* a.moves.tick;
      expect(restarts(a)).toHaveLength(1);
    }),
  );

  it.effect.each([
    ["the handoff", undefined, 1],
    ["a person", { cause: "user", message: "Stopped by the user" }, 0],
    // The Stop button names no cause.
    ["a person's Stop button", { message: "Interrupt requested" }, 0],
    ["the watchdog, after its answer", { message: STALE_FINISHED_RUN_REASON }, 0],
    ["the watchdog, while silent", { message: LIVE_SILENT_RUN_REASON }, 0],
    ["an update", { cause: "service_update", message: "Updating" }, 0],
    ["another agent", { cause: "agent", message: "Wrong branch, stop." }, 0],
  ] as const)("stopped by %s", ([, stoppedBy, expected]) =>
    Effect.gen(function* () {
      const { rig, a, b, thread } = yield* start([], { running: true });
      refuseTakeover(rig, b);
      if (stoppedBy !== undefined) thread.stoppedBy = stoppedBy;
      yield* move(a, b).pipe(Effect.flip);
      expect(lease(a)?.state).toBe("active");
      expect(restarts(a)).toHaveLength(expected);
    }),
  );
});

describe("a move cut by a restart after it stopped the turn", () => {
  it.effect.each([
    ["the other machine does not answer", 1],
    ["the other machine refuses", 1],
    ["resume here", 1],
    ["resume here after a pause offline", 1],
    ["too old", 1],
    ["a person had stopped it", 0],
  ] as const)("%s", ([how, expected]) =>
    Effect.gen(function* () {
      const { rig, a, b, thread } = yield* start([], { running: true });
      const cut = yield* Deferred.make<void>();
      // The last checkpoint is on its way when this machine stops.
      rig.network.rule = (call) => {
        if (call.path !== "replicate" || interrupts(a).length === 0) return undefined;
        Deferred.doneUnsafe(cut, Effect.void);
        return "hang";
      };
      const moving = yield* move(a, b).pipe(Effect.forkChild);
      yield* Deferred.await(cut);
      expect(lease(a)?.state).toBe("handing-off");
      expect(thread.activeRunId).toBeNull();
      yield* rig.restart(a);
      yield* Fiber.interrupt(moving);
      expect(restarts(a)).toEqual([]);
      // As the app does: a turn the gate refuses never starts.
      a.onDispatch = (command) =>
        Effect.suspend(() => {
          const refusal =
            command.type === "message.dispatch"
              ? turnRefusal(a.document, t1, a.environmentId)
              : null;
          return refusal === null ? Effect.void : Effect.die(refusal);
        });

      if (how === "the other machine refuses") refuseTakeover(rig, b);
      else rig.network.rule = () => "lose-request";
      if (how === "a person had stopped it") thread.stoppedBy = { message: "Interrupt requested" };
      if (how === "resume here after a pause offline") {
        a.document = { ...a.document, pausedSince: "2026-11-19T14:00:00.000Z" };
        expect(a.document.threads[t1]?.replicas.length).toBeGreaterThan(0);
      }
      if (how.startsWith("resume here")) yield* a.moves.resumeFenced;
      if (how === "too old") yield* TestClock.adjust("16 minutes");
      yield* a.moves.tick;
      expect(lease(a)?.state).toBe("active");
      expect(b.launches).toEqual([]);
      expect(restarts(a).map((command) => command.manualContinuationOfRunId)).toEqual(
        expected === 1 ? [runId] : [],
      );
      yield* a.moves.tick;
      expect(restarts(a)).toHaveLength(expected);
    }),
  );
});

describe("a stopped turn this machine owes while it is paused offline", () => {
  const other = ThreadId.make("thread:other");
  /** Cut after it stopped the turn; the pause holds because another thread's machine is silent. */
  const paused = Effect.gen(function* () {
    const { rig, a, b, thread } = yield* start([], { running: true });
    rig.addThread(a, other);
    yield* a.moves.preflight({ destinationEnvironmentId: b.environmentId, threadIds: [other] });
    const cut = yield* Deferred.make<void>();
    rig.network.rule = (call) => {
      if (call.path !== "replicate" || interrupts(a).length === 0) return undefined;
      Deferred.doneUnsafe(cut, Effect.void);
      return "hang";
    };
    const moving = yield* move(a, b).pipe(Effect.forkChild);
    yield* Deferred.await(cut);
    yield* rig.restart(a);
    yield* Fiber.interrupt(moving);
    a.document = {
      ...a.document,
      pausedSince: "2026-11-19T14:00:00.000Z",
      threads: {
        ...a.document.threads,
        [other]: { ...a.document.threads[other]!, fencedBy: "sleep" },
      },
    };
    a.onDispatch = (command) =>
      Effect.suspend(() => {
        const refusal =
          command.type === "message.dispatch" ? turnRefusal(a.document, t1, a.environmentId) : null;
        return refusal === null ? Effect.void : Effect.die(refusal);
      });
    rig.network.rule = () => "lose-request";
    return { rig, a, b, thread };
  });
  const owed = (machine: RigMachine) => machine.document.threads[t1]?.resumeOwed ?? null;

  it.effect("starts it on the tick that lifts the pause, across a restart", () =>
    Effect.gen(function* () {
      const { rig, a } = yield* paused;
      yield* a.moves.tick;
      // The hold is back and the gate still refuses: the turn stays owed, and says so.
      expect(lease(a)?.state).toBe("active");
      expect(a.document.pausedSince).not.toBeNull();
      expect(restarts(a)).toEqual([]);
      expect(owed(a)).toBe(runId);
      const says = a.document.threads[t1]?.lastError;
      expect(says).toContain("starts again here once it can");

      yield* rig.restart(a);
      yield* a.moves.tick;
      expect(owed(a)).toBe(runId);
      expect(a.document.threads[t1]?.lastError).toBe(says);

      rig.network.rule = null;
      yield* a.moves.tick;
      expect(a.document.pausedSince).toBeNull();
      expect(restarts(a).map((command) => command.manualContinuationOfRunId)).toEqual([runId]);
      expect(owed(a)).toBeNull();
      expect(a.document.threads[t1]?.lastError).toBeNull();
      yield* a.moves.tick;
      expect(restarts(a)).toHaveLength(1);
    }),
  );

  it.effect.each(["a person stops it", "another turn runs"] as const)(
    "owes nothing once %s",
    (how) =>
      Effect.gen(function* () {
        const { rig, a, thread } = yield* paused;
        yield* a.moves.tick;
        expect(owed(a)).toBe(runId);
        if (how === "a person stops it") thread.stoppedBy = { message: "Interrupt requested" };
        else thread.activeRunId = "run:newer";
        rig.network.rule = null;
        yield* a.moves.tick;
        expect(restarts(a)).toEqual([]);
        expect(owed(a)).toBeNull();
      }),
  );
});

describe("planHandoffSeed", () => {
  const plan = (note: string, resume: boolean, patch: Partial<HandoffCheckpoint> = {}) => {
    const input: HandoffContextSource = {
      replica: {
        sourceEnvironmentId: source,
        sourceLabel: "A",
        sourceThreadId: t1,
        checkpoint: {
          sequence: 1,
          createdAt: "2026-11-19T14:00:00.000Z",
          branch: "main",
          commit: "a".repeat(40),
          runEnding: "handoff",
          skipped: [],
          sideEffects: [],
          note: {
            done: note,
            next: "Run the build",
            openQuestions: "",
            createdAt: "2026-11-19T14:00:00.000Z",
          },
          ...patch,
        } as HandoffCheckpoint,
      },
      transcript: [],
      reason: "handoff",
    };
    return { input, planned: planHandoffSeed(input, { threadId: t1, resume }) };
  };

  it.each([true, false])("changes over exactly past the limit (resumed: %s)", (resume) => {
    const base = plan("", resume).planned.seed.length;
    const one = plan("x", resume).planned.seed.length;
    // The first letter also brings its heading.
    const room = HANDOFF_SEED_MAX_CHARS - one + 1;
    expect(one).toBeGreaterThanOrEqual(base);
    for (const [length, fits] of [
      [room - 1, true],
      [room, true],
      [room + 1, false],
    ] as const) {
      const { input, planned } = plan("x".repeat(length), resume);
      expect(planned.record === null).toBe(fits);
      expect(planned.seed.length).toBeLessThanOrEqual(HANDOFF_SEED_MAX_CHARS);
      if (fits) {
        const whole = handoffSeed({
          sourceLabel: "A",
          reason: "handoff",
          checkpoint: input.replica.checkpoint,
          lastMessages: [],
        });
        expect(planned.seed).toBe(resume ? whole : idleSeed(whole));
      }
    }
  });

  it("measures for an older machine exactly what that machine refuses", () => {
    const of = (length: number) => {
      const { checkpoint } = plan("x".repeat(length), true).input.replica;
      const sent = { sourceLabel: "A", reason: "handoff", checkpoint };
      return {
        length: handoffSeed({ ...sent, lastMessages: [] }).length,
        failure: olderDestinationFailure({ machineLabel: "B", capabilities: olderRelease }, sent),
      };
    };
    const room = HANDOFF_SEED_MAX_CHARS - of(1).length + 1;
    expect(of(room)).toEqual({ length: HANDOFF_SEED_MAX_CHARS, failure: null });
    expect(of(room + 1).length).toBe(HANDOFF_SEED_MAX_CHARS + 1);
    expect(of(room + 1).failure?.check).toBe("version");
  });

  it("holds its rules at the longest names a checkpoint may carry", () => {
    const { input } = plan("Done", false, {
      branch: "b".repeat(512),
      children: Array.from({ length: 200 }, (_, index) => child(index, 400, "leased")),
    });
    const planned = planHandoffSeed(
      { ...input, replica: { ...input.replica, sourceLabel: "L".repeat(120) } },
      { threadId: ThreadId.make(`thread:${"t".repeat(120)}`), resume: false },
    );
    expect(planned.seed.length).toBeLessThanOrEqual(HANDOFF_SEED_MAX_CHARS);
    expect(planned.seed).toContain("0 of 200 children settled; 200 still belong");
    expect(planned.seed).toContain("A person's Stop stays final");
    expect(planned.seed).toContain("read every receipt in the record");
  });

  it("counts the receipts it leaves out and keeps every one in the record", () => {
    const receipts = Array.from({ length: 200 }, (_, index) =>
      receipt(`branch:feat/part-${String(index).padStart(3, "0")}`),
    );
    const { planned } = plan("Done", true, { sideEffects: receipts });
    expect(planned.seed.length).toBeLessThanOrEqual(HANDOFF_SEED_MAX_CHARS);
    expect(planned.seed).toContain("200 receipts");
    const shown = receipts.filter((entry) => planned.seed.includes(entry.target)).length;
    expect(shown).toBeGreaterThan(0);
    expect(planned.seed).toContain(`(${200 - shown} receipts more, only in the record)`);
    for (const entry of receipts) expect(planned.record).toContain(entry.target);
  });

  it.each([5, 200])("lists or counts the %s receipts of children too", (count) => {
    const theirs = Array.from({ length: count }, (_, index) => receipt(`branch:child/${index}.`));
    const { planned } = plan("Done", true, {
      sideEffects: [receipt("branch:feat/parent")],
      children: [{ ...child(1, 8_000), effects: theirs }],
    });
    expect(planned.seed.length).toBeLessThanOrEqual(HANDOFF_SEED_MAX_CHARS);
    expect(planned.seed).toContain(`${count + 1} receipts`);
    expect(planned.seed).toContain("branch:feat/parent");
    const left = theirs.filter((entry) => !planned.seed.includes(entry.target)).length;
    expect(left === 0).toBe(count === 5);
    expect(planned.seed.includes(`(${left} receipts more, only in the record)`)).toBe(left > 0);
  });
});
