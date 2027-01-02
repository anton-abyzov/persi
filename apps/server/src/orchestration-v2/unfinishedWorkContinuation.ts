import * as DateTime from "effect/DateTime";
import {
  isPersonAnswer,
  type CardAnswerProvenance,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { backgroundWorkHoldsCompletion } from "@specweave-studio/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@specweave-studio/shared/orchestrationV2ThreadError";
import { UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX } from "@specweave-studio/shared/projectAttention";
import { reportWaitReason } from "@specweave-studio/shared/reportDocument";
import { visibleThreadPullRequests } from "@specweave-studio/shared/threadPullRequests";

import { boardStatus } from "../project/IncrementCopies.ts";
import { takesRecommendedOptions } from "../provider/RuntimeInstructions.ts";
import { messageSentByPerson } from "./messageSenderNote.ts";
import { openDecisionOf, sentFromPersonsPhone } from "./openDecisionNote.ts";
import { questionAnswerRequestId, withLiveCardAnswerMessages } from "./questionAnswerText.ts";
import { isPersonStopRequest } from "./systemInterruptReasons.ts";
import {
  detectUnfinishedWorkAdmission,
  hasExplicitPrematureStop,
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  extractExplicitLiftPublicationHoldActions,
  extractScopedTaskKeys,
  isAdditiveTaskAssignmentText,
  isAffirmativeOrChoiceCardAnswerText,
  isBareAffirmativeGoAheadText,
  isExplicitLiftPublicationHoldText,
  isExplicitResumeOrWidenText,
  isLimitedNonIncrementDirectiveText,
  isNewWorkAssignmentText,
  isOrdinaryInitialWorkBriefText,
  isPlanOrDocOnlyEditText,
  isReadOnlyLimitText,
  isReadOnlyOrReviewRequestText,
  isSideQuestionText,
  isSteeringFollowupText,
  isStopOrPauseText,
  isEligibleIncrementOwnerSibling,
  resolveSiblingIncrementOwnership,
  messageTextNamesDifferentIncrement,
  messageTextTargetsIncrementOrTasks,
  type IncrementSiblingShellSlice,
  normalizeApostrophes,
  PUBLICATION_HOLD_PATTERN,
  hasUnnegatedStopPauseOrHoldWord,
  replyAcknowledgesStopOrPause,
  replyAsksUserOrNeedsApproval,
  replyStatesExternalWaitOrOwnership,
  REQUESTED_STOP_ACKNOWLEDGMENT,
  stripNonProseForAdmission,
  stripPublicationHoldClauses,
  taskKeyForIncrementTaskId,
  type PublicationHoldAction,
  type UnfinishedWorkAdmission,
  unfinishedWorkContinuationPrompt,
} from "./unfinishedWorkStopPolicy.ts";

/**
 * Maximum automatic unfinished-work continuations allowed after a genuine
 * person turn (or direct project-coordinator assignment) before stopping to avoid loops.
 */
export const MAX_UNFINISHED_WORK_CONTINUATIONS = 2;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const ACTIVE_SUBAGENT_STATUSES = new Set(["pending", "running", "waiting"]);
const WORK_PROGRESS_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "subagent",
  "dynamic_tool",
]);

const INCREMENT_ID_PATTERN = /^\d{4,}[a-z]?-[a-z0-9]+(?:-[a-z0-9]+)*$/iu;

export function unfinishedWorkMessageIdFor(completedRunId: string): string {
  return `${UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX}${completedRunId}`;
}

export function unfinishedWorkCommandIdFor(threadId: string, completedRunId: string): string {
  return `server:unfinished-continue:${threadId}:${completedRunId}`;
}

export function isUnfinishedWorkContinuationMessageId(
  messageId: string | null | undefined,
): boolean {
  return (
    typeof messageId === "string" &&
    messageId.startsWith(UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX)
  );
}

function timestampMs(value: unknown): number | null {
  if (value == null) return null;
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

type MessageProvenanceSlice = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "createdBy" | "creationSource" | "scheduledTaskId" | "senderThreadId" | "peerMessage"
> & {
  readonly runId?: string | null | undefined;
  readonly createdAt?: unknown;
  readonly text?: string | undefined;
  readonly attachments?: ReadonlyArray<unknown>;
};

type ControlTurnItemSlice = Pick<OrchestrationV2TurnItem, "type"> & {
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
export function resetsUnfinishedWorkCap(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): boolean {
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
function initialAssignmentMessageId(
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
function isStopAuthorityMessage(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  initialAssignmentId?: string | undefined,
): boolean {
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

function isExplicitResumeOrWidenDirective(message: MessageProvenanceSlice | undefined): boolean {
  return isExplicitResumeOrWidenText(message?.text ?? "");
}

function isNewWorkAssignmentDirective(message: MessageProvenanceSlice | undefined): boolean {
  return isNewWorkAssignmentText(message?.text ?? "");
}

interface StopLimitResolution {
  readonly blocksAll: boolean;
  readonly blocksIncrement: boolean;
}

function messageTargetsIncrementOrTasks(
  message: MessageProvenanceSlice | undefined,
  incrementId?: string | undefined,
): boolean {
  return messageTextTargetsIncrementOrTasks(message?.text ?? "", incrementId);
}

function orderedStopAuthorityMessages(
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

/**
 * Walks stop-authority messages chronologically so an earlier Stop or scope
 * limit stays in force across clarifications or acknowledgments ("Use pnpm,
 * not yarn", "thanks") until a later stop-authority message explicitly resumes
 * or widens the work. A person's own Stop/scope limit can only be lifted by a
 * later genuine person message.
 */
function resolveActiveStopOrScopeLimit(
  orderedMessages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  incrementId?: string | undefined,
  initialAssignmentId?: string | undefined,
): StopLimitResolution {
  interface ActiveStopState {
    readonly scopedTaskKeys: ReadonlySet<string>;
    readonly readOnly: boolean;
    readonly incrementBlockedOnly: boolean;
  }
  const advanceStopState = (
    state: ActiveStopState | null,
    message: MessageProvenanceSlice,
  ): ActiveStopState | null => {
    if (state === null) return null;
    const nextText = normalizeApostrophes(message.text?.trim() ?? "");
    if (state.readOnly && isPlanOrDocOnlyEditText(nextText)) {
      return state;
    }
    if (messageTextNamesDifferentIncrement(nextText, incrementId)) {
      return isExplicitResumeOrWidenDirective(message) || isNewWorkAssignmentDirective(message)
        ? { ...state, incrementBlockedOnly: true }
        : state;
    }
    if (isExplicitResumeOrWidenDirective(message)) {
      return null;
    }
    if (!isNewWorkAssignmentDirective(message)) {
      return state;
    }
    if (state.scopedTaskKeys.size > 0 && !state.readOnly) {
      const nextTaskKeys = extractScopedTaskKeys(nextText);
      if (
        nextTaskKeys.size > 0 &&
        [...nextTaskKeys].every((key) => state.scopedTaskKeys.has(key))
      ) {
        return state;
      }
    }
    if (messageTargetsIncrementOrTasks(message, incrementId)) {
      return null;
    }
    // An unrelated new work assignment after a Stop/limit allows its own turn
    // (including admission continuations for that new work) without restarting
    // an older stopped increment.
    return { ...state, incrementBlockedOnly: true };
  };
  let personStop: ActiveStopState | null = null;
  let otherStop: ActiveStopState | null = null;
  for (let index = 0; index < orderedMessages.length; index += 1) {
    const message = orderedMessages[index]!;
    const isPerson = isGenuinePersonMessage(message, turnItems);
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    const isDecliningCardAnswer =
      questionAnswerRequestId(String(message.id)) !== null &&
      !isAffirmativeOrChoiceCardAnswerText(text) &&
      extractAssignedIncrementTaskKeys(text).size === 0;
    if (
      isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId, initialAssignmentId) ||
      isDecliningCardAnswer
    ) {
      const nextState: ActiveStopState = {
        scopedTaskKeys: extractScopedTaskKeys(text),
        readOnly: isReadOnlyLimitText(text),
        incrementBlockedOnly: false,
      };
      if (isPerson) {
        personStop = nextState;
      } else {
        otherStop = nextState;
      }
      continue;
    }
    if (isLimitedNonIncrementDirectiveText(text)) {
      const limitedState: ActiveStopState = {
        scopedTaskKeys: new Set(),
        readOnly: false,
        incrementBlockedOnly: true,
      };
      if (isPerson) {
        personStop = personStop ?? limitedState;
      } else {
        otherStop = otherStop ?? limitedState;
      }
      continue;
    }
    if (
      (personStop !== null || otherStop !== null || (index > 0 && text.length <= 240)) &&
      hasUnnegatedStopPauseOrHoldWord(text)
    ) {
      const fallbackStop: ActiveStopState = {
        scopedTaskKeys: extractScopedTaskKeys(text),
        readOnly: false,
        incrementBlockedOnly: false,
      };
      if (isPerson) {
        personStop = fallbackStop;
      } else {
        otherStop = fallbackStop;
      }
      continue;
    }
    if (isPerson) {
      personStop = advanceStopState(personStop, message);
      otherStop = advanceStopState(otherStop, message);
    } else {
      otherStop = advanceStopState(otherStop, message);
    }
    if (messageTextNamesDifferentIncrement(text, incrementId)) {
      const redirectedState: ActiveStopState = {
        scopedTaskKeys: new Set(),
        readOnly: false,
        incrementBlockedOnly: true,
      };
      if (isPerson) {
        personStop = personStop ?? redirectedState;
      } else {
        otherStop = otherStop ?? redirectedState;
      }
    }
  }
  const blocksAll =
    (personStop !== null && !personStop.incrementBlockedOnly) ||
    (otherStop !== null && !otherStop.incrementBlockedOnly);
  const blocksIncrement = personStop !== null || otherStop !== null;
  return { blocksAll, blocksIncrement };
}

/**
 * Walks stop-authority messages chronologically so a publication/merge/deploy
 * hold ("Finish the film, don't publish") stays active across later follow-ups
 * ("Use the blue logo") until a later stop-authority message explicitly lifts
 * the hold. A person's own hold can only be lifted by a later genuine person
 * message.
 */
function resolveActivePublicationHold(
  orderedMessages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
): boolean {
  const personHolds = new Set<PublicationHoldAction>();
  const otherHolds = new Set<PublicationHoldAction>();
  for (const message of orderedMessages) {
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    if (text.length === 0) continue;
    const isPerson = isGenuinePersonMessage(message, turnItems);
    const held = stripPublicationHoldClauses(text);
    if (held.hasPublicationHold) {
      const target = isPerson ? personHolds : otherHolds;
      if (held.actions.size === 0) {
        target.add("publish");
      } else {
        for (const action of held.actions) target.add(action);
      }
    }
    const lifted = extractExplicitLiftPublicationHoldActions(text);
    if (lifted.size > 0) {
      for (const action of lifted) {
        if (isPerson) {
          personHolds.delete(action);
          otherHolds.delete(action);
        } else {
          otherHolds.delete(action);
        }
      }
    }
  }
  return personHolds.size > 0 || otherHolds.size > 0;
}

interface IncrementTaskScope {
  readonly assignedTaskKeys: ReadonlySet<string> | null;
  readonly excludedTaskKeys: ReadonlySet<string>;
}

const WIDEN_ALL_TASKS_SIGNAL = /\b(?:all|everything|rest|remaining|full|whole)\b/iu;

/**
 * Resolves whether stop-authority messages narrow increment continuation to
 * specific task IDs, exclude specific tasks ("except T-03", "T-03 is mine",
 * "I will do T-02 and T-03 myself", "Please leave T-03 to me", "Skip T-03"),
 * or cover the whole increment. Exclusions and person handoffs from any later
 * authority message are applied chronologically.
 */
function resolveIncrementTaskScope(
  orderedMessages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  incrementId?: string | undefined,
): IncrementTaskScope {
  let assigned: Set<string> | null = null;
  let excluded = new Set<string>();
  for (const message of orderedMessages) {
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    if (text.length === 0) continue;
    const taskKeys = extractAssignedIncrementTaskKeys(text);
    const excludedKeys = extractExcludedIncrementTaskKeys(text);
    const isResumeOrWiden = isExplicitResumeOrWidenDirective(message);
    const isNewWork = isNewWorkAssignmentDirective(message);
    if (isResumeOrWiden && taskKeys.size === 0) {
      assigned = null;
      if (excludedKeys.size > 0) {
        for (const key of excludedKeys) excluded.add(key);
      } else if (WIDEN_ALL_TASKS_SIGNAL.test(text)) {
        excluded.clear();
      }
      continue;
    }
    if (taskKeys.size > 0 && !isSideQuestionText(text)) {
      if (isAdditiveTaskAssignmentText(text)) {
        if (assigned !== null) {
          for (const key of taskKeys) assigned.add(key);
        }
      } else {
        assigned = new Set(taskKeys);
      }
      for (const key of taskKeys) excluded.delete(key);
      for (const key of excludedKeys) excluded.add(key);
      continue;
    }
    if (isNewWork && taskKeys.size === 0 && messageTextTargetsIncrementOrTasks(text, incrementId)) {
      assigned = null;
      excluded = new Set(excludedKeys);
      continue;
    }
    for (const key of excludedKeys) excluded.add(key);
  }
  return { assignedTaskKeys: assigned, excludedTaskKeys: excluded };
}

export function hasActiveStopOrScopeLimit(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  extraMessages?: ReadonlyArray<MessageProvenanceSlice | undefined>,
): boolean {
  const initialId = initialAssignmentMessageId(runs, messages);
  const ordered = orderedStopAuthorityMessages(
    runs,
    messages,
    turnItems,
    coordinatorThreadId,
    extraMessages,
  );
  return resolveActiveStopOrScopeLimit(
    ordered,
    turnItems,
    coordinatorThreadId,
    undefined,
    initialId,
  ).blocksAll;
}

function resolvePersonStopButtonState(
  runs: ReadonlyArray<
    Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId"> & {
      readonly status?: string | undefined;
      readonly startedAt?: unknown;
    }
  >,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  incrementId?: string | undefined,
): StopLimitResolution {
  if (!turnItems || turnItems.length === 0) return { blocksAll: false, blocksIncrement: false };
  const runOrdinalById = new Map<string, number>();
  const startedRunOrdinalById = new Map<string, number>();
  const startedRunOrdinalByUserMessageId = new Map<string, number>();
  const unstartedRunIds = new Set<string>();
  const unstartedUserMessageIds = new Set<string>();
  for (const run of runs) {
    const runId = String(run.id);
    const userMessageId = String(run.userMessageId);
    runOrdinalById.set(runId, run.ordinal);
    // A queued run deleted before starting has status "cancelled" with empty startedAt.
    // A run that already started and was later cancelled by a restart/crash counts as started.
    const neverStarted =
      run.status === "queued" || (run.status === "cancelled" && run.startedAt == null);
    if (neverStarted) {
      unstartedRunIds.add(runId);
      unstartedUserMessageIds.add(userMessageId);
    } else {
      startedRunOrdinalById.set(runId, run.ordinal);
      startedRunOrdinalByUserMessageId.set(userMessageId, run.ordinal);
    }
  }
  const activeResumerMessages = withLiveCardAnswerMessages(messages, turnItems).filter(
    (message) => {
      if (message.runId != null && unstartedRunIds.has(String(message.runId))) {
        return false;
      }
      const id = String(message.id);
      if (
        message.runId == null &&
        unstartedUserMessageIds.has(id) &&
        !startedRunOrdinalByUserMessageId.has(id)
      ) {
        return false;
      }
      return true;
    },
  );
  type StopMarker = { readonly ts: number | null; readonly ordinal: number };
  const keepNewer = (current: StopMarker | undefined, candidate: StopMarker): StopMarker => {
    if (current === undefined) return candidate;
    const newer =
      candidate.ts !== null && current.ts !== null && candidate.ts !== current.ts
        ? candidate.ts > current.ts
        : candidate.ordinal > current.ordinal;
    return newer ? candidate : current;
  };
  let latestPersonStop: StopMarker | undefined;
  let latestDelegatedCancel: StopMarker | undefined;
  for (const item of turnItems) {
    if (item.type !== "run_interrupt_request") continue;
    if (!isPersonStopRequest({ cause: item.cause ?? undefined, message: item.message ?? "" }))
      continue;
    const marker: StopMarker = {
      ts: timestampMs(item.completedAt ?? item.updatedAt ?? item.startedAt),
      ordinal: item.runId != null ? (runOrdinalById.get(String(item.runId)) ?? -1) : -1,
    };
    if (item.cause === "delegated_cancel") {
      latestDelegatedCancel = keepNewer(latestDelegatedCancel, marker);
    } else {
      latestPersonStop = keepNewer(latestPersonStop, marker);
    }
  }
  const isClearedBy = (stop: StopMarker, resumer: MessageProvenanceSlice | undefined): boolean => {
    if (resumer === undefined) return false;
    const resumerOrdinal =
      resumer.runId != null
        ? (startedRunOrdinalById.get(String(resumer.runId)) ?? -1)
        : (startedRunOrdinalByUserMessageId.get(String(resumer.id)) ?? -1);
    // Releasing a held queue starts a later run after the stopped run even when
    // the queued message keeps its pre-Stop createdAt timestamp.
    if (stop.ordinal >= 0 && resumerOrdinal > stop.ordinal) {
      return true;
    }
    const resumerTs = timestampMs(resumer.createdAt);
    if (stop.ts !== null && resumerTs !== null) {
      return resumerTs > stop.ts;
    }
    return resumerOrdinal > stop.ordinal;
  };
  const resolveStopMarker = (
    stop: StopMarker | undefined,
    authorityPredicate: (message: MessageProvenanceSlice) => boolean,
  ): StopLimitResolution => {
    if (stop === undefined) return { blocksAll: false, blocksIncrement: false };
    let clearedForNewWork = false;
    let clearedForIncrement = false;
    for (const message of activeResumerMessages) {
      if (!authorityPredicate(message) || !isClearedBy(stop, message)) continue;
      if (isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId)) continue;
      const namesDifferentIncrement = messageTextNamesDifferentIncrement(
        message.text ?? "",
        incrementId,
      );
      if (
        !namesDifferentIncrement &&
        (isExplicitResumeOrWidenDirective(message) ||
          (isNewWorkAssignmentDirective(message) &&
            messageTargetsIncrementOrTasks(message, incrementId)))
      ) {
        clearedForIncrement = true;
        clearedForNewWork = true;
        break;
      }
      if (
        isNewWorkAssignmentDirective(message) ||
        (namesDifferentIncrement && isExplicitResumeOrWidenDirective(message))
      ) {
        clearedForNewWork = true;
      }
    }
    return {
      blocksAll: !clearedForNewWork,
      blocksIncrement: !clearedForIncrement,
    };
  };
  const personRes = resolveStopMarker(latestPersonStop, (message) =>
    isGenuinePersonMessage(message, turnItems),
  );
  const cancelRes = resolveStopMarker(latestDelegatedCancel, (message) =>
    resetsUnfinishedWorkCap(message, turnItems, coordinatorThreadId),
  );
  return {
    blocksAll: personRes.blocksAll || cancelRes.blocksAll,
    blocksIncrement: personRes.blocksIncrement || cancelRes.blocksIncrement,
  };
}

/**
 * True when a Stop (`run_interrupt_request` matching `isPersonStopRequest`) is
 * still unresolved for all continuations (no explicit resume or new work
 * directive has started since the Stop).
 */
export function hasUnresolvedPersonStopButton(
  runs: ReadonlyArray<
    Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId"> & {
      readonly status?: string | undefined;
      readonly startedAt?: unknown;
    }
  >,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): boolean {
  return resolvePersonStopButtonState(runs, messages, turnItems, coordinatorThreadId).blocksAll;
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

export function hasActiveOpenPullRequestWatch(
  pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined,
): boolean {
  return visibleThreadPullRequests(pullRequests ?? []).some(
    (link) => link.watch !== undefined && (link.snapshot == null || link.snapshot.state === "open"),
  );
}

export function unfinishedWorkThreadEligible(input: {
  readonly thread: UnfinishedWorkThreadSlice;
  readonly shell: UnfinishedWorkShellSlice | null;
  readonly runs: ReadonlyArray<UnfinishedWorkRunSlice>;
  readonly messages?: ReadonlyArray<MessageProvenanceSlice> | undefined;
  readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
  readonly completedRunId: string;
  readonly defersToParent: boolean;
  readonly coordinatorThreadId?: string | null | undefined;
  readonly projectPaused?: boolean | undefined;
  readonly projectArchived?: boolean | undefined;
  readonly hasHeldQueuedRuns?: boolean | undefined;
  readonly triggerMessage?: MessageProvenanceSlice | undefined;
  readonly lastPersonMessage?: MessageProvenanceSlice | undefined;
  readonly turnItems?: ReadonlyArray<ControlTurnItemSlice> | undefined;
}): boolean {
  const { thread, shell, runs, subagents, completedRunId, defersToParent } = input;
  if (defersToParent) return false;
  if (input.projectPaused || input.projectArchived || input.hasHeldQueuedRuns) return false;
  if (hasActiveOpenPullRequestWatch(thread.pullRequests)) return false;
  if (
    !takesRecommendedOptions({
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
    })
  ) {
    return false;
  }
  if (
    String(thread.id).startsWith("project-coordinator:") ||
    (input.coordinatorThreadId != null && thread.id === input.coordinatorThreadId)
  ) {
    return false;
  }
  if (thread.purpose === "advisor") return false;
  if (thread.routing?.taskClass === "review" || thread.routing?.reviewFamily !== undefined) {
    return false;
  }
  if (thread.archivedAt !== null || thread.deletedAt != null) return false;
  if (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  ) {
    return false;
  }
  if (runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status) || run.queueHeld === true)) {
    return false;
  }
  const latestExecuted = latestExecutedRun(runs as never);
  if (latestExecuted?.id !== completedRunId || latestExecuted.status !== "completed") {
    return false;
  }
  if (subagents.some((subagent) => ACTIVE_SUBAGENT_STATUSES.has(subagent.status))) {
    return false;
  }
  if (shell !== null) {
    if (shell.pendingRuntimeRequest !== null) return false;
    if (shell.hasActionableProposedPlan) return false;
    if (openDecisionOf(shell as never, input.coordinatorThreadId) !== null) return false;
    if (shell.reportedWait?.trim()) return false;
    if (shell.reportedBlocker?.trim() && reportWaitReason(shell.reportedBlocker) !== null) {
      return false;
    }
    if (backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])) return false;
    if ((shell.heldQueuedCount ?? 0) > 0) return false;
    if (shell.lastErrorClass != null) return false;
  }
  if (
    hasActiveStopOrScopeLimit(
      runs,
      input.messages ?? [],
      input.turnItems,
      input.coordinatorThreadId,
      [input.triggerMessage, input.lastPersonMessage],
    ) ||
    hasUnresolvedPersonStopButton(
      runs,
      input.messages ?? [],
      input.turnItems,
      input.coordinatorThreadId,
    )
  ) {
    return false;
  }
  return true;
}

export {
  isEligibleIncrementOwnerSibling,
  resolveSiblingIncrementOwnership,
  type IncrementSiblingShellSlice,
};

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
      if (task.status === "claimed" && task.leased === true) {
        const heldByThisThread =
          increment.boundTaskId === task.id &&
          increment.boundAt != null &&
          task.changedAt != null &&
          task.changedAt === increment.boundAt;
        if (!heldByThisThread) {
          return false;
        }
      }
      return true;
    })
    .map((task) => ({ id: task.id, title: task.title, status: task.status }));
}

export {
  detectUnfinishedWorkAdmission,
  type UnfinishedWorkAdmission,
  unfinishedWorkContinuationPrompt,
};

function normalizeForRepeatCheck(text: string | null | undefined): string {
  return (text ?? "").replaceAll(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * Stops automatic continuation immediately if the previous automatic
 * continuation made zero tool/edit/command progress or repeated the previous
 * assistant reply verbatim.
 */
export function unfinishedWorkContinuationStagnated(input: {
  readonly completedRun: Pick<UnfinishedWorkRunSlice, "userMessageId" | "startMessageId">;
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

export type UnfinishedWorkContinuationDecision =
  | {
      readonly kind: "increment";
      readonly incrementId: string;
      readonly remainingTaskIds: ReadonlyArray<string>;
      readonly preservesPublicationHold: boolean;
      readonly prompt: string;
      readonly summary: string;
    }
  | {
      readonly kind: "admission";
      readonly preservesPublicationHold: boolean;
      readonly prompt: string;
      readonly summary: string;
    };

export function decideUnfinishedWorkContinuation(input: {
  readonly thread: UnfinishedWorkThreadSlice;
  readonly shell: UnfinishedWorkShellSlice | null;
  readonly runs: ReadonlyArray<UnfinishedWorkRunSlice>;
  readonly messages: ReadonlyArray<MessageProvenanceSlice>;
  readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
  readonly completedRunId: string;
  readonly completedRunTurnItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "type">>;
  readonly allTurnItems?: ReadonlyArray<ControlTurnItemSlice> | undefined;
  readonly completedAssistantText: string | null | undefined;
  readonly previousAssistantText?: string | null | undefined;
  readonly defersToParent: boolean;
  readonly coordinatorThreadId?: string | null | undefined;
  readonly projectPaused?: boolean | undefined;
  readonly projectArchived?: boolean | undefined;
  readonly hasHeldQueuedRuns?: boolean | undefined;
  readonly increment?: ThreadIncrementProgress | undefined;
  readonly siblingOwnsIncrement?: boolean | undefined;
  readonly siblingClaimedTaskIds?: ReadonlySet<string> | undefined;
  readonly maxContinuations?: number | undefined;
}): UnfinishedWorkContinuationDecision | null {
  const completedRun = input.runs.find((run) => run.id === input.completedRunId);
  if (completedRun === undefined) return null;
  const triggerMessage = input.messages.find(
    (message) => String(message.id) === String(completedRun.userMessageId),
  );
  const lastPersonMessage = latestStopAuthorityMessage(
    input.runs,
    input.messages,
    input.allTurnItems,
    input.coordinatorThreadId,
  );
  if (
    !unfinishedWorkThreadEligible({
      thread: input.thread,
      shell: input.shell,
      runs: input.runs,
      messages: input.messages,
      subagents: input.subagents,
      completedRunId: input.completedRunId,
      defersToParent: input.defersToParent,
      coordinatorThreadId: input.coordinatorThreadId,
      projectPaused: input.projectPaused,
      projectArchived: input.projectArchived,
      hasHeldQueuedRuns: input.hasHeldQueuedRuns,
      triggerMessage,
      lastPersonMessage,
      turnItems: input.allTurnItems,
    })
  ) {
    return null;
  }
  if (unfinishedWorkWakeAlreadySentForRun(input.runs, input.completedRunId)) {
    return null;
  }
  const cap = input.maxContinuations ?? MAX_UNFINISHED_WORK_CONTINUATIONS;
  if (
    unfinishedWorkContinuationsSinceLastPersonTurn(
      input.runs,
      input.messages,
      input.allTurnItems,
      input.coordinatorThreadId,
    ) >= cap
  ) {
    return null;
  }
  if (
    unfinishedWorkContinuationStagnated({
      completedRun,
      completedRunTurnItems: input.completedRunTurnItems,
      completedAssistantText: input.completedAssistantText,
      previousAssistantText: input.previousAssistantText,
    })
  ) {
    return null;
  }

  if (replyStatesExternalWaitOrOwnership(input.completedAssistantText)) {
    return null;
  }
  const cleanedReply = stripNonProseForAdmission(input.completedAssistantText ?? "");
  const explicitPrematureStop = hasExplicitPrematureStop(cleanedReply);
  if (
    replyAsksUserOrNeedsApproval(cleanedReply) ||
    REQUESTED_STOP_ACKNOWLEDGMENT.test(cleanedReply)
  ) {
    return null;
  }
  const orderedAuthority = orderedStopAuthorityMessages(
    input.runs,
    input.messages,
    input.allTurnItems,
    input.coordinatorThreadId,
    [triggerMessage, lastPersonMessage],
  );
  const initialAssignmentId = initialAssignmentMessageId(input.runs, input.messages);
  const stopResolution = resolveActiveStopOrScopeLimit(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
    initialAssignmentId,
  );
  const stopButtonResolution = resolvePersonStopButtonState(
    input.runs,
    input.messages,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
  );
  const blocksIncrementFromPriorStop =
    stopResolution.blocksIncrement || stopButtonResolution.blocksIncrement;
  const userSetPublicationHold = resolveActivePublicationHold(orderedAuthority, input.allTurnItems);
  const hadPriorPublicationHold =
    orderedAuthority.length > 1 &&
    orderedAuthority
      .slice(0, -1)
      .some(
        (msg) =>
          stripPublicationHoldClauses(normalizeApostrophes(msg.text ?? "")).hasPublicationHold,
      );
  const { assignedTaskKeys, excludedTaskKeys } = resolveIncrementTaskScope(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
  );
  const readOnlyOrSideQuestion =
    isPersonSideQuestion(triggerMessage, input.allTurnItems) ||
    isReadOnlyOrReviewRequest(
      triggerMessage,
      input.allTurnItems,
      input.coordinatorThreadId,
      initialAssignmentId,
    );
  const completedRunHasWorkProgress = input.completedRunTurnItems.some((item) =>
    WORK_PROGRESS_TURN_ITEM_TYPES.has(item.type),
  );
  const latestAuthorityMessage = lastPersonMessage ?? triggerMessage;
  const latestAuthorityText = latestAuthorityMessage?.text ?? "";
  const triggerIsUnfinishedContinuation = isUnfinishedWorkContinuationMessageId(triggerMessage?.id);
  const hasAuthorityMessageNewerThanTrigger = (() => {
    if (!triggerIsUnfinishedContinuation || latestAuthorityMessage === undefined) return false;
    if (
      latestAuthorityMessage.runId != null &&
      String(latestAuthorityMessage.runId) === completedRun.id
    ) {
      return true;
    }
    const latestTs = timestampMs(latestAuthorityMessage.createdAt);
    const triggerTs = timestampMs(triggerMessage?.createdAt ?? completedRun.startedAt);
    if (latestTs !== null && triggerTs !== null && latestTs !== triggerTs) {
      return latestTs > triggerTs;
    }
    const latestRunOrdinal =
      latestAuthorityMessage.runId != null
        ? (input.runs.find((r) => r.id === String(latestAuthorityMessage.runId))?.ordinal ?? -1)
        : (input.runs.find((r) => String(r.userMessageId) === String(latestAuthorityMessage.id))
            ?.ordinal ?? -1);
    if (latestRunOrdinal !== -1 && latestRunOrdinal !== completedRun.ordinal) {
      return latestRunOrdinal > completedRun.ordinal;
    }
    const allMessages = withLiveCardAnswerMessages(input.messages, input.allTurnItems);
    const triggerIdx = triggerMessage ? allMessages.indexOf(triggerMessage) : -1;
    const latestIdx = allMessages.findIndex(
      (msg) => String(msg.id) === String(latestAuthorityMessage.id),
    );
    return triggerIdx !== -1 && latestIdx > triggerIdx;
  })();
  const continuationTriggerWithoutNewerAuthority =
    triggerIsUnfinishedContinuation && !hasAuthorityMessageNewerThanTrigger;
  const latestIsBareAffirmative =
    !blocksIncrementFromPriorStop &&
    latestAuthorityMessage !== undefined &&
    isBareAffirmativeGoAheadText(latestAuthorityText);
  const latestIsWorkOrResumeDirective =
    isExplicitResumeOrWidenDirective(latestAuthorityMessage) ||
    isNewWorkAssignmentDirective(latestAuthorityMessage) ||
    latestIsBareAffirmative ||
    (!blocksIncrementFromPriorStop &&
      hadPriorPublicationHold &&
      latestAuthorityMessage !== undefined &&
      !isStopOrPauseText(latestAuthorityText) &&
      isExplicitLiftPublicationHoldText(latestAuthorityText)) ||
    (!blocksIncrementFromPriorStop &&
      latestAuthorityMessage !== undefined &&
      !isStopOrPauseText(latestAuthorityText) &&
      extractAssignedIncrementTaskKeys(latestAuthorityText).size > 0) ||
    continuationTriggerWithoutNewerAuthority ||
    (!blocksIncrementFromPriorStop &&
      latestAuthorityMessage !== undefined &&
      questionAnswerRequestId(String(latestAuthorityMessage.id)) !== null &&
      isAffirmativeOrChoiceCardAnswerText(latestAuthorityText));
  const latestIsSteeringFollowup =
    !blocksIncrementFromPriorStop &&
    latestAuthorityMessage !== undefined &&
    (isSteeringFollowupText(latestAuthorityText) ||
      extractExcludedIncrementTaskKeys(latestAuthorityText).size > 0 ||
      extractAssignedIncrementTaskKeys(latestAuthorityText).size > 0);
  if (
    !explicitPrematureStop &&
    !latestIsWorkOrResumeDirective &&
    replyAcknowledgesStopOrPause(cleanedReply)
  ) {
    return null;
  }
  const nonDirectiveWithoutWorkProgress =
    !completedRunHasWorkProgress && !latestIsWorkOrResumeDirective;
  // Fail closed when the latest stop-authority message (initial or follow-up)
  // is not a recognized work/resume directive (or a steering follow-up with progress).
  const isActiveAuthorityMessage =
    latestAuthorityMessage !== undefined &&
    isStopAuthorityMessage(
      latestAuthorityMessage,
      input.allTurnItems,
      input.coordinatorThreadId,
      initialAssignmentId,
    ) &&
    !continuationTriggerWithoutNewerAuthority;
  const hasLaterAuthorityFollowup =
    isActiveAuthorityMessage && String(latestAuthorityMessage.id) !== initialAssignmentId;
  const initialBriefAllowsAdmission =
    isActiveAuthorityMessage &&
    !hasLaterAuthorityFollowup &&
    !blocksIncrementFromPriorStop &&
    !readOnlyOrSideQuestion &&
    isOrdinaryInitialWorkBriefText(latestAuthorityText);
  const authorityBlocksIncrement =
    isActiveAuthorityMessage &&
    !latestIsWorkOrResumeDirective &&
    !(hasLaterAuthorityFollowup && latestIsSteeringFollowup && completedRunHasWorkProgress);
  const admission = detectUnfinishedWorkAdmission(input.completedAssistantText, {
    requireExplicitPrematureStop: readOnlyOrSideQuestion,
  });
  const skipIncrementForTurn =
    blocksIncrementFromPriorStop ||
    nonDirectiveWithoutWorkProgress ||
    authorityBlocksIncrement ||
    (!admission.matched && readOnlyOrSideQuestion);
  const remainingTasks = skipIncrementForTurn
    ? []
    : incrementRemainingTasksForContinuation({
        increment: input.increment,
        pullRequests: input.thread.pullRequests,
        siblingOwnsIncrement: input.siblingOwnsIncrement,
        siblingClaimedTaskIds: input.siblingClaimedTaskIds,
        assignedTaskKeys,
        excludedTaskKeys,
      });
  if (remainingTasks.length > 0 && input.increment !== undefined) {
    const remainingTaskIds = remainingTasks.map((task) => task.id);
    const preservesPublicationHold =
      userSetPublicationHold ||
      admission.preservesPublicationHold ||
      PUBLICATION_HOLD_PATTERN.test(cleanedReply);
    return {
      kind: "increment",
      incrementId: input.increment.incrementId,
      remainingTaskIds,
      preservesPublicationHold,
      prompt: unfinishedWorkContinuationPrompt({
        kind: "increment",
        incrementId: input.increment.incrementId,
        remainingTaskIds,
        preservesPublicationHold,
      }),
      summary: `${input.increment.incrementId}: ${remainingTaskIds.length} unfinished task${remainingTaskIds.length === 1 ? "" : "s"} — continuing`,
    };
  }

  const scopedIncrementSatisfied =
    input.increment !== undefined &&
    (assignedTaskKeys !== null || excludedTaskKeys.size > 0) &&
    remainingTasks.length === 0;
  const sideQuestionAllowsExplicitStop =
    explicitPrematureStop &&
    !blocksIncrementFromPriorStop &&
    isPersonSideQuestion(triggerMessage, input.allTurnItems);
  if (
    admission.matched &&
    (((!nonDirectiveWithoutWorkProgress || initialBriefAllowsAdmission) &&
      (!authorityBlocksIncrement || initialBriefAllowsAdmission) &&
      !scopedIncrementSatisfied) ||
      sideQuestionAllowsExplicitStop)
  ) {
    const preservesPublicationHold =
      userSetPublicationHold ||
      admission.preservesPublicationHold ||
      PUBLICATION_HOLD_PATTERN.test(cleanedReply);
    return {
      kind: "admission",
      preservesPublicationHold,
      prompt: unfinishedWorkContinuationPrompt({
        kind: "admission",
        preservesPublicationHold,
      }),
      summary: "Unfinished unblocked work reported — continuing",
    };
  }

  return null;
}
