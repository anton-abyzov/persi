import * as DateTime from "effect/DateTime";
import {
  isPersonAnswer,
  type CardAnswerProvenance,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { UNFINISHED_WORK_CONTINUATION_MESSAGE_PREFIX } from "@specweave-studio/shared/projectAttention";
import { reportWaitReason } from "@specweave-studio/shared/reportDocument";
import { visibleThreadPullRequests } from "@specweave-studio/shared/threadPullRequests";

import { boardStatus } from "../project/IncrementCopies.ts";
import { takesRecommendedOptions } from "../provider/RuntimeInstructions.ts";
import { messageSentByPerson } from "./messageSenderNote.ts";
import { openDecisionOf, sentFromPersonsPhone } from "./openDecisionNote.ts";
import { questionAnswerRequestId } from "./questionAnswerText.ts";
import { isPersonStopRequest } from "./systemInterruptReasons.ts";
import {
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  extractScopedTaskKeys,
  isAdditiveTaskAssignmentText,
  isExplicitLiftPublicationHoldText,
  isExplicitResumeOrWidenText,
  isNewWorkAssignmentText,
  isPlanOrDocOnlyEditText,
  isReadOnlyLimitText,
  isReadOnlyOrReviewRequestText,
  isSideQuestionText,
  isStopOrPauseText,
  messageTextTargetsIncrementOrTasks,
  normalizeApostrophes,
  stripPublicationHoldClauses,
  taskKeyForIncrementTaskId,
} from "./unfinishedWorkStopPolicy.ts";

/**
 * Maximum automatic unfinished-work continuations allowed after a genuine
 * person turn (or direct project-coordinator assignment) before stopping to avoid loops.
 */
export const MAX_UNFINISHED_WORK_CONTINUATIONS = 2;

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const ACTIVE_SUBAGENT_STATUSES = new Set(["queued", "running", "waiting"]);
const WORK_PROGRESS_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "subagent",
  "dynamic_tool",
]);

const INCREMENT_ID_PATTERN = /^\d{4,}[a-z]?-[a-z0-9]+(?:-[a-z0-9]+)*$/iu;

const EXPLICIT_PREMATURE_STOP =
  /\b(?:stopped\s+prematurely|no\s+(?:further\s+)?permission\s+is\s+needed\s+to\s+continue|(?:i'?m|i\s+am)\s+not\s+blocked\b[^.!?\n]{0,90}\b(?:continue|continuing|editing|working|unfinished|ready|finish|remaining|stopped))\b/iu;

const EXPLICIT_UNFINISHED_DELIVERABLE =
  /(?<!\b(?:nothing|none|no\s+(?:work|tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?|edits?|changes?|revisions?))\s+)\b(?:remains?\s+(?:unfinished|incomplete)|(?:is|are)\s+(?:still\s+)?(?:unfinished|incomplete)|(?:isn't|aren't)\s+(?:yet\s+)?(?:ready|finished|done|complete)(?:\s+yet)?(?<=\byet\b|\byet\s+(?:ready|finished|done|complete))|(?:is|are)\s+not\s+(?:yet\s+(?:ready|finished|done|complete)|(?:ready|finished|done|complete)\s+yet)|(?:i|we)\s+(?:have\s+not|haven't)\s+(?:finished|completed|done)\b[^.!?\n]{0,60}(?:\byet\b|\b(?:the|this|that|these|those|all|my|our)\s+(?:work|tasks?|tests?|checks?|changes?|edits?|implementation|feature|fix|migration|refactor|video|film|chapters?|sections?|deliverables?|build|verification)\b)|(?<!\bno\s+)work\s+remains(?:\s+(?:on|for|in|to\s+be\s+done))?|still\s+(?:unfinished|incomplete))\b/iu;

const EXTERNAL_OWNERSHIP_OR_WAIT =
  /\b(?:another\s+(?:thread|worker|agent|lane|session)\s+(?:owns?|handles?|is\s+(?:handling|working\s+on|running))|owned\s+by\s+another|handled\s+by\s+another|delegated\s+to\s+another|assigned\s+to\s+another|persi\s+will\s+wake|will\s+wake\s+(?:me|this\s+thread)|waiting\s+(?:on|for)\s+(?:ci|checks?|review|merge|the\s+pr|another\s+(?:thread|worker|agent))|(?:ci|checks?|pipeline)\s+(?:is|are)\s+(?:still\s+)?(?:running|in\s+progress|pending|queued))\b/iu;

const PUBLICATION_HOLD_PATTERN =
  /\b(?:publication\s+is\s+on\s+hold|remains?\s+unpublished|hold\s+publication|do\s+not\s+publish|don't\s+publish|unpublished)\b/iu;

const FENCED_CODE_BLOCK = /```[\s\S]*?```/gu;
const BLOCKQUOTE_LINE = /^[ \t]*>.*$/gmu;
const INLINE_CODE_SPAN = /`[^`\n]+`/gu;
const QUOTED_SPAN = /"[^"\n]{1,300}"|“[^”\n]{1,300}”/gu;
const RECOMMENDED_FOLLOWUPS_SECTION = /\n\s*\*\*Recommended follow-ups:\*\*[\s\S]*$/iu;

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
  readonly startedAt?: unknown;
  readonly completedAt?: unknown;
  readonly updatedAt?: unknown;
  readonly requestId?: string | null | undefined;
  readonly cause?: string | null | undefined;
  readonly message?: string | null | undefined;
  readonly questionAnswer?:
    | {
        readonly answeredBy?: CardAnswerProvenance | undefined;
        readonly answeredByThreadId?: string | undefined;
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
      (item) => item.type === "user_input_request" && item.requestId === answerRequestId,
    );
    return (
      card?.questionAnswer !== undefined &&
      card.questionAnswer.answeredByThreadId === undefined &&
      isPersonAnswer(card.questionAnswer.answeredBy)
    );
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
 * Messages with authority to stop or pause this thread: genuine person messages,
 * direct project-coordinator directives, and person messages forwarded under
 * `createdBy: "user"` via `studio_thread_send`.
 */
function isStopAuthorityMessage(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): boolean {
  if (resetsUnfinishedWorkCap(message, turnItems, coordinatorThreadId)) return true;
  return (
    message !== undefined &&
    message.createdBy === "user" &&
    message.scheduledTaskId == null &&
    message.peerMessage == null &&
    message.senderThreadId != null
  );
}

export function isUserStopOrPauseRequest(
  message: MessageProvenanceSlice | undefined,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
): boolean {
  if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId)) return false;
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
): boolean {
  if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId)) return false;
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
  return latestMatchingMessage(runs, messages, (message) =>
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
  return latestMatchingMessage(runs, messages, (message) =>
    isStopAuthorityMessage(message, turnItems, coordinatorThreadId),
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
  const seenIds = new Set<string>();
  const candidates: Array<{
    readonly message: MessageProvenanceSlice;
    readonly ts: number | null;
    readonly ordinal: number;
    readonly index: number;
  }> = [];
  const combined: Array<MessageProvenanceSlice | undefined> = [
    ...messages,
    ...(extraMessages ?? []),
  ];
  for (let index = 0; index < combined.length; index += 1) {
    const message = combined[index];
    if (message === undefined) continue;
    const id = String(message.id);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    if (!isStopAuthorityMessage(message, turnItems, coordinatorThreadId)) continue;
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
  for (const message of orderedMessages) {
    const isPerson = isGenuinePersonMessage(message, turnItems);
    if (isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId)) {
      const text = normalizeApostrophes(message.text?.trim() ?? "");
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
    if (isPerson) {
      personStop = advanceStopState(personStop, message);
      otherStop = advanceStopState(otherStop, message);
    } else {
      otherStop = advanceStopState(otherStop, message);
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
  let personHold = false;
  let otherHold = false;
  for (const message of orderedMessages) {
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    if (text.length === 0) continue;
    const isPerson = isGenuinePersonMessage(message, turnItems);
    if (stripPublicationHoldClauses(text).hasPublicationHold) {
      if (isPerson) personHold = true;
      else otherHold = true;
      continue;
    }
    if (isExplicitLiftPublicationHoldText(text)) {
      if (isPerson) {
        personHold = false;
        otherHold = false;
      } else {
        otherHold = false;
      }
    }
  }
  return personHold || otherHold;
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
    const isStop = isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId);
    if (isResumeOrWiden && taskKeys.size === 0) {
      assigned = null;
      if (excludedKeys.size > 0) {
        for (const key of excludedKeys) excluded.add(key);
      } else if (WIDEN_ALL_TASKS_SIGNAL.test(text)) {
        excluded.clear();
      }
      continue;
    }
    if (taskKeys.size > 0 && (isNewWork || isResumeOrWiden || isStop)) {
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
  const ordered = orderedStopAuthorityMessages(
    runs,
    messages,
    turnItems,
    coordinatorThreadId,
    extraMessages,
  );
  return resolveActiveStopOrScopeLimit(ordered, turnItems, coordinatorThreadId).blocksAll;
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
  const activeResumerMessages = messages.filter((message) => {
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
  });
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
      if (
        isExplicitResumeOrWidenDirective(message) ||
        (isNewWorkAssignmentDirective(message) &&
          messageTargetsIncrementOrTasks(message, incrementId))
      ) {
        clearedForIncrement = true;
        clearedForNewWork = true;
        break;
      }
      if (isNewWorkAssignmentDirective(message)) {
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
  for (const message of messages) {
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
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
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
  const latestExecuted = runs.reduce<UnfinishedWorkRunSlice | undefined>(
    (current, candidate) =>
      candidate.status !== "queued" &&
      (current === undefined || candidate.ordinal > current.ordinal)
        ? candidate
        : current,
    undefined,
  );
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
    if ((shell.pendingBackgroundTasks?.length ?? 0) > 0) return false;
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

export interface IncrementSiblingShellSlice {
  readonly id: string;
  readonly projectId: string;
  readonly archivedAt: unknown;
  readonly deletedAt?: unknown;
  readonly settledAt: unknown;
  readonly settledOverride: string | null;
  readonly activeRunId: unknown;
  readonly reviewOf?: unknown;
  readonly routing?:
    | {
        readonly taskClass?: string | undefined;
        readonly reviewFamily?: string | undefined;
      }
    | null
    | undefined;
}

export function isEligibleIncrementOwnerSibling(
  candidate: IncrementSiblingShellSlice,
  projectId: string,
  selfThreadId: string,
): boolean {
  return (
    candidate.projectId === projectId &&
    candidate.id !== selfThreadId &&
    candidate.archivedAt === null &&
    candidate.deletedAt == null &&
    candidate.settledOverride !== "settled" &&
    (candidate.settledOverride === "active" || candidate.settledAt === null) &&
    candidate.reviewOf === undefined &&
    candidate.routing?.taskClass !== "review" &&
    candidate.routing?.reviewFamily === undefined
  );
}

/**
 * Classifies sibling ownership of an increment:
 * - Review children are ignored (filtered by `isEligibleIncrementOwnerSibling`).
 * - An active non-review sibling with `binding === "manual"` owns the increment (idle manual siblings do not deadlock each other).
 * - A `binding === "claim"` sibling with `boundTaskId == null` (e.g. a delegated
 *   helper child) only blocks while actively running (`activeSiblingIds.has`),
 *   so an idle finished child never shuts off its parent's continuation.
 * - An active `binding === "claim"` sibling with a specific `boundTaskId` only
 *   claims that task ID.
 */
export function resolveSiblingIncrementOwnership(input: {
  readonly selfThreadId: string;
  readonly incrementId: string;
  readonly activeSiblingIds: ReadonlySet<string>;
  readonly siblingEntries: ReadonlyArray<
    Pick<ThreadIncrementProgress, "threadId" | "incrementId" | "binding" | "boundTaskId">
  >;
}): {
  readonly siblingOwnsIncrement: boolean;
  readonly siblingClaimedTaskIds: ReadonlySet<string>;
} {
  let siblingOwnsIncrement = false;
  const siblingClaimedTaskIds = new Set<string>();
  for (const entry of input.siblingEntries) {
    if (entry.threadId === input.selfThreadId || entry.incrementId !== input.incrementId) {
      continue;
    }
    if (
      input.activeSiblingIds.has(entry.threadId) &&
      (entry.binding === "manual" || (entry.binding === "claim" && entry.boundTaskId == null))
    ) {
      siblingOwnsIncrement = true;
      break;
    }
    if (
      entry.binding === "claim" &&
      entry.boundTaskId != null &&
      input.activeSiblingIds.has(entry.threadId)
    ) {
      siblingClaimedTaskIds.add(entry.boundTaskId);
    }
  }
  return { siblingOwnsIncrement, siblingClaimedTaskIds };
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

export interface UnfinishedWorkAdmission {
  readonly matched: boolean;
  readonly preservesPublicationHold: boolean;
}

function stripNonProseForAdmission(text: string): string {
  return normalizeApostrophes(text)
    .replaceAll(FENCED_CODE_BLOCK, " ")
    .replace(RECOMMENDED_FOLLOWUPS_SECTION, "")
    .replaceAll(BLOCKQUOTE_LINE, " ")
    .replaceAll(INLINE_CODE_SPAN, " ")
    .replaceAll(QUOTED_SPAN, " ")
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(/\n{2,}/gu, "\n")
    .trim();
}

/**
 * High-precision detector for assistant turns that explicitly admit unblocked
 * unfinished work instead of finishing it (e.g., Video Factory runs 172 and
 * 174). Excludes finished deliverables waiting only on publication, negated
 * statements ("nothing remains unfinished", "no chapter remains unfinished"),
 * external ownership/waits, code blocks, blockquotes, and quoted excerpts.
 */
const SENTENCE_PRIOR_NEGATOR =
  /\b(?:none|nothing|neither|zero|0\s+(?:tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?)|no\s+longer|no\s+(?:remaining|open|other|more|further|pending|additional)\s*$|no\s+(?:remaining\s+|open\s+|other\s+|more\s+|further\s+|pending\s+)?(?:work|tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?|edits?|changes?|revisions?|issues?|blockers?))\b/iu;

const PAST_FIX_OR_UI_STATE_SENTENCE =
  /(?:^\s*(?:fixed|resolved|repaired|tested|added\s+(?:a\s+)?test|handles?|shows?|displays?|when\b)|\b(?:bug\s+where|issue\s+where|case\s+where|spinner|toast|banner|badge|label)\b[^.!?\n]{0,60}\b(?:when|while|if)\b)/iu;

const USER_DECISION_OR_APPROVAL_NEEDED =
  /\b(?:needs?|requires?|waiting\s+(?:on|for)|blocked\s+(?:on|by))\s+(?:your|the\s+user(?:'s)?|a\s+human|manual)\b|\b(?:awaiting|pending)\s+your\s+(?:approval|review|sign[- ]?off|confirmation|decision|input|answer|reply|go-?ahead|feedback)\b|\byou\s+(?:need|have|must|should|will\s+need|still\s+need)\s+to\b|\bplease\s+(?:add|enter|provide|approve|confirm|sign\s+in|log\s+in|unlock|supply|grant|enable|complete|finish|upload|let\s+me\s+know|tell\s+me|choose|pick|decide|advise|clarify)\b|\byour\s+(?:[a-z0-9_-]+\s+){0,3}(?:setup|billing|account|card|payment|approval|review|sign[- ]?off|login|sign[- ]?in|credentials?|key|token|device|phone|mac|permission|consent|config(?:uration)?|subscription|input|decision|answer|reply|action|confirmation)\s+(?:is|are)\s+(?:needed|required|missing|incomplete|not\s+(?:ready|complete|finished|done|set\s+up))\b/iu;

const USER_ONLY_DEPENDENCY_SENTENCE =
  /\b(?:needs?|requires?|waiting\s+(?:on|for)|blocked\s+(?:on|by))\s+(?:your|the\s+user(?:'s)?|a\s+human|manual)\b|\byou\s+(?:need|have|must|should|will\s+need|still\s+need)\s+to\b|\byour\s+(?:[a-z0-9_-]+\s+){0,3}(?:setup|billing|account|card|payment|approval|review|sign[- ]?off|login|sign[- ]?in|credentials?|key|token|device|phone|mac|permission|consent|config(?:uration)?|subscription|input|decision|answer|reply|action|confirmation)\b|\b(?:so|please)\s+(?:add|enter|provide|approve|confirm|sign\s+in|log\s+in|unlock|supply|grant|enable|complete|finish|upload)\s+(?:a|an|the|your)\b|\b(?:out\s+of\s+scope|not\s+in\s+scope|upstream|third[- ]party|external(?:ly)?|other\s+team(?:'s)?|another\s+team(?:'s)?|pre[- ]?existing|unrelated)\b/iu;

function replyAsksUserOrNeedsApproval(cleaned: string): boolean {
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  if (sentences.length === 0) return false;
  const closing = sentences.slice(-3);
  return closing.some(
    (sentence) =>
      !PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence) &&
      (sentence.endsWith("?") || USER_DECISION_OR_APPROVAL_NEEDED.test(sentence)),
  );
}

const THIRD_PARTY_POSSESSIVE_SUBJECT =
  /(?:^|[;:,]\s*|\band\s+|\bbut\s+|\bwhile\s+)(?!(?:It|That|There|Here|What|Who|Where|When|This|Let|Everything|Nothing|Something|Everyone|Anyone|Someone)'s\b)[A-Z][a-z]{1,24}'s\s+/u;

const BLOCKED_OR_EXTERNAL_FAILURE_CAUSE =
  /\b(?:credits?\s+(?:ran\s+out|exhausted|depleted)|out\s+of\s+(?:credits?|quota|tokens?)|usage\s+limit|rate\s+limit(?:ed)?|quota\s+(?:exceeded|exhausted|reached)|(?:http\s+|status\s+|returns?\s+|returned\s+|failing\s+with\s+|got\s+)?(?:401|403|404|429|500|502|503|504)\b|unauthorized|forbidden|permission\s+denied|access\s+denied|service\s+(?:outage|unavailable|down)|api\s+(?:is\s+)?(?:down|unavailable|outage|unreachable)|network\s+(?:error|outage|unreachable)|blocked\s+(?:by|on)\b)/iu;

const REQUESTED_STOP_ACKNOWLEDGMENT =
  /\b(?:stopped|paused|halted|stopping|pausing)\b[^.!?\n]{0,40}\b(?:as\s+(?:you\s+)?(?:asked|requested|instructed)|per\s+your\s+(?:request|instruction|stop)|at\s+your\s+request|upon\s+your\s+request)\b|\b(?:as\s+(?:you\s+)?(?:asked|requested|instructed)|per\s+your\s+(?:request|instruction|stop))\b[^.!?\n]{0,40}\b(?:stopped|paused|halted|stopping|pausing|left\s+(?:the\s+rest|it)|not\s+continuing)\b/iu;

const REVIEW_REPORT_CONTEXT =
  /\b(?:i\s+(?:have\s+)?reviewed\s+(?:the\s+|this\s+|your\s+)?(?:pr|pull\s+request|diff|patch|branch|changes?|code)\b|review\s+(?:summary|findings?|verdict|comments?|notes?)\b|verdict\s*:\s*(?:fix\s+first|request\s+changes|changes\s+requested|not\s+ready)\b)/iu;

function replyStatesExternalWaitOrOwnership(assistantText: string | null | undefined): boolean {
  const cleaned = stripNonProseForAdmission(assistantText ?? "");
  if (cleaned.length === 0) return false;
  if (EXPLICIT_PREMATURE_STOP.test(cleaned)) return false;
  return reportWaitReason(cleaned) !== null || EXTERNAL_OWNERSHIP_OR_WAIT.test(cleaned);
}

function hasUnnegatedUnfinishedSentence(cleaned: string): boolean {
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index]!;
    if (sentence.endsWith("?")) continue;
    if (PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence)) continue;
    if (USER_ONLY_DEPENDENCY_SENTENCE.test(sentence)) continue;
    if (THIRD_PARTY_POSSESSIVE_SUBJECT.test(sentence)) continue;
    if (BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.test(sentence)) continue;
    const prevSentence = index > 0 ? sentences[index - 1]! : "";
    const nextSentence = index + 1 < sentences.length ? sentences[index + 1]! : "";
    if (
      BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.test(prevSentence) ||
      BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.test(nextSentence)
    ) {
      continue;
    }
    const match = EXPLICIT_UNFINISHED_DELIVERABLE.exec(sentence);
    if (match === null) continue;
    const prefix = sentence.slice(0, match.index);
    if (SENTENCE_PRIOR_NEGATOR.test(prefix)) continue;
    return true;
  }
  return false;
}

export function detectUnfinishedWorkAdmission(
  assistantText: string | null | undefined,
  options?: { readonly requireExplicitPrematureStop?: boolean | undefined },
): UnfinishedWorkAdmission {
  const cleaned = stripNonProseForAdmission(assistantText ?? "");
  if (cleaned.length === 0 || cleaned.endsWith("?")) {
    return { matched: false, preservesPublicationHold: false };
  }
  const explicitPrematureStop = EXPLICIT_PREMATURE_STOP.test(cleaned);
  if (options?.requireExplicitPrematureStop === true) {
    return {
      matched: explicitPrematureStop,
      preservesPublicationHold: explicitPrematureStop && PUBLICATION_HOLD_PATTERN.test(cleaned),
    };
  }
  if (
    !explicitPrematureStop &&
    (reportWaitReason(cleaned) !== null ||
      EXTERNAL_OWNERSHIP_OR_WAIT.test(cleaned) ||
      REQUESTED_STOP_ACKNOWLEDGMENT.test(cleaned) ||
      REVIEW_REPORT_CONTEXT.test(cleaned) ||
      replyAsksUserOrNeedsApproval(cleaned))
  ) {
    return { matched: false, preservesPublicationHold: false };
  }
  const matched = explicitPrematureStop || hasUnnegatedUnfinishedSentence(cleaned);
  return {
    matched,
    preservesPublicationHold: matched && PUBLICATION_HOLD_PATTERN.test(cleaned),
  };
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

export function unfinishedWorkContinuationPrompt(input: {
  readonly kind: "increment" | "admission";
  readonly incrementId?: string | undefined;
  readonly remainingTaskIds?: ReadonlyArray<string> | undefined;
  readonly preservesPublicationHold: boolean;
}): string {
  const holdRule = input.preservesPublicationHold
    ? " Keep any user-set restriction intact (for example, keep publication and external posting on hold) while finishing all unblocked production, editing, and verification work."
    : "";
  if (input.kind === "increment" && input.incrementId !== undefined) {
    const listed = (input.remainingTaskIds ?? []).slice(0, 8).join(", ");
    const taskPart = listed.length > 0 ? ` (${listed})` : "";
    return (
      `Increment ${input.incrementId} still has unfinished tasks${taskPart} and this thread is unblocked. ` +
      `Continue executing the remaining assigned work now instead of stopping early.${holdRule} ` +
      `Stop only when the assigned work is finished and verified, or when a genuine user-only decision or blocker requires stopping (report it under **Blockers:** or ask_user).`
    );
  }
  return (
    `Your previous reply noted that assigned, unblocked work is still unfinished. ` +
    `Continue executing and completing the remaining work now instead of stopping after a partial milestone or status reply.${holdRule} ` +
    `Stop only when the deliverable is finished and verified, or when a genuine user-only decision or blocker requires stopping.`
  );
}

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
  const explicitPrematureStop = EXPLICIT_PREMATURE_STOP.test(cleanedReply);
  if (
    !explicitPrematureStop &&
    (replyAsksUserOrNeedsApproval(cleanedReply) || REQUESTED_STOP_ACKNOWLEDGMENT.test(cleanedReply))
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
  const stopResolution = resolveActiveStopOrScopeLimit(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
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
  const { assignedTaskKeys, excludedTaskKeys } = resolveIncrementTaskScope(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
  );
  const readOnlyOrSideQuestion =
    isPersonSideQuestion(triggerMessage, input.allTurnItems) ||
    isReadOnlyOrReviewRequest(triggerMessage, input.allTurnItems, input.coordinatorThreadId);
  const completedRunHasWorkProgress = input.completedRunTurnItems.some((item) =>
    WORK_PROGRESS_TURN_ITEM_TYPES.has(item.type),
  );
  const triggerIsWorkOrResumeDirective =
    isExplicitResumeOrWidenDirective(triggerMessage) ||
    isNewWorkAssignmentDirective(triggerMessage) ||
    isUnfinishedWorkContinuationMessageId(triggerMessage?.id);
  const nonDirectiveWithoutWorkProgress =
    !completedRunHasWorkProgress && !triggerIsWorkOrResumeDirective;
  const admission = detectUnfinishedWorkAdmission(input.completedAssistantText, {
    requireExplicitPrematureStop: readOnlyOrSideQuestion,
  });
  const skipIncrementForTurn =
    blocksIncrementFromPriorStop ||
    (!admission.matched && (readOnlyOrSideQuestion || nonDirectiveWithoutWorkProgress));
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

  if (admission.matched) {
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
