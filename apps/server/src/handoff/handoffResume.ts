import {
  CommandId,
  type HandoffModeError,
  handoffRunEnding,
  isResumableHandoffEnding,
  MessageId,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isPersonStopRequest } from "../orchestration-v2/systemInterruptReasons.ts";
import type { HandoffThreadRecord } from "./handoffState.ts";

/** What the resumed turn opens with on this machine. */
export const HANDOFF_RESUME_TEXT =
  "The handoff to another machine did not happen, so this turn continues here. Continue where you left off.";

const HANDOFF_INTERRUPT_PREFIX = "Handing this thread to ";

/** The reason a move gives when it stops a running turn; its request is known by it later. */
export const handoffInterruptReason = (machineLabel: string) =>
  `${HANDOFF_INTERRUPT_PREFIX}${machineLabel}.`;

/** Refused before anything on the thread changes: a child whose owner has not settled it. */
export const UNSETTLED_CHILD_REFUSAL =
  "A child's owning process or machine has not settled its work. Keep it unknown and reconcile it on the owning host before handing off.";

/** The same refusal in the destination's words. */
export const UNKNOWN_CHILD_REFUSAL =
  "A child still has unknown execution ownership. Reconcile it on its owning host before takeover.";

export const hasUnsettledChild = (checkpoint: {
  readonly children?: ReadonlyArray<{ readonly disposition: string }> | undefined;
}) => checkpoint.children?.some((child) => child.disposition === "unknown") === true;

const HANDOFF_RESUME_PREFIX = "handoff-resume:";

/** The restart of a turn a handoff stopped, as this file sends it. */
export const isHandoffResume = (command: {
  readonly type: string;
  readonly commandId: string;
  readonly creationSource?: string | undefined;
  readonly manualContinuationOfRunId?: string | undefined;
}) =>
  command.type === "message.dispatch" &&
  command.creationSource === "server" &&
  command.manualContinuationOfRunId !== undefined &&
  command.commandId === `${HANDOFF_RESUME_PREFIX}${command.manualContinuationOfRunId}`;

/** Why the turn gate refused a restart for now: the same command is judged again later. */
export class HandoffResumeWaits extends Error {}

/**
 * A refusal the orchestrator decided stays decided for one command id. A restart
 * the gate holds back, or one that failed before a decision (storage), is not decided.
 */
export const isUndecidedResume = (
  command: Parameters<typeof isHandoffResume>[0],
  error: { readonly _tag: string; readonly cause?: unknown },
) =>
  isHandoffResume(command) &&
  !(error._tag === "OrchestratorDispatchError" && typeof error.cause === "string");

/** What became of a restart: over for good, or to be tried again, and why. */
export type ResumeOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "waits"; readonly reason: string };

const DONE: ResumeOutcome = { kind: "done" };
const waits = (reason: string): ResumeOutcome => ({ kind: "waits", reason });

/**
 * Did the handoff itself end this run? Only its own request, the newest one, says
 * so. A run a person stopped (Stop names no cause), an update, the server or
 * another agent interrupted, or that finished by itself, is not started again.
 * Null when the run could not be read, which decides nothing.
 */
const interruptedByHandoff = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
): Effect.Effect<boolean | null> =>
  projections
    .getThreadRecords(threadId, ["runs", "turnItems"], {
      runIds: [runId],
      turnItemRunIds: [runId],
      turnItemTypes: ["run_interrupt_request"],
    })
    .pipe(
      Effect.map((records): boolean | null => {
        const run = records.runs.find((candidate) => candidate.id === runId);
        const requests = records.turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" ? [item] : [],
        );
        const newest = requests.at(-1);
        if (run === undefined || newest === undefined) return false;
        if (requests.some(isPersonStopRequest)) return false;
        if (newest.cause !== "agent" || !newest.message.startsWith(HANDOFF_INTERRUPT_PREFIX)) {
          return false;
        }
        return isResumableHandoffEnding(
          handoffRunEnding({
            status: run.status,
            interruptCause: newest.cause,
            fencedBy: "handoff",
          }),
        );
      }),
      Effect.catchCause((cause) =>
        Effect.logDebug("Handoff could not read the turn it interrupted", {
          threadId,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );

/**
 * Starts `runId`, which a handoff interrupted, again here once the move
 * definitely did not happen, so the thread is not left stopped. One
 * continuation per interrupted run, however often it is asked for.
 */
export const resumeInterruptedTurn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  runId: RunId,
): Effect.Effect<ResumeOutcome> =>
  orchestrator
    .dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${HANDOFF_RESUME_PREFIX}${runId}`),
      messageId: MessageId.make(`${HANDOFF_RESUME_PREFIX}${runId}`),
      threadId,
      manualContinuationOfRunId: runId,
      text: HANDOFF_RESUME_TEXT,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    })
    .pipe(
      Effect.as(DONE),
      Effect.catch((error) => {
        const cause = "cause" in error ? error.cause : undefined;
        if (cause instanceof HandoffResumeWaits) return Effect.succeed(waits(cause.message));
        const decided =
          error._tag === "OrchestratorCommandPreviouslyRejectedError" ||
          error._tag === "OrchestratorCommandIdConflictError" ||
          error._tag === "OrchestratorTeamRulesRefusedError" ||
          (error._tag === "OrchestratorDispatchError" && typeof cause === "string");
        return decided
          ? Effect.logWarning("Handoff will not resume the turn it interrupted", {
              threadId,
              error,
            }).pipe(Effect.as(DONE))
          : notStarted(threadId, error);
      }),
      Effect.catchDefect((defect) => notStarted(threadId, defect)),
    );

/** Asked again every tick, so the log keeps its level low; the thread says it waits. */
const notStarted = (threadId: ThreadId, cause: unknown) =>
  Effect.logDebug("Handoff could not resume the turn it interrupted yet", { threadId, cause }).pipe(
    Effect.as(waits("The app could not start it yet.")),
  );

const RUN_NOT_READ = "The app could not read the stopped turn yet.";

/** Restarts the run only when the handoff is what stopped it. */
export const makeResumeTurn =
  (
    orchestrator: Orchestrator.OrchestratorV2["Service"],
    projections: ProjectionStore.ProjectionStoreV2["Service"],
  ) =>
  (threadId: ThreadId, runId: RunId): Effect.Effect<ResumeOutcome> =>
    interruptedByHandoff(projections, threadId, runId).pipe(
      Effect.flatMap((ours) =>
        ours === null
          ? Effect.succeed(waits(RUN_NOT_READ))
          : ours
            ? resumeInterruptedTurn(orchestrator, threadId, runId)
            : Effect.succeed(DONE),
      ),
    );

/**
 * What a hold that is given back still owes the thread: nothing, the run this
 * move stopped, or (`"cut"`, a move this process did not finish) the run the
 * record says a handoff stopped.
 */
export type OwedRun = RunId | "cut" | null;

/** Read in the same write that gives the hold back, so a stop between the two loses nothing. */
export const owedBy = (record: HandoffThreadRecord, owed: OwedRun): string | null =>
  (owed === "cut" ? null : owed) ??
  record.resumeOwed ??
  (owed === "cut" && record.fencedBy === "handoff"
    ? // A hold from before the mark: the newest checkpoint names the run that was stopped.
      (record.checkpoint?.latestRunId ?? null)
    : null);

const RESUME_WAITS = "The turn this handoff stopped starts again here once it can. ";
/** A refusal that names what the person has to allow stays readable. */
const KEPT_ERROR = "Not moved: ";

const withWait = (record: HandoffThreadRecord, reason: string): HandoffThreadRecord => {
  const lastError = `${RESUME_WAITS}${reason}`.slice(0, 500);
  return record.lastError === lastError || record.lastError?.startsWith(KEPT_ERROR) === true
    ? record
    : { ...record, lastError };
};

const settled = (record: HandoffThreadRecord, runId: string): HandoffThreadRecord =>
  record.resumeOwed !== runId
    ? record
    : {
        ...record,
        resumeOwed: null,
        lastError: record.lastError?.startsWith(RESUME_WAITS) === true ? null : record.lastError,
      };

/**
 * Starts the turns that given-back holds still owe. The mark stays on the record
 * until the restart is accepted or can never happen: a pause, a storage error or
 * a restart of the app only delays it. Call it under the thread's lock.
 */
export const makePayOwed =
  (deps: {
    readonly recordOf: (
      threadId: ThreadId,
    ) => Effect.Effect<HandoffThreadRecord | undefined, HandoffModeError>;
    readonly updateRecord: (
      threadId: ThreadId,
      change: (record: HandoffThreadRecord) => HandoffThreadRecord,
    ) => Effect.Effect<unknown, HandoffModeError>;
    readonly shellOf: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadShell, HandoffModeError>;
    readonly resumeTurn: (threadId: ThreadId, runId: RunId) => Effect.Effect<ResumeOutcome>;
  }) =>
  (threadId: ThreadId): Effect.Effect<void> =>
    Effect.gen(function* () {
      const record = yield* deps.recordOf(threadId);
      const runId = (record?.resumeOwed ?? null) as RunId | null;
      if (record === undefined || runId === null || record.lease?.state === "handing-off") return;
      const settle = deps.updateRecord(threadId, (current) => settled(current, runId));
      if (record.continuedOn !== null) return yield* settle;
      const shell = yield* deps
        .shellOf(threadId)
        .pipe(
          Effect.catch((error) =>
            error.code === "not_found" ? Effect.succeed(null) : Effect.fail(error),
          ),
        );
      // Asked to stop but still running: what it owes shows once it ends.
      if (shell?.activeRunId === runId) return;
      // Another turn runs, or the thread is gone: nothing is owed any more. Whether a
      // turn ran since is the orchestrator's to judge; it tells a queued one apart.
      if (shell === null || shell.activeRunId !== null) return yield* settle;
      const outcome = yield* deps.resumeTurn(threadId, runId);
      yield* outcome.kind === "done"
        ? settle
        : deps.updateRecord(threadId, (current) =>
            current.resumeOwed === runId ? withWait(current, outcome.reason) : current,
          );
    }).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logInfo("Handoff still owes a thread its stopped turn", { threadId, cause }),
      ),
    );
