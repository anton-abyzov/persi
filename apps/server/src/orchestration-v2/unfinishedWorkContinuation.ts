import {
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ThreadIncrementProgress,
} from "@specweave-studio/contracts";
import { backgroundWorkHoldsCompletion } from "@specweave-studio/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@specweave-studio/shared/orchestrationV2ThreadError";
import { reportWaitReason } from "@specweave-studio/shared/reportDocument";
import { takesRecommendedOptions } from "../provider/RuntimeInstructions.ts";
import { openDecisionOf } from "./openDecisionNote.ts";
import { questionAnswerRequestId, withLiveCardAnswerMessages } from "./questionAnswerText.ts";
import { isPersonStopRequest } from "./systemInterruptReasons.ts";
import {
  hasActiveOpenPullRequestWatch,
  incrementRemainingTasksForContinuation,
  initialAssignmentMessageId,
  isGenuinePersonMessage,
  isPersonSideQuestion,
  isReadOnlyOrReviewRequest,
  isStopAuthorityMessage,
  isUnfinishedWorkContinuationMessageId,
  isUserStopOrPauseRequest,
  latestGenuinePersonMessage,
  latestStopAuthorityMessage,
  orderedStopAuthorityMessages,
  resetsUnfinishedWorkCap,
  timestampMs,
  type ControlTurnItemSlice,
  type MessageProvenanceSlice,
  type UnfinishedWorkRunSlice,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
  unfinishedWorkCommandIdFor,
  unfinishedWorkContinuationStagnated,
  unfinishedWorkContinuationsSinceLastPersonTurn,
  unfinishedWorkMessageIdFor,
  unfinishedWorkWakeAlreadySentForRun,
  WORK_PROGRESS_TURN_ITEM_TYPES,
} from "./unfinishedWorkIncrementTasks.ts";
import {
  boundIncrementNumber,
  detectUnfinishedWorkAdmission,
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  extractExplicitLiftPublicationHoldActions,
  extractNamedIncrementNumbers,
  extractScopedTaskKeys,
  hasExplicitPrematureStop,
  hasUnclassifiedIncrementTaskIds,
  hasUnmappedNamedPartHandoff,
  hasUnnegatedStopPauseOrHoldWord,
  hasUnresolvedInitialHoldClause,
  isAdditiveTaskAssignmentText,
  isAffirmativeOrChoiceCardAnswerText,
  isBareAffirmativeGoAheadText,
  isEligibleIncrementOwnerSibling,
  isExplicitLiftPublicationHoldText,
  isExplicitResumeOrWidenText,
  isLimitedNonIncrementDirectiveText,
  isNewWorkAssignmentText,
  isOrdinaryInitialWorkBriefText,
  isPlanOrDocOnlyEditText,
  isPureAcknowledgmentText,
  isReadOnlyLimitText,
  isSideQuestionText,
  isIncrementImplementationDirectiveText,
  isInformationalNoteFollowupText,
  isSteeringFollowupText,
  isStopOrPauseText,
  messageTextNamesDifferentIncrement,
  messageTextTargetsIncrementOrTasks,
  normalizeApostrophes,
  PUBLICATION_HOLD_PATTERN,
  replyAcknowledgesStopOrPause,
  replyAsksUserOrNeedsApproval,
  replyHoldsOrDefersRemainingTask,
  replyStatesExternalWaitOrOwnership,
  REQUESTED_STOP_ACKNOWLEDGMENT,
  resolveSiblingIncrementOwnership,
  stripNonProseForAdmission,
  stripPublicationHoldClauses,
  type IncrementSiblingShellSlice,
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

export interface AuthorityTextMemo {
  readonly isStop: (text: string) => boolean;
  readonly isResume: (text: string) => boolean;
  readonly isNewWork: (text: string) => boolean;
  readonly isLimited: (text: string) => boolean;
  readonly hasUnnegatedStop: (text: string) => boolean;
  readonly assignedTasks: (text: string) => ReadonlySet<string>;
  readonly excludedTasks: (text: string) => ReadonlySet<string>;
  readonly pubHold: (text: string) => ReturnType<typeof stripPublicationHoldClauses>;
  readonly isOrdinaryInitial: (text: string) => boolean;
  readonly hasUnclassifiedTasks: (text: string) => boolean;
  readonly hasUnmappedNamedPart: (text: string) => boolean;
}

export function createAuthorityTextMemo(): AuthorityTextMemo {
  const stopCache = new Map<string, boolean>();
  const resumeCache = new Map<string, boolean>();
  const newWorkCache = new Map<string, boolean>();
  const limitedCache = new Map<string, boolean>();
  const unnegatedStopCache = new Map<string, boolean>();
  const assignedCache = new Map<string, ReadonlySet<string>>();
  const excludedCache = new Map<string, ReadonlySet<string>>();
  const pubHoldCache = new Map<string, ReturnType<typeof stripPublicationHoldClauses>>();
  const ordinaryInitialCache = new Map<string, boolean>();
  const unclassifiedCache = new Map<string, boolean>();
  const unmappedPartCache = new Map<string, boolean>();
  const memoized = <T>(cache: Map<string, T>, text: string, compute: (value: string) => T): T => {
    const hit = cache.get(text);
    if (hit !== undefined) return hit;
    const value = compute(text);
    cache.set(text, value);
    return value;
  };
  const isStop = (text: string): boolean => memoized(stopCache, text, isStopOrPauseText);
  return {
    isStop,
    isResume: (text: string): boolean =>
      memoized(resumeCache, text, (value) =>
        isStop(value) ? false : isExplicitResumeOrWidenText(value, { skipStopCheck: true }),
      ),
    isNewWork: (text: string): boolean =>
      memoized(newWorkCache, text, (value) =>
        isStop(value) ? false : isNewWorkAssignmentText(value, { skipStopCheck: true }),
      ),
    isLimited: (text: string): boolean =>
      memoized(limitedCache, text, isLimitedNonIncrementDirectiveText),
    hasUnnegatedStop: (text: string): boolean =>
      memoized(unnegatedStopCache, text, hasUnnegatedStopPauseOrHoldWord),
    assignedTasks: (text: string): ReadonlySet<string> =>
      memoized(assignedCache, text, extractAssignedIncrementTaskKeys),
    excludedTasks: (text: string): ReadonlySet<string> =>
      memoized(excludedCache, text, extractExcludedIncrementTaskKeys),
    pubHold: (text: string): ReturnType<typeof stripPublicationHoldClauses> =>
      memoized(pubHoldCache, text, stripPublicationHoldClauses),
    isOrdinaryInitial: (text: string): boolean =>
      memoized(ordinaryInitialCache, text, (value) =>
        isStop(value) ? false : isOrdinaryInitialWorkBriefText(value, { skipStopCheck: true }),
      ),
    hasUnclassifiedTasks: (text: string): boolean =>
      memoized(unclassifiedCache, text, hasUnclassifiedIncrementTaskIds),
    hasUnmappedNamedPart: (text: string): boolean =>
      memoized(unmappedPartCache, text, hasUnmappedNamedPartHandoff),
  };
}

function isExplicitResumeOrWidenDirective(
  message: MessageProvenanceSlice | undefined,
  memo?: AuthorityTextMemo,
): boolean {
  const text = message?.text ?? "";
  return memo ? memo.isResume(text) : isExplicitResumeOrWidenText(text);
}

function isNewWorkAssignmentDirective(
  message: MessageProvenanceSlice | undefined,
  memo?: AuthorityTextMemo,
): boolean {
  const text = message?.text ?? "";
  return memo ? memo.isNewWork(text) : isNewWorkAssignmentText(text);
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
  memo?: AuthorityTextMemo,
): StopLimitResolution {
  const textMemo = memo ?? createAuthorityTextMemo();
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
      return isExplicitResumeOrWidenDirective(message, textMemo) ||
        isNewWorkAssignmentDirective(message, textMemo)
        ? { ...state, incrementBlockedOnly: true }
        : state;
    }
    if (isExplicitResumeOrWidenDirective(message, textMemo)) {
      return null;
    }
    if (!isNewWorkAssignmentDirective(message, textMemo)) {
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
    if (isIncrementImplementationDirectiveText(nextText, incrementId, { skipStopCheck: true })) {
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
    const rawText = message.text ?? "";
    const text = normalizeApostrophes(rawText.trim());
    const isCardAnswer = questionAnswerRequestId(String(message.id)) !== null;
    const assignedTasks = textMemo.assignedTasks(text);
    const isDecliningCardAnswer =
      isCardAnswer && !isAffirmativeOrChoiceCardAnswerText(text) && assignedTasks.size === 0;
    // orderedMessages already contains only stop-authority messages, so check textMemo.isStop directly.
    if (textMemo.isStop(rawText) || isDecliningCardAnswer) {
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
    if (textMemo.isLimited(text)) {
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
      ((personStop !== null || otherStop !== null || (index > 0 && text.length <= 240)) &&
        textMemo.hasUnnegatedStop(text)) ||
      (index === 0 && hasUnresolvedInitialHoldClause(text))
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
    const isResume = isExplicitResumeOrWidenDirective(message, textMemo);
    const isNewWork = isNewWorkAssignmentDirective(message, textMemo);
    if (isPerson) {
      personStop = advanceStopState(personStop, message);
      otherStop = advanceStopState(otherStop, message);
    } else {
      otherStop = advanceStopState(otherStop, message);
    }
    if (
      index > 0 &&
      incrementId !== undefined &&
      isNewWork &&
      !isResume &&
      !isAdditiveTaskAssignmentText(text) &&
      !messageTargetsIncrementOrTasks(message, incrementId) &&
      !isExplicitLiftPublicationHoldText(text) &&
      !/^(?:(?:ok(?:ay)?|alright|all\s+right|sure|great|now|then|please|go\s+ahead(?:\s+and)?|just|let's|lets)[\s,!.:—–-]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:finish|complete|implement|build|deliver|ship|do|execute|carry\s+out|wrap\s+up|close|merge)\s+(?:(?:it|this|that|them)(?:\s+(?:all|up|out|now))?(?=\s*(?:$|[.,!?;—–-]|\b(?:all|up|out|now|please|pls|plz|thanks|thank\s+you|and|but|without|before|after|then|so)\b))|(?:the\s+|this\s+)?(?:film|video|app|feature|project|migration|work|everything|all)\b)/iu.test(
        text,
      )
    ) {
      const narrowedState: ActiveStopState = {
        scopedTaskKeys: new Set(),
        readOnly: false,
        incrementBlockedOnly: true,
      };
      if (isPerson) {
        personStop = personStop ?? narrowedState;
      } else {
        otherStop = otherStop ?? narrowedState;
      }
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
  memo?: AuthorityTextMemo,
): boolean {
  const textMemo = memo ?? createAuthorityTextMemo();
  const personHolds = new Set<PublicationHoldAction>();
  const otherHolds = new Set<PublicationHoldAction>();
  for (const message of orderedMessages) {
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    if (text.length === 0) continue;
    const isPerson = isGenuinePersonMessage(message, turnItems);
    const held = textMemo.pubHold(text);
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
  readonly unclassifiedTaskScope: boolean;
}

const WIDEN_ALL_TASKS_SIGNAL = /\b(?:all|everything|rest|remaining|full|whole)\b/iu;

/**
 * Resolves whether stop-authority messages narrow increment continuation to
 * specific task IDs, exclude specific tasks ("except T-03", "T-03 is mine",
 * "I will do T-02 and T-03 myself", "Please leave T-03 to me", "Skip T-03"),
 * or cover the whole increment. Exclusions and person handoffs from any later
 * authority message are applied chronologically. When a work/resume brief names
 * increment task IDs that cannot be classified, `unclassifiedTaskScope` fails
 * closed rather than widening to the whole increment.
 */
function resolveIncrementTaskScope(
  orderedMessages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  incrementId?: string | undefined,
  memo?: AuthorityTextMemo,
): IncrementTaskScope {
  const textMemo = memo ?? createAuthorityTextMemo();
  let assigned: Set<string> | null = null;
  let excluded = new Set<string>();
  let unclassifiedTaskScope = false;
  for (const message of orderedMessages) {
    const text = normalizeApostrophes(message.text?.trim() ?? "");
    if (text.length === 0) continue;
    const taskKeys = textMemo.assignedTasks(text);
    const excludedKeys = textMemo.excludedTasks(text);
    const hasUnmappedHandoff = textMemo.hasUnmappedNamedPart(text);
    const isResumeOrWiden = isExplicitResumeOrWidenDirective(message, textMemo);
    const isNewWork = isNewWorkAssignmentDirective(message, textMemo);
    if (isResumeOrWiden && taskKeys.size === 0) {
      if (
        hasUnmappedHandoff ||
        (!WIDEN_ALL_TASKS_SIGNAL.test(text) &&
          excludedKeys.size === 0 &&
          textMemo.hasUnclassifiedTasks(text))
      ) {
        unclassifiedTaskScope = true;
        continue;
      }
      assigned = null;
      unclassifiedTaskScope = false;
      if (excludedKeys.size > 0) {
        for (const key of excludedKeys) excluded.add(key);
      } else if (WIDEN_ALL_TASKS_SIGNAL.test(text)) {
        excluded.clear();
      }
      continue;
    }
    if (taskKeys.size > 0 && !isSideQuestionText(text)) {
      if (hasUnmappedHandoff) {
        unclassifiedTaskScope = true;
        continue;
      }
      unclassifiedTaskScope = false;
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
    if (
      (isNewWork || textMemo.isOrdinaryInitial(text)) &&
      taskKeys.size === 0 &&
      messageTextTargetsIncrementOrTasks(text, incrementId)
    ) {
      if (hasUnmappedHandoff || (excludedKeys.size === 0 && textMemo.hasUnclassifiedTasks(text))) {
        unclassifiedTaskScope = true;
        continue;
      }
      if (
        isNewWork &&
        isIncrementImplementationDirectiveText(text, incrementId, { skipStopCheck: true })
      ) {
        assigned = null;
        excluded = new Set(excludedKeys);
        unclassifiedTaskScope = false;
        continue;
      }
    }
    if (hasUnmappedHandoff) {
      unclassifiedTaskScope = true;
    }
    for (const key of excludedKeys) excluded.add(key);
  }
  return { assignedTaskKeys: assigned, excludedTaskKeys: excluded, unclassifiedTaskScope };
}

export function hasActiveStopOrScopeLimit(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  extraMessages?: ReadonlyArray<MessageProvenanceSlice | undefined>,
  memo?: AuthorityTextMemo,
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
    memo,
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
  memo?: AuthorityTextMemo,
): StopLimitResolution {
  if (!turnItems || turnItems.length === 0) return { blocksAll: false, blocksIncrement: false };
  const stopItems = turnItems.filter(
    (item) =>
      item.type === "run_interrupt_request" &&
      isPersonStopRequest({ cause: item.cause ?? undefined, message: item.message ?? "" }),
  );
  if (stopItems.length === 0) return { blocksAll: false, blocksIncrement: false };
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
  for (const item of stopItems) {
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
      if (
        memo
          ? memo.isStop(message.text ?? "")
          : isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId)
      ) {
        continue;
      }
      const namesDifferentIncrement = messageTextNamesDifferentIncrement(
        message.text ?? "",
        incrementId,
      );
      if (
        !namesDifferentIncrement &&
        (isExplicitResumeOrWidenDirective(message, memo) ||
          (isNewWorkAssignmentDirective(message, memo) &&
            isIncrementImplementationDirectiveText(message.text ?? "", incrementId, {
              skipStopCheck: true,
            })))
      ) {
        clearedForIncrement = true;
        clearedForNewWork = true;
        break;
      }
      if (
        isNewWorkAssignmentDirective(message, memo) ||
        (namesDifferentIncrement && isExplicitResumeOrWidenDirective(message, memo))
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
  memo?: AuthorityTextMemo,
): boolean {
  return resolvePersonStopButtonState(
    runs,
    messages,
    turnItems,
    coordinatorThreadId,
    undefined,
    memo,
  ).blocksAll;
}

export {
  hasActiveOpenPullRequestWatch,
  incrementRemainingTasksForContinuation,
  isGenuinePersonMessage,
  isPersonSideQuestion,
  isReadOnlyOrReviewRequest,
  isUnfinishedWorkContinuationMessageId,
  isUserStopOrPauseRequest,
  latestGenuinePersonMessage,
  latestStopAuthorityMessage,
  resetsUnfinishedWorkCap,
  type UnfinishedWorkRunSlice,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
  unfinishedWorkCommandIdFor,
  unfinishedWorkContinuationStagnated,
  unfinishedWorkContinuationsSinceLastPersonTurn,
  unfinishedWorkMessageIdFor,
  unfinishedWorkWakeAlreadySentForRun,
};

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
  readonly precomputedStopChecked?: boolean | undefined;
  readonly authorityMemo?: AuthorityTextMemo | undefined;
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
  const resolvedTrigger =
    input.triggerMessage ??
    input.messages?.find((msg) => String(msg.id) === String(latestExecuted.userMessageId));
  if (resolvedTrigger?.scheduledTaskId != null || resolvedTrigger?.peerMessage != null) {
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
  if (input.precomputedStopChecked !== true) {
    const authorityMemo = input.authorityMemo ?? createAuthorityTextMemo();
    if (
      hasActiveStopOrScopeLimit(
        runs,
        input.messages ?? [],
        input.turnItems,
        input.coordinatorThreadId,
        [input.triggerMessage, input.lastPersonMessage],
        authorityMemo,
      ) ||
      hasUnresolvedPersonStopButton(
        runs,
        input.messages ?? [],
        input.turnItems,
        input.coordinatorThreadId,
        authorityMemo,
      )
    ) {
      return false;
    }
  }
  return true;
}

export {
  detectUnfinishedWorkAdmission,
  isEligibleIncrementOwnerSibling,
  resolveSiblingIncrementOwnership,
  type IncrementSiblingShellSlice,
  type UnfinishedWorkAdmission,
  unfinishedWorkContinuationPrompt,
};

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
  readonly authorityMemo?: AuthorityTextMemo | undefined;
}): UnfinishedWorkContinuationDecision | null {
  const completedRun = input.runs.find((run) => run.id === input.completedRunId);
  if (completedRun === undefined) return null;
  const triggerMessage = input.messages.find(
    (message) => String(message.id) === String(completedRun.userMessageId),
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
      turnItems: input.allTurnItems,
      precomputedStopChecked: true,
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
    [triggerMessage],
  );
  const lastPersonMessage = orderedAuthority[orderedAuthority.length - 1];
  const initialAssignmentId = initialAssignmentMessageId(input.runs, input.messages);
  const authorityMemo = input.authorityMemo ?? createAuthorityTextMemo();
  const stopResolution = resolveActiveStopOrScopeLimit(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
    initialAssignmentId,
    authorityMemo,
  );
  const stopButtonResolution = resolvePersonStopButtonState(
    input.runs,
    input.messages,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
    authorityMemo,
  );
  if (stopResolution.blocksAll || stopButtonResolution.blocksAll) {
    return null;
  }
  const blocksIncrementFromPriorStop =
    stopResolution.blocksIncrement || stopButtonResolution.blocksIncrement;
  const userSetPublicationHold = resolveActivePublicationHold(
    orderedAuthority,
    input.allTurnItems,
    authorityMemo,
  );
  const hadPriorPublicationHold =
    orderedAuthority.length > 1 &&
    orderedAuthority
      .slice(0, -1)
      .some(
        (msg) =>
          authorityMemo.pubHold(normalizeApostrophes(msg.text?.trim() ?? "")).hasPublicationHold,
      );
  const { assignedTaskKeys, excludedTaskKeys, unclassifiedTaskScope } = resolveIncrementTaskScope(
    orderedAuthority,
    input.allTurnItems,
    input.coordinatorThreadId,
    input.increment?.incrementId,
    authorityMemo,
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
  const latestAuthorityNormalized = normalizeApostrophes(latestAuthorityText.trim());
  const latestIsWorkOrResumeDirective =
    isExplicitResumeOrWidenDirective(latestAuthorityMessage, authorityMemo) ||
    isNewWorkAssignmentDirective(latestAuthorityMessage, authorityMemo) ||
    latestIsBareAffirmative ||
    (!blocksIncrementFromPriorStop &&
      hadPriorPublicationHold &&
      latestAuthorityMessage !== undefined &&
      !authorityMemo.isStop(latestAuthorityText) &&
      isExplicitLiftPublicationHoldText(latestAuthorityText)) ||
    (!blocksIncrementFromPriorStop &&
      latestAuthorityMessage !== undefined &&
      !authorityMemo.isStop(latestAuthorityText) &&
      authorityMemo.assignedTasks(latestAuthorityNormalized).size > 0) ||
    continuationTriggerWithoutNewerAuthority ||
    (!blocksIncrementFromPriorStop &&
      latestAuthorityMessage !== undefined &&
      questionAnswerRequestId(String(latestAuthorityMessage.id)) !== null &&
      isAffirmativeOrChoiceCardAnswerText(latestAuthorityText));
  const latestIsSteeringFollowup =
    !blocksIncrementFromPriorStop &&
    latestAuthorityMessage !== undefined &&
    (isSteeringFollowupText(latestAuthorityText) ||
      authorityMemo.excludedTasks(latestAuthorityNormalized).size > 0 ||
      authorityMemo.assignedTasks(latestAuthorityNormalized).size > 0);
  if (
    !explicitPrematureStop &&
    !latestIsWorkOrResumeDirective &&
    replyAcknowledgesStopOrPause(cleanedReply)
  ) {
    return null;
  }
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
  const initialAssignmentHeader = /^(?:new\s+assignment|assignment|goal|objective)\s*:/im;
  const initialBriefOrdinaryWork =
    isActiveAuthorityMessage &&
    !hasLaterAuthorityFollowup &&
    !blocksIncrementFromPriorStop &&
    !readOnlyOrSideQuestion &&
    authorityMemo.isOrdinaryInitial(latestAuthorityText);
  const initialBriefAllowsAdmission = initialBriefOrdinaryWork;
  const initialBriefHasAssignmentHeader =
    initialBriefOrdinaryWork && initialAssignmentHeader.test(latestAuthorityText);
  const initialBriefTargetsBoundIncrement =
    initialBriefHasAssignmentHeader &&
    input.increment !== undefined &&
    messageTargetsIncrementOrTasks(latestAuthorityMessage, input.increment.incrementId);
  const priorAuthorityMessages = hasLaterAuthorityFollowup ? orderedAuthority.slice(0, -1) : [];
  const hasPriorPositiveWorkAuthority = priorAuthorityMessages.some(
    (msg) =>
      isExplicitResumeOrWidenDirective(msg, authorityMemo) ||
      isNewWorkAssignmentDirective(msg, authorityMemo) ||
      (authorityMemo.isOrdinaryInitial(msg.text ?? "") &&
        initialAssignmentHeader.test(msg.text ?? "")),
  );
  const hasPriorWorkAuthority =
    hasPriorPositiveWorkAuthority ||
    priorAuthorityMessages.some((msg) => authorityMemo.isOrdinaryInitial(msg.text ?? ""));
  const latestIsPureAckFollowup =
    hasPriorWorkAuthority &&
    !blocksIncrementFromPriorStop &&
    latestAuthorityMessage !== undefined &&
    isPureAcknowledgmentText(latestAuthorityText);
  const latestIsInformationalFollowup =
    hasPriorWorkAuthority &&
    !blocksIncrementFromPriorStop &&
    latestAuthorityMessage !== undefined &&
    isInformationalNoteFollowupText(latestAuthorityText, { skipStopCheck: true });
  const latestIsPassiveWorkFollowup = latestIsPureAckFollowup || latestIsInformationalFollowup;
  const latestIsPassiveIncrementFollowup =
    hasPriorPositiveWorkAuthority && latestIsPassiveWorkFollowup;
  const nonDirectiveWithoutWorkProgress =
    !completedRunHasWorkProgress &&
    !latestIsWorkOrResumeDirective &&
    !initialBriefTargetsBoundIncrement &&
    !latestIsPassiveIncrementFollowup;
  const authorityBlocksIncrement =
    isActiveAuthorityMessage &&
    !latestIsWorkOrResumeDirective &&
    !initialBriefTargetsBoundIncrement &&
    !latestIsPassiveIncrementFollowup &&
    !(hasLaterAuthorityFollowup && latestIsSteeringFollowup && completedRunHasWorkProgress);
  const activeIncrementIds = new Set<string>();
  const boundIncNum = boundIncrementNumber(input.increment?.incrementId);
  if (boundIncNum !== null && !blocksIncrementFromPriorStop) activeIncrementIds.add(boundIncNum);
  for (const num of extractNamedIncrementNumbers(latestAuthorityText)) {
    activeIncrementIds.add(num);
  }
  const initialBriefText = orderedAuthority[0]?.text ?? "";
  if (initialBriefText !== latestAuthorityText && !blocksIncrementFromPriorStop) {
    for (const num of extractNamedIncrementNumbers(initialBriefText)) {
      activeIncrementIds.add(num);
    }
  }
  const suppressStoppedIncrementAdmissions =
    blocksIncrementFromPriorStop && input.increment !== undefined;
  const admission = detectUnfinishedWorkAdmission(input.completedAssistantText, {
    requireExplicitPrematureStop: readOnlyOrSideQuestion,
    activeIncrementIds,
    suppressStoppedIncrementAdmissions,
    stoppedIncrementId: suppressStoppedIncrementAdmissions
      ? input.increment?.incrementId
      : undefined,
  });
  const skipIncrementForTurn =
    blocksIncrementFromPriorStop ||
    nonDirectiveWithoutWorkProgress ||
    authorityBlocksIncrement ||
    unclassifiedTaskScope ||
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
    if (replyHoldsOrDefersRemainingTask(cleanedReply, remainingTaskIds)) {
      return null;
    }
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
    (((!nonDirectiveWithoutWorkProgress ||
      initialBriefAllowsAdmission ||
      latestIsPassiveWorkFollowup) &&
      (!authorityBlocksIncrement || initialBriefAllowsAdmission || latestIsPassiveWorkFollowup) &&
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
