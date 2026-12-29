/**
 * What a followed worker asks the person on its own machine: the requests it
 * holds open while it runs, and the decision its report leaves open when it
 * ends. A machine that reports `asks` on a wait says so itself; an older one
 * is read the old way, from its pending request count.
 */
import {
  EnvironmentId,
  type OrchestrationV2Notification,
  OrchestratorMcpThreadAsks,
  ThreadId,
} from "@specweave-studio/contracts";
import { coordinatorSourceTitle } from "@specweave-studio/shared/coordinatorReplySources";
import {
  formatStudioThreadHref,
  studioThreadLinkLabel,
} from "@specweave-studio/shared/studioThreadLinks";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as RemoteStudioMcpClient from "./RemoteStudioMcpClient.ts";
import type { RemoteWorkerFollowerTimingsShape } from "./RemoteWorkerFollower.ts";
import { isTerminalThreadStatus, type RemoteWorkerRef } from "./remoteWorkerMatching.ts";
import type { RemoteWorkerRecord } from "./RemoteWorkerStore.ts";

/**
 * The status a followed worker shows while its run is blocked on the person
 * on its own machine (a question, a sign-in or an approval there), instead of
 * reading as working for as long as nobody answers it.
 */
export const REMOTE_WORKER_WAITING_ON_YOU = "waiting_on_you";

/**
 * Tells the caller, once per run, that its worker waits on the person. The
 * words are fixed; nothing from the remote agent is quoted. The ask belongs
 * to the worker's thread, where the app shows it and the notification points:
 * a caller that restated it would hold a second, stale copy of one ask.
 */
export function remoteWorkerWaitingOnYou(input: RemoteWorkerRef): {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
} {
  const link = `[${studioThreadLinkLabel(input.title.slice(0, 200), "worker")}](${input.threadRef})`;
  return {
    text: `Remote worker ${link} on ${input.machineLabel} is waiting on the user: its run asked for an answer, a sign-in or an approval there. Persi shows the user that ask in the worker's thread, and it is that thread's to hold: do not tell the user, and never write Blockers for it. End this turn without a reply unless you can settle it yourself. You are woken again when its run finishes.`,
    notification: {
      source: { kind: "background_task" },
      replySources: [
        {
          kind: "thread",
          threadId: ThreadId.make(input.remoteThreadId),
          environmentId: EnvironmentId.make(input.environmentId),
          title: coordinatorSourceTitle(input.title) ?? "Worker",
        },
      ],
      outcome: "unknown",
      summary: `${link} on ${input.machineLabel} needs you.`,
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Asks = typeof OrchestratorMcpThreadAsks.Type;
const decodeAsks = Schema.decodeUnknownOption(OrchestratorMcpThreadAsks);
/** What a wait's answer says the thread asks; undefined from a machine that does not say. */
const asksOf = (answer: unknown): Asks | undefined =>
  isRecord(answer) ? Option.getOrUndefined(decodeAsks(answer.asks)) : undefined;

const same = (left: Asks | null | undefined, right: Asks | null | undefined) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

type Change = (row: RemoteWorkerRecord) => Partial<RemoteWorkerRecord>;

export const makeRemoteWorkerAsks = (deps: {
  readonly timings: RemoteWorkerFollowerTimingsShape;
  readonly scope: Scope.Scope;
  readonly findRow: (rowId: string) => Effect.Effect<RemoteWorkerRecord | undefined>;
  readonly update: (rowId: string, change: Change) => Effect.Effect<RemoteWorkerRecord | undefined>;
  /** Asks the row's machine, within its share of calls to that machine. */
  readonly ask: (
    row: RemoteWorkerRecord,
    input: {
      readonly tool: "studio_thread_read" | "studio_thread_wait";
      readonly arguments: Record<string, unknown>;
    },
  ) => Effect.Effect<unknown, RemoteStudioMcpClient.RemoteMcpError>;
  readonly setReachable: (machineId: string, value: boolean) => Effect.Effect<void>;
  readonly machineLabel: (machineId: string) => Effect.Effect<string>;
  readonly wake: (
    row: RemoteWorkerRecord,
    id: string,
    message: { readonly text: string; readonly notification: OrchestrationV2Notification },
  ) => Effect.Effect<unknown>;
}) => {
  const { timings, update } = deps;
  /** Rows whose last poll of an older machine saw a pending request. */
  const pendingSeen = new Set<string>();
  /**
   * The requests each row's machine last reported, and when each was first
   * seen. Kept here, not only on the row: a row that cannot be written must
   * not make every wait end at once.
   */
  const reported = new Map<string, Map<string, number>>();
  /** The run each row's caller was last told about. */
  const told = new Map<string, string>();
  const watches = new Map<string, Fiber.Fiber<void>>();

  /**
   * Whether the worker's thread has a request open to the person: true only
   * once one is seen on two polls in a row. Undefined when the other machine
   * could not say or the request is new; the last answer then stands.
   */
  const waitsOnPerson = (row: RemoteWorkerRecord) =>
    Effect.gen(function* () {
      if (row.remoteThreadId === null) return undefined;
      const read = yield* deps
        .ask(row, {
          tool: "studio_thread_read",
          arguments: { threadId: row.remoteThreadId, limit: 1, runLimit: 1 },
        })
        .pipe(Effect.result);
      if (read._tag === "Failure") return undefined;
      const thread = isRecord(read.success) ? read.success.thread : undefined;
      const count = isRecord(thread) ? thread.pendingRequestCount : undefined;
      if (typeof count !== "number") return undefined;
      if (count === 0) {
        pendingSeen.delete(row.id);
        return false;
      }
      // A Full access machine answers its own approvals within moments; only a
      // request still open on the next poll is waiting on the person.
      if (pendingSeen.has(row.id)) return true;
      pendingSeen.add(row.id);
      return undefined;
    });

  /** One notice per run: the orchestrator ignores a command id it already took. */
  const tellCaller = (row: RemoteWorkerRecord, runId: string | null) =>
    Effect.gen(function* () {
      if (!row.reportBack || row.remoteThreadId === null) return;
      yield* deps.wake(
        row,
        `remote-worker-waiting:${row.id}:${runId ?? "no-run"}`,
        remoteWorkerWaitingOnYou({
          environmentId: row.environmentId,
          remoteThreadId: row.remoteThreadId,
          title: row.title,
          threadRef: formatStudioThreadHref(row.remoteThreadId, row.environmentId),
          machineLabel: yield* deps.machineLabel(row.machineId),
        }),
      );
    });

  /** An older machine: its count is read after each wait, and confirmed once. */
  const noteFromCount = (row: RemoteWorkerRecord, runId: string | null, status: string) =>
    Effect.gen(function* () {
      let waiting = yield* waitsOnPerson(row);
      if (waiting === undefined && pendingSeen.has(row.id)) {
        // First sight of an open request: confirm it now, not a full wait from now.
        yield* Effect.sleep(Duration.millis(timings.confirmWaitingMs));
        waiting = yield* waitsOnPerson(row);
      }
      const shown =
        waiting === true ||
        (waiting === undefined && row.lastStatus === REMOTE_WORKER_WAITING_ON_YOU)
          ? REMOTE_WORKER_WAITING_ON_YOU
          : status;
      // It cannot name its asks: whatever a newer release there said is old news.
      if (row.lastStatus !== shown || row.asks)
        yield* update(row.id, (current) => ({
          lastStatus: shown,
          ...(current.asks ? { asks: null } : {}),
        }));
      if (shown === REMOTE_WORKER_WAITING_ON_YOU && row.lastStatus !== REMOTE_WORKER_WAITING_ON_YOU)
        yield* tellCaller(row, runId);
    });

  /** Remembers what was reported, keeping when each request was first seen. */
  const remember = (rowId: string, asks: Asks, at: number) => {
    const before = reported.get(rowId);
    const seen = new Map(asks.requests.map(({ id }) => [id, before?.get(id) ?? at]));
    reported.set(rowId, seen);
    return seen;
  };

  const knownIds = (row: RemoteWorkerRecord) => [
    ...(reported.get(row.id)?.keys() ?? row.asks?.requests.map(({ id }) => id) ?? []),
  ];

  /** The arguments that let a wait on this row's run end on a new or answered request. */
  const waitArguments = (row: RemoteWorkerRecord, runId: string | null) => ({
    knownAskIds: knownIds(row),
    // An ask the caller has not been told of yet is looked at again soon.
    timeoutMs:
      knownIds(row).length > 0 && told.get(row.id) !== (runId ?? "no-run")
        ? Math.min(timings.waitMs, timings.confirmWaitingMs)
        : timings.waitMs,
  });

  /**
   * Notes what a run still open asks the person, from the answer to the wait
   * that `startedAt` began. It is shown at once; the caller is told only of a
   * request that stayed open past the confirmation, as a turn of its own costs
   * more than a mark that comes and goes.
   */
  const noteOpenRun = (
    row: RemoteWorkerRecord,
    runId: string | null,
    status: string,
    answer: Record<string, unknown>,
    startedAt: number,
  ) =>
    Effect.gen(function* () {
      const asks = asksOf(answer);
      if (asks === undefined) {
        reported.delete(row.id);
        yield* noteFromCount(row, runId, status);
        if (answer.timedOut !== true) yield* Effect.sleep(Duration.millis(timings.backoffStartMs));
        return;
      }
      pendingSeen.delete(row.id);
      const at = yield* Clock.currentTimeMillis;
      const seen = remember(row.id, asks, at);
      const shown = asks.requests.length > 0 ? REMOTE_WORKER_WAITING_ON_YOU : status;
      if (row.lastStatus !== shown || !same(row.asks, asks))
        yield* update(row.id, () => ({ lastStatus: shown, asks }));
      const run = runId ?? "no-run";
      if (
        told.get(row.id) !== run &&
        [...seen.values()].some((since) => at - since >= timings.confirmWaitingMs)
      ) {
        told.set(row.id, run);
        yield* tellCaller(row, runId);
      }
      // However it answers, a machine is asked at most this often.
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (elapsed < timings.askFloorMs)
        yield* Effect.sleep(Duration.millis(timings.askFloorMs - elapsed));
    });

  /**
   * Keeps the requests the run left open as it ended, before the row goes
   * idle. Its decision waits for the watch's first look: read right now, it may
   * still be the one an earlier report left open.
   */
  const noteEndedRun = (row: RemoteWorkerRecord, answer: Record<string, unknown>) =>
    Effect.gen(function* () {
      const said = asksOf(answer);
      const asks = said ? { ...said, decision: null } : null;
      if (asks === null) reported.delete(row.id);
      else remember(row.id, asks, yield* Clock.currentTimeMillis);
      if (!same(row.asks, asks)) yield* update(row.id, () => ({ asks }));
    });

  /**
   * After a worker finished: what its thread still asks the person, until that
   * is settled over there. Its report may be read a moment after its run ends,
   * so nothing open is believed only on the second look in a row.
   */
  const ended = (row: RemoteWorkerRecord | undefined) =>
    row !== undefined && (row.state === "idle" || row.state === "wake_pending");

  const watchLoop = (rowId: string) =>
    Effect.gen(function* () {
      /** Never over what a run followed again meanwhile has reported. */
      const keep = (asks: Asks | null) =>
        update(rowId, (current) => (ended(current) ? { asks } : {}));
      let quiet = 0;
      let pause = timings.askFirstLookMs;
      let failure = timings.askRecheckMs;
      while (true) {
        yield* Effect.sleep(Duration.millis(pause));
        const row = yield* deps.findRow(rowId);
        if (!row || !ended(row) || row.remoteThreadId === null) return;
        const result = yield* deps
          .ask(row, {
            tool: "studio_thread_wait",
            arguments: { threadId: row.remoteThreadId, timeoutMs: 1, knownAskIds: knownIds(row) },
          })
          .pipe(Effect.result);
        if (!ended(yield* deps.findRow(rowId))) return;
        const close = row.asks ? keep(null) : Effect.void;
        if (result._tag === "Failure") {
          const { reason, remoteCode } = result.failure;
          if (
            ["identity_mismatch", "unknown_machine", "unsupported", "refused"].includes(reason) ||
            remoteCode === "thread_not_found"
          ) {
            yield* close;
            return;
          }
          // Its last word stands, uncounted, until that machine answers again.
          yield* deps.setReachable(row.machineId, false);
          pause = failure;
          failure = Math.min(failure * 2, timings.backoffMaxMs);
          continue;
        }
        yield* deps.setReachable(row.machineId, true);
        failure = timings.askRecheckMs;
        pause = timings.askRecheckMs;
        const asks = asksOf(result.success);
        if (asks === undefined) {
          yield* close;
          return;
        }
        remember(rowId, asks, yield* Clock.currentTimeMillis);
        const status = isRecord(result.success) ? result.success.status : undefined;
        const working =
          typeof status === "string" && status !== "idle" && !isTerminalThreadStatus(status);
        quiet = !working && asks.requests.length === 0 && asks.decision === null ? quiet + 1 : 0;
        if (quiet >= 2) {
          yield* close;
          return;
        }
        if (!same(row.asks, asks)) yield* keep(asks);
      }
    });

  /** Starts the watch above, afresh when one is already waiting for its next look. */
  const watch = (rowId: string) =>
    Effect.gen(function* () {
      const running = watches.get(rowId);
      if (running) yield* Fiber.interrupt(running);
      const fiber = yield* watchLoop(rowId).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("The watch on a finished remote worker stopped.", { rowId, cause }),
        ),
        Effect.forkIn(deps.scope),
      );
      watches.set(rowId, fiber);
    });

  return {
    waitArguments,
    noteOpenRun,
    noteEndedRun,
    /** Watches a worker its follower is done with, when its machine reports asks. */
    watchEnded: (rowId: string) =>
      Effect.suspend(() => (reported.has(rowId) ? watch(rowId) : Effect.void)),
    watch,
  };
};
