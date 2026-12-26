import {
  CommandId,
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

/**
 * Did the handoff itself end this run? Only its own request, the newest one, says
 * so. A run a person stopped (Stop names no cause), an update, the server or
 * another agent interrupted, or that finished by itself, is not started again; nor
 * is one that cannot be read.
 */
export const interruptedByHandoff = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
): Effect.Effect<boolean> =>
  projections
    .getThreadRecords(threadId, ["runs", "turnItems"], {
      runIds: [runId],
      turnItemRunIds: [runId],
      turnItemTypes: ["run_interrupt_request"],
    })
    .pipe(
      Effect.map((records) => {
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
        Effect.logWarning("Handoff could not read the turn it interrupted", {
          threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

/**
 * Starts the turn a handoff interrupted again here, after the move definitely
 * did not happen, so the thread is not left stopped. One continuation per
 * interrupted run, however often it is asked for; a failure is only logged
 * (the hold's lastError already says what happened).
 */
export const resumeInterruptedTurn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  shell: OrchestrationV2ThreadShell,
) =>
  shell.activeRunId === null
    ? Effect.void
    : orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`handoff-resume:${shell.activeRunId}`),
          messageId: MessageId.make(`handoff-resume:${shell.activeRunId}`),
          threadId: shell.id,
          manualContinuationOfRunId: shell.activeRunId,
          text: HANDOFF_RESUME_TEXT,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("Handoff could not resume the turn it interrupted", {
              threadId: shell.id,
              cause,
            }),
          ),
        );
