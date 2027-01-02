import * as DateTime from "effect/DateTime";
import {
  isPersonAnswer,
  type CardAnswerProvenance,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX } from "@specweave-studio/shared/projectAttention";
import { visibleThreadPullRequests } from "@specweave-studio/shared/threadPullRequests";

import { boardStatus } from "../project/IncrementCopies.ts";
import { specweaveAgentScope } from "../provider/RuntimeInstructions.ts";
import { messageSentByPerson } from "./messageSenderNote.ts";
import { sentFromPersonsPhone } from "./openDecisionNote.ts";
import { questionAnswerRequestId, withLiveCardAnswerMessages } from "./questionAnswerText.ts";
import {
  isReadOnlyOrReviewRequestText,
  isSideQuestionText,
  isStopOrPauseText,
  taskKeyForIncrementTaskId,
} from "./unfinishedWorkStopPolicy.ts";

export const WORK_PROGRESS_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "subagent",
  "dynamic_tool",
]);

const INCREMENT_ID_PATTERN = /^\d{4,}[a-z]?-[a-z0-9]+(?:-[a-z0-9]+)*$/iu;

export function isUnfinishedWorkContinuationMessageId(
  messageId: string | null | undefined,
): boolean {
  return (
    typeof messageId === "string" &&
    messageId.startsWith(UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX)
  );
}

export function hasActiveOpenPullRequestWatch(
  pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined,
): boolean {
  return visibleThreadPullRequests(pullRequests ?? []).some(
    (link) => link.watch !== undefined && (link.snapshot == null || link.snapshot.state === "open"),
  );
}

/**
 * Checks whether a leased `claimed` task belongs to this thread, either via
 * the latest per-thread claim binding (`boundTaskId`/`boundAt`) or via the
 * ledger `owner` matching this thread's SpecWeave scope (`#<scope>`) or thread
 * identity. Checking `task.owner` preserves a thread's earlier claims even
 * after it claims or finishes a second task (which overwrites `boundTaskId`).
 */
function claimedTaskHeldByThisThread(
  increment: ThreadIncrementProgress,
  task: ThreadIncrementProgress["tasks"][number],
  ownScope: string,
  boundScopedOwner: string | undefined,
): boolean {
  if (
    increment.boundTaskId === task.id &&
    increment.boundAt != null &&
    task.changedAt != null &&
    task.changedAt === increment.boundAt
  ) {
    return true;
  }
  const taskOwner = task.owner?.trim() ?? "";
  if (taskOwner.length === 0) return false;
  const threadId = String(increment.threadId);
  if (
    taskOwner.endsWith(`#${ownScope}`) ||
    taskOwner === threadId ||
    taskOwner.endsWith(`#${threadId}`) ||
    taskOwner.startsWith(`${threadId}@`)
  ) {
    return true;
  }
  return boundScopedOwner !== undefined && taskOwner === boundScopedOwner;
}

/**
 * Remaining incomplete tasks on a manually bound active SpecWeave increment
 * owned by this thread, excluding any task actively leased by another worker
 * and intersected with `assignedTaskKeys` when the assignment scoped this
 * thread to specific task IDs.
 */
export function incrementRemainingTasksForContinuation(input: {
  readonly increment: ThreadIncrementProgress | undefined;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly siblingOwnsIncrement?: boolean | undefined;
  readonly siblingClaimedTaskIds?: ReadonlySet<string> | undefined;
  readonly assignedTaskKeys?: ReadonlySet<string> | null | undefined;
  readonly excludedTaskKeys?: ReadonlySet<string> | undefined;
}): ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }> {
  const { increment } = input;
  if (increment === undefined) return [];
  if (input.siblingOwnsIncrement === true) return [];
  if (hasActiveOpenPullRequestWatch(input.pullRequests)) return [];
  if (boardStatus(increment.status) !== "active") return [];
  if (increment.binding !== "manual") return [];
  if (!INCREMENT_ID_PATTERN.test(increment.incrementId)) return [];
  if (!increment.readable || increment.tasks.length === 0) return [];
  const scopedTaskKeys =
    input.assignedTaskKeys != null && input.assignedTaskKeys.size > 0
      ? input.assignedTaskKeys
      : null;
  const excludedKeys =
    input.excludedTaskKeys != null && input.excludedTaskKeys.size > 0
      ? input.excludedTaskKeys
      : null;
  const ownScope = specweaveAgentScope(String(increment.threadId));
  const rawBoundOwner =
    increment.boundTaskId != null && increment.boundAt != null
      ? increment.tasks
          .find(
            (entry) =>
              entry.id === increment.boundTaskId &&
              entry.changedAt != null &&
              entry.changedAt === increment.boundAt,
          )
          ?.owner?.trim()
      : undefined;
  const boundScopedOwner =
    rawBoundOwner !== undefined && rawBoundOwner.includes("#") ? rawBoundOwner : undefined;
  return increment.tasks
    .filter((task) => {
      if (
        task.status !== "planned" &&
        task.status !== "claimed" &&
        task.status !== "stale" &&
        task.status !== "released"
      ) {
        return false;
      }
      if (scopedTaskKeys !== null || excludedKeys !== null) {
        const key = taskKeyForIncrementTaskId(task.id);
        if (scopedTaskKeys !== null && (key === null || !scopedTaskKeys.has(key))) {
          return false;
        }
        if (excludedKeys !== null && key !== null && excludedKeys.has(key)) {
          return false;
        }
      }
      if (input.siblingClaimedTaskIds?.has(task.id) === true) {
        return false;
      }
      if (
        task.status === "claimed" &&
        task.leased === true &&
        !claimedTaskHeldByThisThread(increment, task, ownScope, boundScopedOwner)
      ) {
        return false;
      }
      return true;
    })
    .map((task) => ({ id: task.id, title: task.title, status: task.status }));
}

function normalizeForRepeatCheck(text: string | null | undefined): string {
  return (text ?? "").replaceAll(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * Stops automatic continuation immediately if the previous automatic
 * continuation made zero tool/edit/command progress or repeated the previous
 * assistant reply verbatim.
 */
export function unfinishedWorkContinuationStagnated(input: {
  readonly completedRun: {
    readonly userMessageId?: string | null | undefined;
    readonly startMessageId?: string | null | undefined;
  };
  readonly completedRunTurnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type">>;
  readonly completedAssistantText: string | null | undefined;
  readonly previousAssistantText?: string | null | undefined;
}): boolean {
  const wasAutoContinuation =
    isUnfinishedWorkContinuationMessageId(input.completedRun.userMessageId) ||
    isUnfinishedWorkContinuationMessageId(input.completedRun.startMessageId);
  if (!wasAutoContinuation) return false;
  const hasWorkProgress = input.completedRunTurnItems.some((item) =>
    WORK_PROGRESS_TURN_ITEM_TYPES.has(item.type),
  );
  if (!hasWorkProgress) return true;
  const current = normalizeForRepeatCheck(input.completedAssistantText);
  const previous = normalizeForRepeatCheck(input.previousAssistantText);
  return current.length > 0 && current === previous;
}

export function unfinishedWorkMessageIdFor(completedRunId: string): string {
  return `${UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX}${completedRunId}`;
}

export function unfinishedWorkCommandIdFor(threadId: string, completedRunId: string): string {
  return `server:unfinished-continue:${threadId}:${completedRunId}`;
}

export function timestampMs(value: unknown): number | null {
  if (value == null) return null;
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export type MessageProvenanceSlice = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "createdBy" | "creationSource" | "scheduledTaskId" | "senderThreadId" | "peerMessage"
> & {
  readonly runId?: string | null | undefined;
  readonly createdAt?: unknown;
  readonly text?: string | undefined;
  readonly attachments?: ReadonlyArray<unknown>;
};

export type ControlTurnItemSlice = Pick<OrchestrationV2TurnItem, "type"> & {
  readonly runId?: string | null | undefined;
  readonly status?: string | undefined;
  readonly startedAt?: unknown;
  readonly completedAt?: unknown;
  readonly updatedAt?: unknown;
  readonly requestId?: string | null | undefined;
  readonly cause?: string | null | undefined;
  readonly message?: string | null | undefined;
  readonly answeredBy?: CardAnswerProvenance | undefined;
  readonly questionAnswer?:
    | {
        readonly requestId?: string | null | undefined;
        readonly answers?: Readonly<Record<string, unknown>> | undefined;
        readonly answeredBy?: CardAnswerProvenance | undefined;
        readonly answeredByThreadId?: string | undefined;
        readonly answeredInChat?: boolean | undefined;
      }
    | undefined;
};

/**
 * Genuine person input: direct web/mobile chat messages, person-answered
 * question cards (`isPersonAnswer`), and Telegram messages
 * (`sentFromPersonsPhone`). Inter-thread FYI messages, peer wakes, routines,
 * and server recoveries return false.
 */
export function isGenuinePersonMessage(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
): boolean {
  if (message === undefined || !messageSentByPerson(message)) return false;
  const answerRequestId = questionAnswerRequestId(String(message.id));
  if (answerRequestId !== null) {
    const card = (turnItems ?? []).find(
      (item) =>
        item.type === "user_input_request" &&
        (item.requestId ?? item.questionAnswer?.requestId) === answerRequestId,
    );
    if (card?.questionAnswer !== undefined) {
      return (
        card.questionAnswer.answeredByThreadId === undefined &&
        isPersonAnswer(card.questionAnswer.answeredBy ?? card.answeredBy)
      );
    }
    return card?.status === "cancelled" && isPersonAnswer(card.answeredBy);
  }
  return message.creationSource !== "server" || sentFromPersonsPhone(String(message.id));
}

/**
 * Inputs that reset the per-assignment continuation cap: genuine person
 * messages or a direct non-peer assignment from the project coordinator.
 * Sibling FYI wakes, peer messages, routines, agent-answered cards, and server
 * recovery wakes never reset the cap.
 */
const PROVIDER_MAINTENANCE_COMMAND =
  /^\/(?:compact|logout|clear|context|status|cost|usage|model|memory|help|doctor|permissions|config|theme|vim|rewind|rename|copy|export|mcp|fast|effort|thinking)(?:\s+.*)?$/iu;

export function isProviderMaintenanceCommandText(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  return PROVIDER_MAINTENANCE_COMMAND.test(raw.trim());
}

export function resetsUnfinishedWorkCap(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): boolean {
  if (isProviderMaintenanceCommandText(message?.text)) return false;
  if (isGenuinePersonMessage(message, turnItems)) return true;
  if (
    message === undefined ||
    message.scheduledTaskId != null ||
    message.peerMessage != null ||
    message.senderThreadId == null
  ) {
    return false;
  }
  const sender = String(message.senderThreadId);
  if (coordinatorThreadId != null) {
    return sender === coordinatorThreadId;
  }
  return sender.startsWith("project-coordinator:");
}

/**
 * Identifies the thread's initial assignment message (first non-continuation
 * run's user message, or earliest message) so stops, scope limits, and
 * publication holds in an agent-launched thread's own brief apply without
 * giving later sibling FYIs authority over the thread.
 */
export function initialAssignmentMessageId(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
): string | undefined {
  let earliestRun: Pick<UnfinishedWorkRunSlice, "ordinal" | "userMessageId"> | undefined;
  for (const run of runs) {
    if (isUnfinishedWorkContinuationMessageId(String(run.userMessageId))) continue;
    if (earliestRun === undefined || run.ordinal < earliestRun.ordinal) {
      earliestRun = run;
    }
  }
  if (earliestRun !== undefined) {
    return String(earliestRun.userMessageId);
  }
  const first = messages.find(
    (msg) =>
      msg.scheduledTaskId == null &&
      msg.peerMessage == null &&
      !isUnfinishedWorkContinuationMessageId(String(msg.id)),
  );
  return first ? String(first.id) : undefined;
}

/**
 * Messages with authority to stop or pause this thread: genuine person messages,
 * direct project-coordinator directives, person messages forwarded under
 * `createdBy: "user"` via `studio_thread_send`, and the thread's own initial
 * assignment brief (even when launched by a non-coordinator agent).
 */
export function isStopAuthorityMessage(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  initialAssignmentId?: string | undefined,
): boolean {
  if (isProviderMaintenanceCommandText(message?.text)) return false;
  if (resetsUnfinishedWorkCap(message, turnItems, coordinatorThreadId)) return true;
  if (
    message === undefined ||
    message.scheduledTaskId != null ||
    message.peerMessage != null ||
    isUnfinishedWorkContinuationMessageId(String(message.id))
  ) {
    return false;
  }
  if (message.createdBy === "user" && message.senderThreadId != null) {
    return true;
  }
  return initialAssignmentId !== undefined && String(message.id) === initialAssignmentId;
}

export function isUserStopOrPauseRequest(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  initialAssignmentId?: string | undefined,
): boolean {
  if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId, initialAssignmentId)) {
    return false;
  }
  return isStopOrPauseText(message?.text ?? "");
}

/**
 * True when the triggering message is a person side-question (ends with `?`
 * without an explicit continue/implement/finish imperative), so answering it
 * does not hijack the thread into editing increment tasks unless the reply
 * itself admits premature unblocked stopping.
 */
export function isPersonSideQuestion(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
): boolean {
  if (!isGenuinePersonMessage(message, turnItems)) return false;
  return isSideQuestionText(message?.text ?? "");
}

/**
 * True when the triggering stop-authority message asks for a review, audit,
 * summary, or status check in ordinary chat without an edit/fix/implement
 * directive, so review findings ("The migration is not complete yet") are not
 * treated as the worker's own unfinished implementation work.
 */
export function isReadOnlyOrReviewRequest(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  initialAssignmentId?: string | undefined,
): boolean {
  if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId, initialAssignmentId)) {
    return false;
  }
  return isReadOnlyOrReviewRequestText(message?.text ?? "");
}

export interface UnfinishedWorkRunSlice {
  readonly id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly userMessageId: string;
  readonly startMessageId?: string | null | undefined;
  readonly queueHeld?: boolean | undefined;
  readonly startedAt?: unknown;
  readonly completedAt?: unknown;
}

function latestMatchingMessage(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  predicate: (message: MessageProvenanceSlice) => boolean,
): MessageProvenanceSlice | undefined {
  const runOrdinalById = new Map<string, number>();
  const runOrdinalByUserMessageId = new Map<string, number>();
  for (const run of runs) {
    runOrdinalById.set(String(run.id), run.ordinal);
    runOrdinalByUserMessageId.set(String(run.userMessageId), run.ordinal);
  }
  let best:
    | {
        readonly message: MessageProvenanceSlice;
        readonly ts: number | null;
        readonly ordinal: number;
        readonly index: number;
      }
    | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (!predicate(message)) continue;
    const ts = timestampMs(message.createdAt);
    const ordinal =
      message.runId != null
        ? (runOrdinalById.get(String(message.runId)) ?? -1)
        : (runOrdinalByUserMessageId.get(String(message.id)) ?? -1);
    if (best === undefined) {
      best = { message, ts, ordinal, index };
      continue;
    }
    const newer =
      ts !== null && best.ts !== null && ts !== best.ts
        ? ts > best.ts
        : ordinal !== best.ordinal
          ? ordinal > best.ordinal
          : index > best.index;
    if (newer) {
      best = { message, ts, ordinal, index };
    }
  }
  return best?.message;
}

/**
 * Returns the most recent genuine person message across all conversation
 * messages, including mid-run steering messages (which share a run's `runId`
 * without replacing `run.userMessageId`).
 */
export function latestGenuinePersonMessage(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
): MessageProvenanceSlice | undefined {
  return latestMatchingMessage(runs, withLiveCardAnswerMessages(messages, turnItems), (message) =>
    isGenuinePersonMessage(message, turnItems),
  );
}

/**
 * Returns the most recent message with authority to stop or pause this thread
 * (genuine person messages, direct coordinator directives, and person messages
 * forwarded via `studio_thread_send`).
 */
export function latestStopAuthorityMessage(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): MessageProvenanceSlice | undefined {
  const initialId = initialAssignmentMessageId(runs, messages);
  return latestMatchingMessage(runs, withLiveCardAnswerMessages(messages, turnItems), (message) =>
    isStopAuthorityMessage(message, turnItems, coordinatorThreadId, initialId),
  );
}

export function orderedStopAuthorityMessages(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  extraMessages?: ReadonlyArray<MessageProvenanceSlice | undefined>,
): ReadonlyArray<MessageProvenanceSlice> {
  const runOrdinalById = new Map<string, number>();
  const runOrdinalByUserMessageId = new Map<string, number>();
  for (const run of runs) {
    runOrdinalById.set(String(run.id), run.ordinal);
    runOrdinalByUserMessageId.set(String(run.userMessageId), run.ordinal);
  }
  const initialId = initialAssignmentMessageId(runs, messages);
  const seenIds = new Set<string>();
  const candidates: Array<{
    readonly message: MessageProvenanceSlice;
    readonly ts: number | null;
    readonly ordinal: number;
    readonly index: number;
  }> = [];
  const combined: Array<MessageProvenanceSlice | undefined> = [
    ...withLiveCardAnswerMessages(messages, turnItems),
    ...(extraMessages ?? []),
  ];
  for (let index = 0; index < combined.length; index += 1) {
    const message = combined[index];
    if (message === undefined) continue;
    const id = String(message.id);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId, initialId)) continue;
    const ts = timestampMs(message.createdAt);
    const ordinal =
      message.runId != null
        ? (runOrdinalById.get(String(message.runId)) ?? -1)
        : (runOrdinalByUserMessageId.get(id) ?? -1);
    candidates.push({ message, ts, ordinal, index });
  }
  candidates.sort((left, right) => {
    if (left.ts !== null && right.ts !== null && left.ts !== right.ts) {
      return left.ts - right.ts;
    }
    if (left.ordinal !== right.ordinal) {
      return left.ordinal - right.ordinal;
    }
    return left.index - right.index;
  });
  return candidates.map((entry) => entry.message);
}

export function unfinishedWorkWakeAlreadySentForRun(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "userMessageId" | "startMessageId">>,
  completedRunId: string,
): boolean {
  const expected = unfinishedWorkMessageIdFor(completedRunId);
  return runs.some(
    (run) =>
      String(run.userMessageId) === expected || String(run.startMessageId ?? "") === expected,
  );
}

/**
 * Counts consecutive unfinished-work auto-continuations since the most recent
 * genuine person message (including mid-run steers) or direct
 * project-coordinator assignment. Inter-thread FYI messages, peer messages,
 * routines, and server recovery wakes do not reset this counter.
 */
export function unfinishedWorkContinuationsSinceLastPersonTurn(
  runs: ReadonlyArray<
    Pick<UnfinishedWorkRunSlice, "ordinal" | "userMessageId" | "startMessageId"> & {
      readonly id?: string | undefined;
    }
  >,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): number {
  const messageById = new Map<string, MessageProvenanceSlice>();
  const messagesByRunId = new Map<string, MessageProvenanceSlice[]>();
  for (const message of withLiveCardAnswerMessages(messages, turnItems)) {
    messageById.set(String(message.id), message);
    if (message.runId != null) {
      const key = String(message.runId);
      const list = messagesByRunId.get(key);
      if (list) list.push(message);
      else messagesByRunId.set(key, [message]);
    }
  }
  const ordered = runs.toSorted((left, right) => right.ordinal - left.ordinal);
  let count = 0;
  for (const run of ordered) {
    const userMessage = messageById.get(String(run.userMessageId));
    if (resetsUnfinishedWorkCap(userMessage, turnItems, coordinatorThreadId)) {
      break;
    }
    const runMessages = run.id !== undefined ? (messagesByRunId.get(String(run.id)) ?? []) : [];
    if (runMessages.some((msg) => resetsUnfinishedWorkCap(msg, turnItems, coordinatorThreadId))) {
      break;
    }
    if (
      isUnfinishedWorkContinuationMessageId(run.userMessageId) ||
      isUnfinishedWorkContinuationMessageId(run.startMessageId)
    ) {
      count += 1;
    }
  }
  return count;
}

export interface UnfinishedWorkThreadSlice {
  readonly id: string;
  readonly archivedAt: unknown;
  readonly deletedAt?: unknown;
  readonly settledAt: unknown;
  readonly settledOverride: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly purpose?: string | undefined;
  readonly routing?:
    | {
        readonly taskClass?: string | undefined;
        readonly reviewFamily?: string | undefined;
      }
    | null
    | undefined;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface UnfinishedWorkShellSlice {
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
  };
  readonly creationSource?: "web" | "mobile" | "mcp" | "provider" | "server" | undefined;
  readonly pendingRuntimeRequest: unknown | null;
  readonly hasActionableProposedPlan: boolean;
  readonly reportedBlocker?: string | null | undefined;
  readonly reportedWait?: string | null | undefined;
  readonly pendingBackgroundTasks?:
    | ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "kind">>
    | undefined;
  readonly heldQueuedCount?: number | undefined;
  readonly lastErrorClass?: string | null | undefined;
}
