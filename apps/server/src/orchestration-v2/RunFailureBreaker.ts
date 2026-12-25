import {
  ORCHESTRATION_V2_WORKSPACE_MISSING_FAILURE_CODE,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@specweave-studio/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@specweave-studio/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import { isNativeMaintenanceCommand } from "./QueueFollowsThread.ts";
import { PROVIDER_FALLBACK_MESSAGE_PREFIX } from "./providerOpenFailure.ts";
import { isPersonStopRequest } from "./systemInterruptReasons.ts";
import { PROVIDER_RETRY_MESSAGE_PREFIX } from "./unopenableFallback.ts";

/**
 * After this many failed runs in a row, a thread stops starting runs by
 * itself. On October 21, 2026 one thread failed 21 times in a row, 15 of them
 * routine fires, each paying for the next attempt and burying real errors.
 */
const FAILED_RUN_BREAKER_LIMIT = 3;

const FINISHED: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

type BreakerRun = Pick<OrchestrationV2Run, "ordinal" | "status"> & {
  readonly id?: string;
  readonly rootNodeId?: string | null;
  readonly userMessageId?: string;
};
type BreakerMessage = Pick<OrchestrationV2ConversationMessage, "role" | "creationSource"> & {
  readonly id: string;
  readonly scheduledTaskId?: string | undefined;
};

/**
 * A run started by a person's or an agent's message, or a routine's Run now.
 * Its failure opens a new streak: the runs before it no longer count.
 */
function startsFreshStreak(run: BreakerRun, messages: ReadonlyArray<BreakerMessage>): boolean {
  if (run.userMessageId === undefined) return false;
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined || message.role !== "user") return false;
  if (message.id.startsWith(ROUTINE_MESSAGE_PREFIX))
    return isManualRoutineFire(message.id, message.scheduledTaskId);
  return message.creationSource !== "server";
}

/**
 * Whether the run ended because its folder was not there. No provider started,
 * and the next run looks for the folder again, so it says nothing about whether
 * the thread keeps failing. A branch that is gone (`workspace_branch_missing`)
 * does not come back by itself and still counts.
 */
function failedOnMissingFolder(
  run: BreakerRun,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  if (run.id === undefined) return false;
  let latest: Extract<OrchestrationV2TurnItem, { type: "error" }> | null = null;
  for (const item of turnItems) {
    if (item.type !== "error" || item.status !== "failed" || item.runId !== run.id) continue;
    if (run.rootNodeId !== undefined && item.nodeId !== run.rootNodeId) continue;
    const newer =
      latest === null
        ? 1
        : DateTime.toEpochMillis(item.updatedAt) - DateTime.toEpochMillis(latest.updatedAt) ||
          item.ordinal - latest.ordinal;
    if (newer > 0) latest = item;
  }
  return latest?.failure.code === ORCHESTRATION_V2_WORKSPACE_MISSING_FAILURE_CODE;
}

/**
 * How many of the thread's latest finished runs failed, counting back to the
 * first that did not, or to the failed run a person's message started. A run
 * that found no folder is passed over: it neither counts nor ends the streak.
 */
export function trailingFailedRuns(
  runs: ReadonlyArray<BreakerRun>,
  messages: ReadonlyArray<BreakerMessage> = [],
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
): number {
  const finished = runs
    .filter((run) => FINISHED.has(run.status))
    .toSorted((left, right) => right.ordinal - left.ordinal);
  let failed = 0;
  for (const run of finished) {
    if (run.status !== "failed") break;
    if (!failedOnMissingFolder(run, turnItems)) failed++;
    if (startsFreshStreak(run, messages)) break;
  }
  return failed;
}

/**
 * Why an automatic run (isBreakerGuardedRun) may not start, or null when it may. A person's or an agent's
 * message always starts and resets the count: its own retry starts a new streak.
 */
export function failedRunBreakerRefusal(
  automatic: boolean,
  runs: ReadonlyArray<BreakerRun>,
  messages: ReadonlyArray<BreakerMessage> = [],
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
): string | null {
  if (!automatic) return null;
  const failed = trailingFailedRuns(runs, messages, turnItems);
  return failed < FAILED_RUN_BREAKER_LIMIT
    ? null
    : `Automatic runs are paused in this thread: its last ${failed} runs failed. Read the last error, fix the cause, then send a message or use Run now on the routine to run it again.`;
}

const ROUTINE_MESSAGE_PREFIX = "scheduled-task-message:";

/**
 * A person's Run now of a routine. Its fire key is `<task>:manual:<command>`
 * or `<task>:<uuid>:manual` (ScheduledTaskService), read after the task's own
 * id so a task id that itself contains `:manual` never passes for one. It is
 * how someone retries a routine after fixing it, so the breaker lets it
 * through. Without the task id a fire counts as automatic.
 */
function isManualRoutineFire(messageId: string, scheduledTaskId: string | undefined): boolean {
  if (scheduledTaskId === undefined) return false;
  const prefix = `${ROUTINE_MESSAGE_PREFIX}${scheduledTaskId}:`;
  if (!messageId.startsWith(prefix)) return false;
  const rest = messageId.slice(prefix.length);
  return rest.startsWith("manual:") || /^[^:]+:manual$/.test(rest);
}

/**
 * The runs a thread starts by itself again and again: routine fires (their
 * message id, see ScheduledTaskOccurrence) and the server's retry or fallback
 * of a provider that failed to open. Usage-limit fallbacks are capped by
 * LIMIT_FALLBACK_MAX_HOPS and a limit resume waits for the reset, so their
 * policy stays with usage-limit recovery.
 */
export function isBreakerGuardedRun(command: {
  readonly commandId: string;
  readonly messageId: string;
  readonly creationSource?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
}): boolean {
  if (command.messageId.startsWith(ROUTINE_MESSAGE_PREFIX))
    return !isManualRoutineFire(command.messageId, command.scheduledTaskId);
  return (
    command.creationSource === "server" &&
    [PROVIDER_FALLBACK_MESSAGE_PREFIX, PROVIDER_RETRY_MESSAGE_PREFIX].some(
      (prefix) => command.commandId.startsWith(prefix) || command.messageId.startsWith(prefix),
    )
  );
}

/**
 * A queued run the thread would start by itself, judged by its message id
 * alone (a queued run keeps no command): a scheduled routine fire, or the
 * server's provider retry or fallback for this thread.
 */
export function isBreakerGuardedQueuedMessage(
  messageId: string,
  threadId: string,
  scheduledTaskId: string | undefined,
): boolean {
  if (messageId.startsWith(ROUTINE_MESSAGE_PREFIX))
    return !isManualRoutineFire(messageId, scheduledTaskId);
  return [PROVIDER_FALLBACK_MESSAGE_PREFIX, PROVIDER_RETRY_MESSAGE_PREFIX].some((prefix) =>
    messageId.startsWith(`${prefix}${threadId}:`),
  );
}

/** The release of a queue that a missing folder held; the failed run's id follows. */
const FOLDER_HOLD_RELEASED_COMMAND_PREFIX = "command:folder-hold-released:";

/** One id per failed run, so a tick that asks again replays the first answer. */
export const folderHoldReleaseCommandId = (runId: string): string =>
  `${FOLDER_HOLD_RELEASED_COMMAND_PREFIX}${runId}`;

export const isFolderHoldRelease = (commandId: string): boolean =>
  commandId.startsWith(FOLDER_HOLD_RELEASED_COMMAND_PREFIX);

/** Whether a run on this message shows the thread moved past an earlier hold. */
function movedPastHold(
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean {
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined) return false;
  // A routine never fires into a held or stopped thread, so its run shows neither was left.
  if (message.scheduledTaskId !== undefined) return true;
  return (
    message.creationSource !== "server" &&
    message.createdBy !== "system" &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    !isNativeMaintenanceCommand(message)
  );
}

/**
 * Why the app may not release this thread's queue by itself, or null when only
 * a missing folder holds it. Everyone else's hold stays: a person's Stop, the
 * restart's, and one from an earlier failure that a wake ran ahead of.
 * Resolve's hold is refused before this.
 */
export function folderHoldReleaseRefusal(input: {
  readonly commandId: string;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string | null {
  const { runs, messages, turnItems } = input;
  const failed = latestExecutedRun(runs);
  if (
    failed === null ||
    input.commandId !== folderHoldReleaseCommandId(failed.id) ||
    latestRootProviderFailure(failed, turnItems)?.code !==
      ORCHESTRATION_V2_WORKSPACE_MISSING_FAILURE_CODE
  )
    return "The thread's last run did not stop on a missing folder.";
  const held = runs.filter((run) => run.status === "queued" && run.queueHeld === true);
  if (held.length === 0) return "The thread's queue is not on hold.";
  if (
    held.some((run) => run.queueHeldForRestart === true) ||
    // Older queued work means this run went ahead of a queue that was held already.
    (!movedPastHold(failed, messages) && held.some((run) => run.ordinal < failed.ordinal))
  )
    return "The queue was on hold before the folder went missing.";
  const stops = turnItems.filter(
    (item) => item.type === "run_interrupt_request" && isPersonStopRequest(item),
  );
  if (stops.length === 0) return null;
  const stoppedAt = Math.max(...stops.map((item) => DateTime.toEpochMillis(item.updatedAt)));
  const stoppedRunIds = new Set(stops.map((item) => item.runId));
  const continued = runs.some(
    (run) =>
      run.status !== "queued" &&
      run.completedAt !== null &&
      !stoppedRunIds.has(run.id) &&
      DateTime.toEpochMillis(run.completedAt) > stoppedAt &&
      movedPastHold(run, messages),
  );
  return continued ? null : "A person stopped this thread, so its queue waits for them.";
}
