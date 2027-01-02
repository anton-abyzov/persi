/**
 * The Ask Persi turn loop. No Electron, no files and no timers of its own: the helper, the
 * server, the grant, the clocks and the timer are handed in, so every rule here runs in a plain
 * test.
 *
 * - One generation counter. Stop, takeover, a new request, a final that differs from the planned
 *   words, a broken stream and a disconnect each raise it, and every callback of an older
 *   generation does nothing.
 * - A final or typed request first tries the instant grammar: no model and no network. In Guide
 *   an instant command posts nothing.
 * - A stable partial starts a speculative turn. Until the final arrives only ink may run; every
 *   other line waits at the head of the queue, and a final with other words drops it.
 * - Each turn: grant check, observe, stream the planner's lines, parse each newline-complete
 *   line, check the mode, assess it and start its risk score when it is parsed, then run the
 *   lines strictly in order. A hold or a confirmation at the head blocks everything behind it.
 * - Effects carry the observation id they were planned on, pointer actions fly first, no posted
 *   step is ever retried, and a stale target is observed again and reported to the next turn as
 *   feedback. After an uncertain effect no more input runs for the request. The one exception is a
 *   step the fixed rules call harmless, that nobody had to approve and whose keys and buttons are
 *   proven released: once per request the next turn looks again and goes on (`#recover`). The Mac
 *   helper decides that itself and says so (capability `resumeInput`).
 * - Before every input, a frame older than `RECHECK_AFTER_MS` is read again: a changed app,
 *   window or focus, or (before the turn's first input) a pointer the person moved, stops the turn.
 *   After an approval pill the app, window and focus are always read again, whatever the age.
 * - `done` is said only once the result showed on screen; a rejected line gets a correction turn.
 *   Every step result goes into the request's ledger, and `#verdict` alone decides from it what
 *   may be said: after a refused, failed or uncertain step no success is spoken (H10).
 * - Guide moves past a shown step only on evidence at that step's target (M2).
 * - A task ends as done, simulated, asked, stopped, failed, unverified, budget or refused, within
 *   `LIVE_AGENT_HARD_TURNS` turns and 15 minutes, 120 s after its last progress, and sooner when two
 *   turns in a row add nothing new (`TurnProgress`); a replacement counts toward the turns and the time.
 * - A plain open ("open VS Code", "open the billing project in Cursor") is found by name in the
 *   helper's app index, Persi's projects and the helper's folders, with no model, and runs
 *   through the same gate; a tie is asked once and the next request may answer it.
 * - A pause may join a sentence, while the request has started no step: speech that carries on
 *   ("and show ...") finishes it, and so does any speech that starts within `VOICE_CONTINUE_MS`
 *   of the final of a request that stopped mid-phrase ("what is"). Until that speech settles,
 *   for at most `SPEECH_HOLD_MS`, the request runs no step and says nothing. A complete request,
 *   a correction, a refusal, a stop word or a request that already started a step is never
 *   joined, so no step runs twice. Once a step ran, the next utterance is a request of its own.
 * - Partial speech that takes a step back ("don't press that", "leave that alone") ends a running
 *   request at once, like a stop word. Any other speech of three or more words holds every new
 *   effect until it ends, at most `SPEECH_OPEN_MS`, up to the moment the step would post; then its
 *   final decides. Filler ("okay") and a repeat before any step leave the request running. A repeat
 *   after a step ("next slide" again) runs once the request ends, or replaces it before its next
 *   step. Any other request replaces it.
 * - Each turn carries the last `LIVE_AGENT_MAX_RECENT` requests of this session, in memory only.
 *   A request whose screen was withheld, and one handled on this Mac with no model, never goes
 *   into it: its words were never meant to reach the provider.
 * - "Open Chapter 3" names no app: it continues in the window the person has in front, else in
 *   the one a recent request opened (`liveAgentFollowUp.ts`). Two that differ get one question,
 *   and only the window picked is acted in. The record belongs to the session, in memory only.
 * - A plan that said and did nothing for a request to act gets one corrective turn; such a
 *   request never ends as done. A request that takes something back ("quit, no, don't") gets
 *   none, and neither it nor a corrective turn waives a close, quit or sign-in pill.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Act ids only need to differ between loops on one helper.
import * as NodeCrypto from "node:crypto";

import {
  compactName,
  genericKind,
  spokenName,
  type AppEntry,
  type FolderEntry,
} from "@specweave-studio/shared/liveAgent/appNames";
import {
  ActionClocks,
  type ActionKind,
  type ActionOutcome,
  type ClockRow,
} from "@specweave-studio/shared/liveAgent/clocks";
import {
  LineParser,
  allowedInMode,
  historyLine,
  formatCommand,
  formatPlace,
  parseCommandLine,
  quoteText,
  type LineResult,
  type ParsedLine,
  type PlaceAsk,
} from "@specweave-studio/shared/liveAgent/commandLines";
import {
  isSpeedCue,
  speedInstruction,
  launchTarget,
  matchInstant,
  matchNamedControl,
  matchSite,
  namesAppIn,
  windowRequest,
  onlyLaunches,
  scrollRepeat,
  type InstantMatch,
} from "@specweave-studio/shared/liveAgent/instantCommands";
import { parseFileRequest } from "@specweave-studio/shared/liveAgent/openFiles";
import {
  parseOpenRequest,
  type OpenRequest,
} from "@specweave-studio/shared/liveAgent/openRequests";
import {
  answerRunTests,
  isTestHost,
  parseRunTests,
  type RunTestsScope,
} from "@specweave-studio/shared/liveAgent/runTests";
import {
  TEST_LABEL_FLAGS,
  TEST_LABEL_MARKS,
  TEST_LABEL_SKIPS,
  TEST_TEXT,
  countsText,
  inWorkspace,
  notFoundText,
  preflight,
  readTestLabels,
  resultText,
  runProgress,
  type RunProgress,
  type TestSnapshot,
} from "@specweave-studio/shared/liveAgent/testRuns";
import {
  LIVE_AGENT_HARD_TURNS,
  LIVE_AGENT_LONGEST_TASK_MS,
  TurnProgress,
  outcomeKey,
  refusalCode,
  refusalDetail,
  stopText,
  notDoneText,
  aloneText,
  alonePairText,
  plainOpenText,
  EARLIER_UNSURE_TEXT,
  deniedText,
  partialText,
  type EndReason,
  type RefusalCode,
  type RefusalDetail,
} from "@specweave-studio/shared/liveAgent/progress";
import {
  type ScrollWindow,
  contentScrolled,
  sameScrollWindow,
  scrollDirection,
  scrollGoal,
} from "./scrollRecovery.ts";
import { projectRequest } from "@specweave-studio/shared/liveAgent/jarvisProject";
import {
  APPEARANCE_SETTINGS_PATH,
  JARVIS_SETTINGS_PATH,
  parseJarvisAssistantIntent,
  type JarvisAssistantIntent,
} from "@specweave-studio/shared/liveAgent/jarvisAssistant";
import {
  answerJarvis,
  answerJarvisAssistant,
  jarvisIntent,
  type PersiAppControl,
  type PreferenceAccess,
} from "./jarvisPreferences.ts";
import type {
  LiveAgentPlanChoice,
  LiveAgentPlanTier,
} from "@specweave-studio/shared/liveAgent/planStatus";
import type { LiveAgentPlatform } from "@specweave-studio/shared/liveAgent/platform";
import {
  LIVE_AGENT_MAX_PLACE,
  LIVE_AGENT_MAX_SCROLL_PX,
  typingBudgetMs,
} from "@specweave-studio/shared/liveAgent/limits";
import {
  LIVE_AGENT_LIVE_VOICE_BACKEND,
  LIVE_AGENT_MAX_HANDOFF_TEXT,
  LIVE_AGENT_MAX_HISTORY,
  LIVE_AGENT_MAX_RECENT,
  LIVE_AGENT_MAX_RECENT_TEXT,
  LIVE_AGENT_MAX_TASK_MS,
  LIVE_AGENT_MAX_TRANSCRIPTS,
  LIVE_AGENT_CONFIRM_TEXT_MAX,
  decisionScore,
  isDecideCommandLine,
  riskConfirmFor,
  inkToWire,
  toSayText,
  type AgentCommand,
  type HelperEvent,
  type HistoryOutcome,
  type LiveAgentCapability,
  type LiveAgentFolderEntry,
  type LiveAgentProject,
  type InkCommand,
  type LiveAgentDecideRequest,
  type LiveAgentGrant,
  type LiveAgentShare,
  sameLiveAgentShare,
  chordLeavesSharedApp,
  sharedAppLabel,
  type LiveAgentHandoffQuery,
  type LiveAgentConsultRequest,
  type LiveAgentHandoffRequest,
  type LiveAgentHandoffStatus,
  type LiveAgentHistoryLine,
  type LiveAgentMode,
  type LiveAgentObserveYield,
  type LiveAgentRecentRequest,
  type LiveAgentSpeechFallbackReason,
  type LiveAgentState,
  type LiveAgentStreamChunk,
  type LiveAgentTurnRequest,
  isLaunchBundle,
  type ObserveFacts,
  type ObserveFrame,
  type ActOutcome,
  type DropExpect,
  type HelperError,
  type LabelsReply,
  type ScreenElement,
  type WindowAction,
  type WindowTarget,
  type WithheldReason,
  SECURE_INPUT_HELD_REASON,
} from "@specweave-studio/shared/liveAgent/protocol";
import {
  actionPrompt,
  describeAction,
  admitsSpeculative,
  asksToCommit,
  asksToHear,
  onlyLooksUp,
  tripOrder,
  assessCommand,
  CONFIRM_NOTE_AGAIN,
  CONFIRM_NOTE_UNCHECKED,
  keyFlow,
  NOT_A_FIELD,
  onSheet,
  mergeRisk,
  scoreCounts,
  stepClass,
  needsRiskScore,
  opensAlone,
  typedAfterPress,
  reachableElements,
  WINDOWS_CONFIRM_KIND_IDS,
  type Assessment,
  type KeyFlow,
  type SafetyContext,
  type SafetyDrop,
  type SafetyFocus,
  type SafetyTarget,
} from "@specweave-studio/shared/liveAgent/safetyRules";
import {
  asksAboutMic,
  couldBeMicCheck,
  frontAppAnswer,
  HEARING_TYPED_TEXT,
  quickAnswer,
} from "@specweave-studio/shared/liveAgent/quickAnswers";
import {
  correctionAfterStop,
  declines,
  echoesReply,
  endsOpen,
  finishesSentence,
  lessonCommand,
  opensWithNo,
  relatesTo,
  requestAfterStop,
  stopPhrase,
  takesBack,
  VOICE_CONTINUE_MS,
  VOICE_MIN_WORDS,
  VOICE_STABLE_MS,
  VoiceIntent,
  wantsAction,
  doneOnScreen,
  type VoiceAction,
} from "@specweave-studio/shared/liveAgent/voiceIntent";

import {
  FILE_MANAGERS,
  dragPoints,
  drawingApps,
  elementsAlong,
  elementsMeeting,
  gestureBox,
  isDrawingRequest,
  resolvePlace,
  turnGestures,
  within,
} from "./liveAgentGestures.ts";
import {
  namesEditor,
  resolveFileAnswer,
  resolveFileOpen,
  type FileLookup,
  type FilePlan,
  type FileReader,
} from "./liveAgentFiles.ts";
import type { HelperRequestBody, ReplyFor } from "./LiveAgentPipe.ts";
import { matchAppOn, onThisMachine } from "./liveAgentApps.ts";
import {
  answerWindow,
  askWindow,
  NO_WINDOW,
  proposeWindow,
  replyResize,
  sameTarget,
  showBar,
  WINDOW_CHANGED,
  type WindowQuestion,
} from "./liveAgentWindows.ts";
import { parallelRequest, pendingWatch, watchPhotoBooth } from "./liveRequests.ts";
import {
  FORGET_WORDS,
  answerTarget,
  followUpFact,
  followUpOpen,
  offLimits,
  sameWindow,
  targetOf as followUpTarget,
  windowText,
  type FollowUpTarget,
  type RecentTargets,
} from "./liveAgentFollowUp.ts";
import type { TurnResult } from "./LiveAgentServer.ts";
import { voiceFallbackText } from "./liveAgentVoice.ts";
import {
  CHOICE_TTL_MS,
  FOLDER_LOOKUP_LIMIT,
  PROJECTS_TTL_MS,
  answerChoice,
  answersTiePlainly,
  namesPageOnly,
  asksForGuarded,
  asksForGuardedApp,
  resolveOpen,
  withAnswer,
  type OpenLookup,
  type OpenPlan,
  type OpenResolved,
  type OpenStepPlan,
  type PendingChoice,
  type PlaceChoice,
} from "./liveAgentOpen.ts";
import {
  TEST_ACTIVITY,
  TEST_FIRST_READS,
  TEST_IDLE_READS,
  TEST_NOTICE_MS,
  TEST_NOT_RUN_TEXT,
  TEST_POLL_MS,
  TEST_READ_MISSES,
  TEST_STEADY_MS,
  TEST_WINDOW_CHANGED_TEXT,
  TEST_WINDOW_CHANGED_WHILE_TEXT,
  TESTING_SHOW_MS,
  chordLine,
  cutText,
  editorTab,
  sameTestAnswer,
  sameTestWindow,
  testDeadline,
  testingTab,
  type TestAnswer,
} from "./liveAgentTests.ts";
import {
  PLAN_CHECKED_CODES,
  PLAN_STATUS_WAIT_MS,
  planFailureText,
  planStatusOf,
  turnFailureText,
} from "./turnFailureText.ts";

/** Where a hand-off goes; the panel names it next to the editable message. */
export const HANDOFF_DESTINATION = "Persi assistant";
/** How long a Guide step waits for the person to do what it showed. */
export const GUIDE_WAIT_MS = 10_000;
/** How long after an action the loop waits for the screen to change. */
export const CHANGE_WAIT_MS = 1_500;
/** The same after a step the person approved: it often saves or sends, and no other look follows. */
export const APPROVED_WAIT_MS = 4_500;
/**
 * Risk checks of one session that may run side by side on the ChatGPT plan. Every other check is
 * paid for in one lane, where the service refuses a second call while the first runs.
 */
export const DECIDE_LANES = 3;
/** Turns of one request the person's own mouse or keys may stop without counting as idle. */
const MAX_PERSON_TURNS = 3;
/** Turns of one request that a page still loading may stop without counting as idle. */
const MAX_MOVED_TURNS = 3;
/** Whether one of these is all that kept a turn from acting; what it said does not count. */
const onlyStoppedBy = (outcomes: readonly string[], codes: readonly string[]) => {
  const steps = outcomes.filter((key) => key !== outcomeKey("line", "ok"));
  return steps.length > 0 && steps.every((key) => codes.includes(key.split(":")[2] ?? ""));
};
/** The waits of a request that may end early, the shortest wait, and the pause after a change. */
const EARLY_WAITS = 3;
const WAIT_FLOOR_MS = 300;
const WAIT_SETTLE_MS = 200;
/** Turns of one request that may do nothing but wait: a render or a download takes several looks. */
export const MAX_WAIT_TURNS = 20;
/** Questions one request may ask a stronger model. */
export const MAX_CONSULTS = 2;
export const HANDOFF_ASKS_TEXT = "The Persi assistant has a question for you in its chat.";
/** After the person cancelled sending their words as the answer to the assistant's question. */
export const ANSWER_KEPT_TEXT =
  "Not sent. The question is still in the chat. Say your request again to do it here.";
export const ANSWER_LONG_TEXT = "That answer is too long for the bar. Write it in the chat.";
export const ANSWER_LATE_TEXT = "That question is no longer open.";
export const HANDOFF_LATE_TEXT =
  "The Persi assistant is still working. The answer will be in its chat.";
export const CONSULTING_TEXT = "Asking a stronger model.";
/** How long after an open its app may take to come to the front, and the time between looks. */
export const OPEN_PROOF_MS = 15_000;
export const OPEN_PEEK_MS = 300;
/** How long a visited page may take to show before the next plan, and how long it must rest. */
export const PAGE_SHOWN_MS = 4_000;
const PAGE_REST_MS = 400;
const PAGE_LOOKS = 24;
/** Looks for a window that is still coming, after a step that ended the comparison. */
const WINDOW_PEEKS = 4;
/** A browser window before its page has a name. */
const BLANK_PAGE = /^(?:$|new tab|untitled|about:blank|https?:\/\/|www\.)/i;
const titleOf = (look: Pick<ObserveFrame, "window">) => look.window?.title.trim() ?? "";
const FAST_OPEN_PEEK_MS = 100;
/** How long an app that is in front after an open may still need to show its window. */
export const OPEN_WINDOW_MS = 10_000;
export const NO_WINDOW_YET_TEXT =
  "The app is in front, but it shows no window yet, so this picture may show another app behind it. If it is still starting, wait. If it is ready, open a window from its menu.";
/** How long an app that got a page, a folder or a file may still need before the next look. */
const STILL_OPENING_MS = 5_000;
export const HANDOFF_POLL_MS = 2_000;
/** How long after a question from the assistant the next words are taken as its answer. */
export const ASSISTANT_ASK_TTL_MS = 2 * 60_000;
export const HANDOFF_MAX_MS = 10 * 60_000;
/**
 * A frame older than this is read again before the turn's first input and before a key or text
 * goes in: the person may have clicked, typed or switched windows while the model was planning or
 * the pill was up, when the helper's takeover watch is off.
 */
export const RECHECK_AFTER_MS = 300;
/** A permission check that took longer leaves the last look too old to act on. */
const SLOW_CHECK_MS = 1_000;
/** An approval that arrives later than the pill's countdown plus this is treated as expired. */
export const CONFIRM_SLACK_MS = 500;
/** A window of macOS itself lies over the app: an alert or a permission question. */
export const SYSTEM_MESSAGE_TEXT =
  "A macOS message is in the way. Close it or answer it, then ask me again.";
const LAST_READ_FEEDBACK =
  "The last steps added nothing new. Read this screenshot. If the answer is there, give it now with say, then done. If not, say in one line what is missing. Take no other step.";
const ONE_CLICK_FEEDBACK =
  "Only the first click went in: what is under the pointer changed after it. This screenshot shows the result. Go on from there.";
const SYSTEM_MESSAGE_FEEDBACK =
  "A macOS message covers that spot. It is the person's to answer: never click on it. Go on with keys or another spot if that works. If not, tell the person in one say line to close it.";
/** The service gave no answer about the permission: only this request ends. */
export const PERMISSION_LATE_TEXT =
  "Persi didn't answer the permission check in time, so I stopped. Ask me again.";
/** The same after a step whose effect nobody saw yet. */
export const PERMISSION_LATE_UNSURE_TEXT =
  "Persi didn't answer the permission check in time, so I stopped. I'm not sure the last step happened, so check the screen first.";
/** The helper takes no more input after an uncertain step, until the person asks again. */
export const INPUT_HELD_TEXT =
  "An earlier step may not have finished, so I stopped there. Check the screen and ask me again.";
/** Told to the planner when an open names nothing on this machine. */
const NO_SUCH_NAME =
  "No app, project or folder on this Mac has a name like that. It may be a tab, a page, a file or a control in this window. If you see it, open it there. If not, say so in one line.";
/**
 * Failures of the answer itself: no answer in time, a stream that broke off, a model that did not
 * start. Never a refusal, the spending cap, a limit, a sign-in or a lost grant.
 */
const RETRY_FAILURES: ReadonlySet<string> = new Set([
  "timeout",
  "unavailable",
  "no_end",
  "provider_timeout",
  "provider_unavailable",
  "provider_overloaded",
  "internal",
]);
/** Said when a request ends without proof that its last step worked. */
export const UNSURE_TEXT = "I could not confirm that it worked. Check the screen.";
/** A pill that timed out before any step of the request was done. */
export const CONFIRM_TIMEOUT_TEXT =
  "No approval came in time, so I didn't do that. Ask again when you're ready.";
/** Shown on the waiting pill when speech arrives while an approval card is open (M3-07). */
export const CONFIRM_SPEECH_TEXT = "Click Approve or Cancel in the bar.";
/** A request that stopped after a step whose effect is unknown: never "Nothing changed yet". */
export const UNSURE_STOP_TEXT =
  "I'm not sure the last step happened, so I stopped. Check the screen and ask again.";
/**
 * t98: a scroll after one that moved showed no change, so the rest that way are skipped. t101: it
 * says only what was seen; another panel under the pointer or a page still loading also looks
 * like the end.
 */
export const SCROLL_END_TEXT = "The last scroll there moved nothing, so I stopped scrolling.";

/**
 * Refusals by a fixed rule, before anything posts: the same step is refused every time, so the
 * person hears the rule instead of a doubt about an effect that never happened.
 */
const POLICY_REFUSALS: ReadonlySet<RefusalCode> = new Set<RefusalCode>([
  "denied_app",
  "app_not_found",
  "folder_not_found",
  "not_folder",
  "file_not_found",
  "not_file",
  "no_editor",
  "terminal",
  "terminal_focus_unknown",
  "secure_field",
  "credential",
  "shell_text",
  "file_manager",
]);

/** A request ends this long after it last got somewhere, and never runs past the longest one. */
const taskDeadline = (task: Pick<Task, "startedAt" | "progressAt">) =>
  Math.min(task.progressAt + LIVE_AGENT_MAX_TASK_MS, task.startedAt + LIVE_AGENT_LONGEST_TASK_MS);

/** Every step of the request was refused or stale before it ran: nothing on the screen changed. */
const notRun = (task: Pick<Task, "steps">) =>
  task.steps.length > 0 &&
  task.steps.every((step) => step === "refused" || step === "failed" || step === "missed");
/** How such a request ends: refused when every step was refused, failed when a target moved. */
const notRunEnd = (task: Pick<Task, "steps">): "refused" | "failed" =>
  task.steps.every((step) => step === "refused") ? "refused" : "failed";

/** An open with no name yet: speech cut off after the verb. */
const OPEN_ALONE =
  /^(?:(?:please|can you|could you|hey persi,?)\s+)*(?:open|open up|launch|start|switch to|bring up|pull up|fire up)(?:\s+(?:the|my|a|an|up))?[\s.!?]*$/i;
/** How long the loop waits before its one more look after the helper had no picture. */
export const NO_FRAME_RETRY_MS = 300;
/** Further looks in the middle of a request: a big app shows nothing while it starts. */
const BUSY_APP_RETRY_MS: readonly number[] = [1_000, 2_000, 4_000];
/**
 * States that often pass in a moment, and how long before the one more look: a password sheet
 * closing, a display waking. The others last until the person changes something.
 */
export const MOMENTARY_RETRY_MS: Readonly<Partial<Record<WithheldReason, number>>> = {
  no_frame: NO_FRAME_RETRY_MS,
  secure_input: 1_000,
  no_display: 1_000,
};
/**
 * The longest a request waits for new speech that may finish its sentence: about four spoken
 * words and the recognizer's half second of silence.
 */
export const SPEECH_HOLD_MS = 2_500;
/** The longest any other speech over a running request holds its next effect. */
export const SPEECH_OPEN_MS = 6_000;
/** The one corrective turn after a plan that said and did nothing for a request to act. */
export const NOTHING_DONE_FEEDBACK =
  "You did nothing on the screen and said nothing, but the person asked for an action. If you are sure of a step, do it. Otherwise say in one line what blocks you.";
/** A line that only claims the step happened: no answer when nothing was done. */
const ACK_ONLY =
  /^(?:done|all done|ok|okay|sure|got it|finished|all set|there you go|here you go|it's done|that's done)[.!]*$/i;
// A direct request for approval belongs on the card. Keep clarifications such as
// "Who should I send it to?" and "Which file should I delete?" intact.
const APPROVAL_QUESTION =
  /(?:^|[.!?]\s+)(?:(?:should|shall|can|could|may) (?:i|we)|(?:do you want|would you like) me to) (?:go ahead and )?(?:send|post|pay|purchase|buy|delete|remove|transfer|share|invite)\b/i;
const CLICK_APPROVE_TEXT = "Only a click on Approve can confirm that step.";
/** The planner asked for a protected app the person never named. */
const NOT_ASKED_FOR =
  "A step was refused: that app is protected and opens only when the person names it. Go on with what they asked. If it needs that app, say in one line which app to ask for.";

/** A line that only promises an answer: the answer is still to come, in the summary. */
const STALLING =
  /^(?:(?:ok(?:ay)?|sure|alright)[, ]+)?(?:let['’]s see|i['’]ll check(?: (?:that|this|it))?|wait a second|sure thing|on it|let me (?:check(?: (?:that|this|it))?|see|look|think|find out)|one (?:moment|second|sec)|just a (?:moment|second|sec)|hold on|checking|looking|here (?:it is|you go)|here['’]s what i found)[\s,.!?…:–—-]*$/i;
/** Whether a line tells the person something: not a bare "Done.", nor "Let me check.". */
const answers = (text: string) => !ACK_ONLY.test(text.trim()) && !STALLING.test(text.trim());
/** Said when a request to act ends with nothing done and nothing said. */
export const NOTHING_DONE_TEXT = "I didn't find a step to take for that. Tell me a bit more.";

/**
 * What a spoken line reports, from the code path that chose it, never from its words.
 * - `result`: a done verdict, a plain answer, an acknowledgement or a question to the person.
 * - `exact`: a refusal, a failure, a blocked or unverified step, or "nothing changed".
 * A GPT-Live voice may reword a `result` line (owner decision, December 18, 2026). An `exact` line
 * never goes to GPT-Live: the voice on this Mac speaks Persi's own words.
 */
type SayKind = "result" | "exact";

/** What the loop knows about a `say` request; it never goes to the helper. */
interface SayMeta {
  readonly kind: SayKind;
}

export interface LoopHelper {
  readonly actOpen?: boolean;
  request<R extends Exclude<HelperRequestBody, { readonly op: "state" }>>(
    body: R,
    say?: SayMeta,
  ): Promise<ReplyFor<R["op"]>>;
  notify(body: Extract<HelperRequestBody, { readonly op: "state" }>): boolean;
}

export interface LoopServer extends PreferenceAccess {
  turn(
    request: LiveAgentTurnRequest,
    signal: AbortSignal,
    onChunk: (chunk: LiveAgentStreamChunk) => void,
  ): Promise<TurnResult>;
  decide(request: LiveAgentDecideRequest, signal?: AbortSignal): Promise<unknown>;
  handoff(
    request: LiveAgentHandoffRequest,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: LiveAgentHandoffStatus }
    | { readonly ok: false; readonly error?: string }
  >;
  handoffStatus(
    query: LiveAgentHandoffQuery,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: LiveAgentHandoffStatus }
    | { readonly ok: false; readonly error?: string }
  >;
  /** One question for a stronger model; null when there is no answer. Absent on older services. */
  consult?(request: LiveAgentConsultRequest, signal?: AbortSignal): Promise<string | null>;
  /**
   * Speech started in a session on the ChatGPT plan: the service readies one warm Codex thread.
   * It carries the session id only, never a screen or words. Absent on older services.
   */
  planWarm?(session: string): Promise<unknown>;
  /**
   * The ChatGPT plan check, read after a plan turn fails (the service reuses a check under a minute
   * old, else runs one), so the ending names the true reason: a reached limit and its reset, a
   * sign-out, a missing Codex. Absent on older services.
   */
  planStatus?(recheck: boolean): Promise<unknown>;
  /** Persi's projects on this Mac, on a live grant; names and paths stay on this Mac. */
  projects?(
    session: string,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly ok: true;
        readonly value: { readonly projects: readonly LiveAgentProject[] };
      }
    | { readonly ok: false; readonly error?: string }
  >;
}

export interface LoopGrants {
  readonly grant: LiveAgentGrant | null;
  /**
   * Asks this Mac's Persi service now; there is no cached answer (H5). "late": it gave no answer
   * in time. Nothing may run then, but the grant is not lost.
   */
  check(signal?: AbortSignal): Promise<boolean | "late">;
}

/**
 * What shaped a request beside its ending (`ended`), as the log keeps it. Codes only.
 * - `permission_late`: the service did not answer the permission check in time.
 * - `permission_lost`: the service refused the permission, or it ended.
 * - `helper_late`: the helper left a call unanswered.
 * - `model_retry`: a failed model turn was asked once more.
 * - `replaced`: a newer request took over.
 * - `second_switch`: a look brought the app behind Persi forward a second time.
 * - `effect_unsure`: a harmless step may or may not have worked, and the request went on.
 */
export type RowMark =
  | "permission_late"
  | "permission_lost"
  | "helper_late"
  | "model_retry"
  | "replaced"
  | "second_switch"
  | "effect_unsure";

/**
 * One line of the local timing log: numbers and verbs only, never text or coordinates. Each
 * request writes one `request` row (its first act's moments, as before) and then one `act` row
 * per real act it posted, numbered from 1, with that act's own fly, post, acknowledgement and
 * change times (M4). Action rows report their own proof, independent of later failures.
 */
export interface TimingRow extends ClockRow {
  /** Request-local offsets from admission. Stages can overlap and must not be added. */
  readonly dispatchMs?: Readonly<DispatchOffsets>;
  readonly source?: "voice" | "typed";
  /** The desktop had an index generation before it asked. This is not a native cache hit. */
  readonly hadAppIndex?: boolean;
  /** Milliseconds from opening a single turn. Request may precede final for speculation. */
  readonly voiceMs?: {
    start: 0;
    firstSound?: number;
    lastSound?: number;
    /** When the first audio went to a cloud backend. */
    firstSent?: number;
    /** When the first partial text arrived, from any backend. */
    firstPartial?: number;
    final: number;
    request: number;
  };
  /** The backend id that produced the final's text, when the helper said. Never words. */
  readonly speech?: string;
  /** Milliseconds before the final arrived, in any listen mode: cloud audio sent, first partial. */
  readonly speechMs?: { firstSentToFinal?: number; firstPartialToFinal?: number };
  readonly scope: "request" | "act";
  /** For an `act` row: which act of the request, from 1. */
  readonly act?: number;
  readonly verbs: readonly AgentCommand["verb"][];
  readonly turns: number;
  /** A request row with no act: whether the plan only talked, only pointed, or did nothing. */
  readonly noAction?: NoAction;
  /** Why the helper gave no picture, when that ended the request. */
  readonly withheld?: WithheldReason;
  /** Request row: what each look without a picture missed, in order, looks that
   * recovered and looks before a step included. Codes only. */
  readonly noFrame?: readonly string[];
  /** Utterances after a pause that finished this request's sentence. */
  readonly joined?: number;
  /** The plan did nothing for a request to act and got one corrective turn. */
  readonly corrected?: true;
  /** Request row: every verb parsed for this request, whether it was sent or not. */
  readonly tried?: readonly AgentCommand["verb"][];
  /** Request row: why steps were refused or did not run, as codes, at most 12. */
  readonly refusals?: readonly RefusalCode[];
  /**
   * Request row: beside each refusal code, at the same index, which helper path or rule gave it
   * (`ack_timeout`, `element_changed`), as a fixed word; `none` when the helper gave no reason.
   */
  readonly refusalDetails?: readonly RefusalDetail[];
  /** Request row: why the request ended. */
  readonly ended?: EndReason;
  /** Request row: what else happened to it, each code once. Absent when nothing did. */
  readonly marks?: readonly RowMark[];
  /** Request row: how a name lookup came out, and the tier that decided it. */
  readonly resolved?: OpenResolved;
  /** Request row: the microphone stopped sending sound during the request (fix 11). */
  readonly micSilent?: true;
  /**
   * Request row: one entry per planner turn of this request, in order (`TurnTiming`). `turns` can
   * be higher: it also counts the turns a replaced plan on partial speech spent.
   */
  readonly turnsMs?: readonly TurnTiming[];
}

/**
 * One planner turn of a request, as the timing log keeps it: milliseconds on the desktop clock,
 * model and tier names, fixed words. Never a screen, words or a target. Stages overlap: a check
 * starts while the stream still runs, so `plan` can include part of `checks`. Never add them.
 */
export interface TurnTiming {
  /** The grant check before the look this turn planned on, when there was one. */
  grant?: number;
  /** That look itself: the capture and the element table. */
  look?: number;
  /**
   * From asking this Mac's service for the turn to the end of its stream. Absent, like `end`,
   * when a step ended the request while the stream still ran: never logged as 0.
   */
  plan?: number;
  /** From asking for the turn to its first text. */
  firstText?: number;
  /** The service's own timing record: until the provider started answering, and its first token. */
  service?: { headers: number; firstToken: number | null };
  /** Each risk check this turn waited for, in order, at most `LOG_MAX_CHECKS`. */
  checks?: number[];
  /**
   * On the ChatGPT plan: the model and effort, the tier asked for, and the tier it ran at after
   * any step-down. These name what Persi asked Codex for, not what Codex says it served.
   */
  model?: string;
  effort?: string | null;
  asked?: LiveAgentPlanTier;
  tier?: LiveAgentPlanTier;
  /** How the stream ended: `stop` and the other end reasons, or a fixed failure word. */
  end?: string;
}

/** The most risk checks one turn's timing keeps. */
export const LOG_MAX_CHECKS = 12;

/** The most refusal codes one request row keeps. */
export const LOG_MAX_REFUSALS = 12;
/** The most looks without a picture one request row names. */
const LOG_MAX_NO_FRAME = 8;

export type NoAction = "talked" | "pointed" | "nothing";

/** The request before a pause whose sentence new speech of `utterance` finishes. */
interface Carry {
  readonly utterance: number;
  readonly prefix: string;
  readonly source: Task;
}

export interface LoopDeps {
  readonly openSettings?: () => Promise<void>;
  readonly appControl?: PersiAppControl;
  /** Saves a plan choice and, for a new model, renews the grant the save ended, in one step. */
  readonly planChoose?: (choice: LiveAgentPlanChoice) => Promise<unknown>;
  /** Exact-name lookup for a helper without the app index (`apps` capability). */
  readonly installedApp?: (name: string) => Promise<boolean>;
  /** What the helper said it offers in `hello`; nothing new is sent without it. */
  readonly capabilities?: readonly LiveAgentCapability[];
  readonly helper: LoopHelper;
  readonly server: LoopServer;
  readonly grants: LoopGrants;
  readonly speak: boolean;
  readonly confirmSeconds: number;
  /** Monotonic milliseconds. */
  readonly now: () => number;
  /** Wall-clock milliseconds for spoken times and dates; `Date.now` when left out. */
  readonly wallClock?: () => number;
  readonly after: (ms: number, run: () => void) => () => void;
  /**
   * Milliseconds since any mouse or keyboard input on this machine, Persi's own included. It may
   * say less than it was, never more. Without it no look switches away from Persi twice.
   */
  readonly idleMs?: () => number;
  readonly record: (row: TimingRow) => void;
  /** The grant is gone: the session stops before the next effect. */
  readonly lost: () => void;
  /** The person picked another mode in the panel: a new grant is needed before any effect. */
  readonly modeChanged: (mode: LiveAgentMode) => void;
  /** A fresh hand-off id, `[A-Za-z0-9_-]{8,64}`. */
  readonly requestId: () => string;
  /**
   * The disk and the home folder for "open main.py": only fixed paths inside the project of the
   * editor in front are checked. Without it a file request is answered as unavailable.
   */
  readonly files?: { readonly reader: FileReader; readonly home: string };
  /** Whether Apple's recognizer may run here, read when a note shows; allowed when left out. */
  readonly appleSpeech?: () => boolean;
  /**
   * What recent requests of this Persi Jarvis session opened, for follow-ups. The session owns it,
   * in memory only, so it outlives one helper; no follow-up rule runs without it.
   */
  readonly followUp?: RecentTargets;
  /**
   * The helper's platform as its hello said: macOS when left out. A PC loop checks its steps with
   * the Windows safety rules and one-app chords, names apps by app id, reads drive paths and
   * tells the planner it plans for a PC.
   */
  readonly platform?: LiveAgentPlatform;
}

// A late application name is an answer, never a planner request. Keep only one-use
// equality checks until the next request. No names, ticket, process or window survives.
type ExpiredWindow = { readonly expiredName: (name: string) => boolean };
function retiredWindow(choice: WindowQuestion): ExpiredWindow {
  const key = NodeCrypto.randomBytes(32);
  const digest = (name: string) => NodeCrypto.createHmac("sha256", key).update(name).digest("hex");
  const names = new Set(
    choice.options.flatMap((o) => (o === "reply" ? [] : [digest(compactName(o.app.name))])),
  );
  return { expiredName: (name) => names.has(digest(name)) };
}
function windowAnswer(text: string, choice: WindowQuestion | ExpiredWindow) {
  return "expiredName" in choice
    ? answerWindow(text, [], choice.expiredName)
    : answerWindow(text, choice.options);
}

/** The question asked when two windows fit a follow-up; only the next request may answer it. */
interface TargetChoice {
  readonly request: string;
  /** `Task.original` of that request. */
  readonly original: string;
  readonly options: readonly FollowUpTarget[];
  /** When the question was asked: it may be answered only for a short while. */
  readonly at: number;
  /** When the recent option was confirmed: a follow-up there is dated from then. */
  readonly recentAt: number;
}

interface DispatchOffsets {
  final?: number;
  thinking?: number;
  indexStart?: number;
  indexReady?: number;
  observeStart?: number;
  observeReply?: number;
  modelStart?: number;
  firstText?: number;
  riskStart?: number;
  riskReply?: number;
  actSent?: number;
  actReply?: number;
  verified?: number;
}

interface Task {
  // Only consecutive unposted scroll attempts may be superseded by goal proof.
  missedScroll?: { before: ScrollWindow; count: number };
  recoveredScroll?: boolean;
  /** The request stalled and got its one look for the answer (`LAST_READ_FEEDBACK`). */
  lastRead?: boolean;
  awaitingBackground?: boolean;
  watch?: { target?: string; samples: number; lastSpeech?: string };
  boost?: boolean;
  readonly dispatchMs: DispatchOffsets;
  hadAppIndex?: boolean;
  /** The request; a repeated lesson step takes the request it answered. */
  text: string;
  /** The speech it came from, null for typed text. */
  readonly utterance: number | null;
  /** Words from before a pause that this request finishes. */
  readonly prefix: string;
  /**
   * The person's words with the stop word that `text` left out ("no, close this window"). Every
   * safety check reads these, so a request that began by stopping never waives a pill.
   */
  original: string;
  /**
   * All of the person's words, before a parallel request kept only its foreground part ("draft a
   * report while you open Terminal"). A protected app opens only when these are a plain open of it.
   */
  heard: string;
  /** Input of this request reached the screen, or may have. */
  posted: boolean;
  /**
   * A step was started: input, a pill, a hand-off or an instant command. New speech then never
   * joins this request, so nothing that may have run is planned again.
   */
  committed: boolean;
  /** The planner said something, or drew, for this request. */
  talked: boolean;
  drew: boolean;
  /** What Persi said for this request, for the next requests' memory. */
  readonly said: string[];
  withheld: WithheldReason | undefined;
  /** What each look without a picture missed, for the timings file only. */
  readonly noFrame: string[];
  readonly joined: number;
  /** The corrective turn was given; a second one never is. */
  corrected: boolean;
  /** The lines held from the turn that did nothing, said if the corrective turn says none. */
  heldNoAction: string[];
  /** Handled on this Mac with no model: an instant command or a lesson step. */
  local: boolean;
  readonly transcripts: string[];
  /** The plan's `{utterance, revision}` while it rests on partial speech. */
  readonly bound: { readonly utterance: number; readonly revision: number } | null;
  speculative: boolean;
  readonly startedAt: number;
  turns: number;
  /** The progress rule (`progress.ts`): another turn only while turns add something new. */
  readonly progress: TurnProgress;
  /** Outcome keys of the turn now running, for the progress rule. */
  turnOutcomes: string[];
  /** True once this turn opened a real confirmation card (`op: "confirm"`). */
  turnConfirmed: boolean;
  /** True once this task already replaced a prose approval question with the click-only rule. */
  explainedApproval: boolean;
  /** The front app and window the last turn rested on, as an opaque key. */
  front: string;
  /** Verbs parsed for this request, sent or not (log only). */
  readonly tried: AgentCommand["verb"][];
  /** Refusal codes, in order (log and the spoken ending). */
  readonly refusals: RefusalCode[];
  /** The detail word of each refusal, at the same index (log only). */
  readonly refusalDetails: RefusalDetail[];
  /** Each planner turn's timing, in order (log only). */
  readonly turnsMs: TurnTiming[];
  /** The last look's grant check and capture, until a turn plans on it (log only). */
  lookMs: { grant: number; look: number } | null;
  /** Verbs of the steps proven so far, in order, for the spoken ending. */
  readonly proven: AgentCommand["verb"][];
  /**
   * One opaque key per proven step: a hash of the command, the front window and the frame size
   * before it. The progress rule counts a step as new only once (`TurnProgress`).
   */
  readonly provenKeys: string[];
  /** A line to say once a local step ran: an app that is not here opened as its site. */
  note: string | undefined;
  /**
   * The speech hit the utterance cap while the person still talked (`end: "cap"`). The words are
   * unfinished: the next utterance joins them, and alone they never run.
   */
  readonly capped: boolean;
  /** Why the request ended, when that is more than its outcome says. */
  ended: EndReason | undefined;
  /** What else happened to it, for the log only. */
  readonly marks: Set<RowMark>;
  /** Turns the person's own mouse or keys stopped, which the progress rule did not count. */
  personTurns: number;
  movedTurns: number;
  /** What the last look named, and whether that changed since the look before it. */
  shown: string | null;
  obsMoved: boolean;
  /** The one uncertain harmless step this request went on after (`#recover`). */
  recovered: boolean;
  /** How a name lookup came out, for the log. */
  resolved: OpenResolved | undefined;
  /** The answer about a name nothing here has, said when the planner found nothing either. */
  missing?: string;
  /** The microphone went silent during the request. */
  micSilent: boolean;
  /** The question about a tie this request may answer, taken when it started. */
  readonly choice: PendingChoice | null;
  /** The question about which tests to run this request may answer, taken when it started. */
  readonly testsAsk: TestsAsk | null;
  readonly history: LiveAgentHistoryLine[];
  feedback: string | undefined;
  /** Where a sheet's cell was chosen, and how many cells the keys moved on since. */
  cell: { readonly x: number; readonly y: number; readonly moves: number } | null;
  /** The Blender window whose move was seen to start and runs until another step. */
  moving: number | null;
  /** How often a `done` was sent back for a look at what stayed unconfirmed (`#checkDone`). */
  doneChecks: number;
  /** The steps the next answer was asked to find on a new picture, by index. */
  checking: readonly number[] | null;
  /** What that done was going to tell the person, said once the new picture bears it out. */
  answer: readonly string[];
  /** The last look was taken and answered, with steps still unconfirmed. */
  looked: boolean;
  /** The page a `visit` just asked for, until a look shows it. */
  page: { after: number; title: string } | null;
  /** The step being tried again was approved, so what it leaves open stays approved. */
  inherits: boolean;
  /** The planner was told that this app draws its own controls. */
  toldDrawn: boolean;
  clocks: ActionClocks | null;
  finalAt: number | null;
  readonly verbs: AgentCommand["verb"][];
  /** Each real act this request posted, with its own clocks (M4). */
  readonly acts: {
    readonly clocks: ActionClocks;
    readonly verb: AgentCommand["verb"];
    readonly step: number;
  }[];
  typedSinceFocus: boolean;
  typedSoFar: string;
  /** All this request typed into each field, by `fieldKey`. */
  readonly typedIn: Map<string, string>;
  voiceMs: TimingRow["voiceMs"];
  /** The backend id the final came from, when the helper said. */
  speech: string | undefined;
  speechMs: TimingRow["speechMs"];
  /** When the speech ended, by the helper's report, or when a typed request came; null if unknown. */
  audioEndAt: number | null;
  /** An effect was uncertain: no more input runs for this request, only looking and speaking. */
  inputClosed: boolean;
  /** t106: a step refused as stale was read again and tried once since the last proven step. */
  staleRetried: boolean;
  /** How often the helper could not tell what a press would reach, and the request went on. */
  unsure: number;
  /** t98: the ways (`scrollWay`: axis and sign) a scroll of this request was seen to move. */
  scrolled: number[];
  /** The steps still in question, by their index in `steps`. The same deed again asks first. */
  readonly open: Map<number, OpenStep>;
  /** The step being decided, and whether the person was asked about it. */
  deed: Deed | null;
  asked: boolean;
  /**
   * H10: what every step of this request came to, in order. `#verdict` reads only this to decide
   * what may be said: a refused, failed or uncertain step stays for the rest of the request, so
   * nothing after it can be spoken as a success. Posted input stays `unproven` until the screen
   * is seen to change after it.
   */
  readonly steps: StepResult[];
  /** Real input sent to the helper whose answer has not been handled yet (C4). */
  inFlight: number;
  finished: boolean;
  /** Held lines wait on this until the final promotes the plan, or their generation ends. */
  promoted: PromiseWithResolvers<void>;
  cancelDeadline: () => void;
  /**
   * A look may bring the app behind Persi forward at most once per request, and never after the
   * person took over or went back to Persi: their choice of window stands from then on.
   */
  yieldSpent: boolean;
  /** When that look was asked for, and the idle time then; gone once the person took over. */
  switched: { readonly at: number; readonly idleMs: number } | null;
  /**
   * The app a look brought forward from behind Persi, as the helper named it (untrusted). The
   * person never chose its window, so each step names the app of the look it is bound to.
   */
  yieldedTo?: string;
  /** Turns of this request that only waited for the app to finish something. */
  waits: number;
  consults: number;
  /** The planner wanted to hand over work for this screen and was told once to do it here. */
  keptHere: boolean;
  /** Names this request to the service, which keeps one model turn open for all its screens. */
  requestId: string;
  /** When the request last got somewhere: a proven step, or a wait for an app (`#deadline`). */
  progressAt: number;
  /** Turns of this request that drew in an app; the planner checks the drawing once (t83). */
  drawTurns: number;
  /** Drawing apps on this Mac for a drawing request, read once; undefined until then. */
  drawingApps?: readonly string[];
  /** The window this follow-up continues in, and why (`liveAgentFollowUp.ts`). */
  followUp?: {
    readonly target: FollowUpTarget;
    readonly source: "focus" | "recent";
    readonly at: number;
  };
  /** What an open step of this request was proven to bring forward. */
  opened?: FollowUpTarget;
  /** The opened app this request already gave its time to show a window. */
  windowAwaited?: string;
  /** The question about two windows this request may answer, taken when it started. */
  targetChoice?: TargetChoice | null | undefined;
  windowChoice?: WindowQuestion | ExpiredWindow | null | undefined;
  windowDeadline?: number;
  /** The test routine's last read of its VS Code window, to name the workspace in what it says. */
  tests?: TestsSpeech;
}

/** What the test routine's sentences name: the workspace of its last read, when one was read. */
interface TestsSpeech {
  readonly named: boolean;
  snapshot: TestSnapshot | null;
}

/** A launch is the only local step independent of screen coordinates. A planner always needs a frame. */
type TurnLook =
  | ObserveFrame
  | (ObserveFacts & { readonly elements: readonly []; readonly openBundle: string });

/** Say lines kept for the end of a request. */
type HeldLines = Pick<Turn, "held" | "exactHeld">;

interface Turn {
  readonly obs: TurnLook;
  readonly abort: AbortController;
  chain: Promise<void>;
  /** Nothing more of this turn runs; the next turn observes again. */
  halted: boolean;
  overLimit: boolean;
  acted: boolean;
  drew: boolean;
  guideMarked: boolean;
  said: boolean;
  done: boolean;
  /** The `done` line's summary; said only once the result is confirmed. */
  summary: string;
  /** `say` lines after this turn's input: a claim about the effect waits until it is seen. */
  held: string[];
  /**
   * Held lines this loop wrote, not the planner: the end of a page, a window step that changed
   * nothing or less than asked. They report "nothing changed", so they are `exact` (`SayKind`).
   */
  exactHeld: Set<string>;
  /**
   * The service keeps this request's model turn open between screens (ChatGPT plan): a step that
   * stops this answer leaves the stream to end by itself, since cutting it would close the turn
   * and the next screen would start a new one. Stop and new speech still cut it (`#invalidate`).
   */
  open: boolean;
  /** Risk scores on this look by the exact question asked (`#decide`). */
  readonly scores: Map<string, Promise<number | null>>;
  /** A `wait` line ran: a turn that only waited looks again (`MAX_WAIT_TURNS`). */
  waited: boolean;
  /** How many steps had run at this answer's last `wait`. */
  waitedAt: number;
  /** A model turn, not an instant command: its acts ask the server about the grant first. */
  planned: boolean;
  asked: boolean;
  /** A line was rejected: the turn never completes, and the next one gets the reason. */
  rejected: boolean;
  /** Generated locally from simulated commands, never the model's success claims. */
  readonly preview: string[];
  lostFrames: boolean;
  /** The last wait watched the screen to its end and saw nothing change. */
  still?: boolean;
  /**
   * A control the checks cleared was pressed and the screen stayed exactly as planned on: more such presses
   * of this answer may follow, and any other line stops the turn (`#endQuiet`).
   */
  quietPress?: boolean;
  atTarget?: boolean;
  /** The last wait saw the change inside the acted area it was given (`by: "region"`). */
  inRegion?: boolean;
  clickedTarget?: boolean | undefined;
  /** When the screen state this turn rests on was last read, on the desktop clock. */
  checkedAt: number;
  lastT: number;
  /** The frame that proved the last act: a `wait` after it is for a later change. */
  provenT: number;
  /**
   * Where keyboard focus is as far as this turn knows: the observation's, then what an earlier
   * line set. Null once a line may have moved it somewhere unknown.
   */
  focus: SafetyFocus | null;
  /** Last named field, even across a blur or a click on empty space. */
  lastFocus: SafetyTarget | null;
  /** The element an earlier line clicked or focused; `type` and `press` are judged against it. */
  focusHint: SafetyTarget | null;
  /** What this Guide turn said and drew, in order. */
  step: LessonLine[];
  /** `place` lines waiting to run as one command, with the lines they came from (t83, 3.6). */
  places: { readonly ask: PlaceAsk; readonly line: Extract<ParsedLine, { kind: "place" }> }[];
  /** A `draw` or `handwrite` posted in this turn. */
  drewInApp: boolean;
  /**
   * t98: the way (`scrollWay`: axis and sign) a scroll of this turn moved nothing: the end is
   * reached, so later scrolls that way in this turn are skipped. 0 before that.
   */
  scrollEnd: number;
  /**
   * A local routine proves this turn's input itself, from what the app shows after it: a posted
   * step stays unproven here and closes no input. It never makes a step count as done.
   */
  ownProof?: boolean;
  /** The pill's words for this turn's input, in place of the step's own description. */
  activity?: string;
}

/**
 * The question about which tests to run; only the next request may answer it, and only in the
 * same VS Code process, window, workspace and file it asked about.
 */
interface TestsAsk {
  readonly options: readonly RunTestsScope[];
  readonly at: number;
  readonly pid: number;
  readonly windowId: number;
  readonly file: string;
  readonly workspace: string;
}

/** Where a routine step started in the task's refusals: only what the step added is its own. */
interface TestMark {
  readonly refusals: number;
}

/** How a step of the test routine came out: the window read after it, a last sentence, or gone. */
type TestStep =
  | { readonly kind: "ok"; readonly snapshot: TestSnapshot }
  | { readonly kind: "stop"; readonly text: string; readonly outcome: ActionOutcome }
  | { readonly kind: "gone" };
const TEST_GONE: TestStep = { kind: "gone" };
const TEST_MOVED: TestStep = {
  kind: "stop",
  text: TEST_WINDOW_CHANGED_TEXT,
  outcome: "failed",
};

/** One line of a shown Guide step, kept so "repeat" and "back" can show it again. */
export type LessonLine =
  | { readonly kind: "say"; readonly text: string }
  | {
      readonly kind: "ink";
      readonly ink: InkCommand;
      /** The element a `point #N` named, found again by role and name on a new frame. */
      readonly element: { readonly role: string; readonly name: string } | null;
    };

interface LessonStep {
  /** The request the step answered; a repeated step continues that request. */
  readonly request: string;
  readonly lines: readonly LessonLine[];
  /** Where it was shown. */
  readonly view: StepView;
}

/** Lesson steps kept across requests in one Guide session. */
export const LESSON_MAX_STEPS = 20;

interface Item {
  readonly line: ParsedLine;
  readonly decision: Promise<number | null> | null;
}

/**
 * What the person hears when the helper gives no picture. Plain words, and never a step the person
 * must take for Persi: only `no_permission` names a permission, and only the helper says it.
 */
export const WITHHELD_TEXT: Readonly<Record<WithheldReason, string>> = {
  secure_input:
    "A password field is open in some app on this Mac, so I can't look. Leave it, then ask again.",
  locked: "This Mac is locked. Unlock it and ask again.",
  persi_front:
    "Persi Jarvis doesn't act in Persi itself, and no other app could come forward. Name the app you mean and ask again.",
  denied_app:
    "That app is protected, so I don't look at it or act in it. Ask me about another app.",
  no_permission: "Persi isn't allowed to record the screen yet.",
  no_display: "I can't find a display to look at. Wake the display and ask again.",
  no_frame: "I couldn't get a picture of the screen just now. Ask me again in a moment.",
  stopped: "Stopped.",
  other_app: "I'm only using the app you chose.",
  shared_app_away: "I can't see the app you chose right now.",
};

/**
 * What a PC says where its words differ: the reasons only a Windows helper gives (design 7.2),
 * and the lock screen, which names the PC. Every other reason reads as on the Mac.
 */
export const WITHHELD_TEXT_PC: Readonly<Partial<Record<string, string>>> = {
  locked: "This PC is locked. Unlock it and ask again.",
  elevated_front: "Persi Jarvis can't see or use a window that runs as administrator.",
  secure_desktop: "A Windows security prompt is open, so I can't look. Finish it and ask again.",
};

function withheldText(
  reason: WithheldReason,
  share: LiveAgentShare | undefined,
  platform: LiveAgentPlatform = "macos",
): string {
  const name = share?.kind === "app" && spokenName(share.name);
  if (name && reason === "other_app") return `I'm only using ${name}.`;
  if (name && reason === "shared_app_away") return `I can't see ${name} right now.`;
  // A Windows reason reaches here only from a helper whose hello said `platform: "windows"`.
  if (platform === "windows") return WITHHELD_TEXT_PC[reason] ?? WITHHELD_TEXT[reason];
  return WITHHELD_TEXT[reason];
}

/** Keep even local commands and prefetched checks inside the helper's one-app scope. */
function leavesApp(command: AgentCommand, platform: LiveAgentPlatform = "macos"): boolean {
  switch (command.verb) {
    case "open":
    case "openFile":
    case "openFolder":
    case "visit":
      return true;
    case "arrange":
      return command.layout === "pair";
    case "place":
      return true;
    case "press":
      // A chord's second key can leave the app too.
      return (
        chordLeavesSharedApp(command.keys, platform) ||
        (command.then !== undefined && chordLeavesSharedApp(command.then.keys, platform))
      );
    default:
      return false;
  }
}

/**
 * What the person hears when an app in the background holds secure keyboard entry (a password
 * field it keeps focused). Looking and clicking still work, but keys, text and gestures could
 * reach that app, so the step is refused and the app is named. `holder` is untrusted.
 */
export function heldInputText(holder: string | undefined, verb: AgentCommand["verb"]): string {
  const name = holder === undefined ? "" : spokenName(holder);
  const what =
    verb === "type" || verb === "press" || verb === "typeElement"
      ? "type"
      : verb === "drag" || verb === "draw"
        ? verb
        : "do that";
  return `${name || "Another app"} is holding the keyboard for a password, so I can't ${what}. Close its password field or quit it, then ask again.`;
}

/**
 * Said when Persi comes forward after the first look of a request. Only the request's first look
 * brings the app behind Persi forward; later the person chose Persi, and it is never taken away.
 */
export const PERSI_CHOSEN_TEXT = "You moved to Persi, so I stopped.";

const ONE_LINE = (text: string, max: number) => toSayText(text).slice(0, max);

/** The longest line the pill keeps; the reply beside it shows the whole text. */
const ENDING_MAX = 110;

/** What the pill says when a request ends with nothing said, by how it ended. Never empty. */
export const ENDING_FALLBACK: Readonly<Record<ActionOutcome, string>> = {
  done: "Done.",
  simulated: "Shown only. Nothing was changed.",
  asked: "Try that another way, or type it.",
  stopped: "Stopped.",
  failed: "That didn't work. Try again.",
  unverified: "I couldn't confirm that worked. Check the screen.",
  budget: "I stopped at the limit for one request.",
  refused: "I can't do that here.",
};

/**
 * The line that stays visible in the pill when a request ends: the last line said, else a plain
 * line for how it ended. Never empty, one line, at most `ENDING_MAX` characters.
 */
export function endingText(outcome: ActionOutcome, said: readonly string[]): string {
  const last = said.findLast((line) => ONE_LINE(line, ENDING_MAX) !== "");
  return ONE_LINE(last ?? ENDING_FALLBACK[outcome], ENDING_MAX) || ENDING_FALLBACK[outcome];
}

/**
 * A request that ends without acting must leave words the person can read where they typed: a
 * question, a refusal or nothing done. A stop, a request a newer one replaced and a finished act
 * need none: the pill already says Stopped, the next request or Done.
 */
export function endingNeedsText(
  outcome: ActionOutcome,
  noAction: NoAction | undefined,
  ended: EndReason | undefined,
): boolean {
  if (outcome === "stopped" || ended === "overtaken") return false;
  if (outcome === "asked" || outcome === "refused") return true;
  return noAction !== undefined && outcome !== "done" && outcome !== "simulated";
}

/** The assistant's question the bar said, and the request it came from. */
interface AssistantAsk {
  readonly session: string;
  readonly requestId: string;
  readonly id: string;
  readonly at: number;
}

/** The hand-off editor's first text: the person's request, within the helper's 2,000 units. */
function handoffSeed(request: string): string {
  return request.trim().slice(0, LIVE_AGENT_MAX_HANDOFF_TEXT);
}

/** Roles that take typed text; focusing one by Accessibility makes it the focused field. */
const fieldKey = (element: { role: string; name: string }) => `${element.role} ${element.name}`;

/** The cell of a sheet the keyboard is on: where one was chosen, and the keys that moved on since. */
const cellKey = (cell: Task["cell"]) => `cell ${cell?.x ?? 0},${cell?.y ?? 0}+${cell?.moves ?? 0}`;

/** The field a typing step writes into: its element, or for `type` the one with focus. */
function typedField(
  command: AgentCommand,
  turn: Pick<Turn, "focus" | "focusHint">,
  element: ScreenElement | null | undefined,
) {
  if (command.verb === "typeElement") return element ?? null;
  return command.verb === "type" ? (turn.focus ?? turn.focusHint) : null;
}

/** Keeps what was typed into each field, so a secret typed in parts is still read whole. */
function typedInto(task: Task, command: AgentCommand, field: string | null): void {
  if (!field || (command.verb !== "type" && command.verb !== "typeElement")) return;
  task.typedIn.set(field, ((task.typedIn.get(field) ?? "") + command.text).slice(-4_000));
}

const TEXT_ROLE = /^(?:AXTextField|AXTextArea|AXComboBox|AXSearchField)$/;
/** Keys that move focus or submit, so the focus after them is unknown. */
const FOCUS_KEYS = new Set(["tab", "return", "enter", "space", "escape"]);
/**
 * Modifiers whose chords are shortcuts, not text: Ctrl+` or Cmd+J can open an editor's
 * terminal, so the focus after them is unknown too (H-02). Shift alone only changes a letter.
 */
const SHORTCUT_MODIFIERS = new Set(["cmd", "ctrl", "alt", "fn"]);

/** Hand-off status refusals that mean the grant it was sent on is gone. */
const HANDOFF_GONE: ReadonlySet<string> = new Set(["grant_expired", "grant_revoked"]);

/** Turn route refusals that mean the grant is gone, not that one answer failed. */
const LOST_GRANT: ReadonlySet<string> = new Set([
  "grant_expired",
  "grant_revoked",
  "rules_hold",
  "disabled",
  "forbidden",
  "unauthorized",
]);

function elementAt(elements: readonly ScreenElement[], x: number, y: number) {
  let best: ScreenElement | undefined;
  for (const element of elements) {
    if (x < element.x || y < element.y || x >= element.x + element.w || y >= element.y + element.h)
      continue;
    if (!best || element.w * element.h < best.w * best.h) best = element;
  }
  return best;
}

/** The pointer moved more than rounding between two reads of it. */
function moved(a: { x: number; y: number } | null, b: { x: number; y: number } | null): boolean {
  if (!a || !b) return a !== b;
  return Math.abs(a.x - b.x) > 2 || Math.abs(a.y - b.y) > 2;
}

/** The same focused element, as far as role, name and secure entry tell; both unknown counts. */
function sameFocus(a: SafetyFocus | null, b: SafetyFocus | null): boolean {
  if (!a || !b) return a === b;
  return a.role === b.role && a.name === b.name && a.isSecure === b.isSecure;
}

function centre(element: ScreenElement, frame: { width: number; height: number }) {
  const clamp = (value: number, size: number) => Math.min(size - 1, Math.max(0, value));
  return {
    x: clamp(Math.round(element.x + element.w / 2), frame.width),
    y: clamp(Math.round(element.y + element.h / 2), frame.height),
  };
}

/** The facts a Guide step can be checked against: app, window, focus and every element. */
function screenFacts(obs: ObserveFrame): string {
  return JSON.stringify([
    obs.app.pid,
    obs.window?.id ?? null,
    obs.focused ? [obs.focused.role, obs.focused.name] : null,
    obs.elements.map((element) => [
      element.role,
      element.name,
      element.x,
      element.y,
      element.w,
      element.h,
    ]),
  ]);
}

/** Where a step was shown: marks are drawn again only on the same window at the same size. */
interface StepView {
  readonly pid: number;
  readonly windowId: number | null;
  readonly width: number;
  readonly height: number;
}

function sameViewOf(view: StepView, obs: ObserveFrame): boolean {
  return (
    obs.app.pid === view.pid &&
    (obs.window?.id ?? null) === view.windowId &&
    obs.frame.width === view.width &&
    obs.frame.height === view.height
  );
}

function viewOf(obs: ObserveFrame): StepView {
  return {
    pid: obs.app.pid,
    windowId: obs.window?.id ?? null,
    width: obs.frame.width,
    height: obs.frame.height,
  };
}

/** A verified link may legitimately hand off to the default browser. */
function linkDestination(look: ObserveFrame): boolean {
  return /^(?:com\.apple\.safari(?:technologypreview)?|com\.google\.chrome(?:\.canary)?|com\.brave\.browser|org\.mozilla\.firefox|com\.microsoft\.edgemac|company\.thebrowser\.browser)$/i.test(
    look.app.bundleId,
  );
}

/** A new focus must identify only the most recent mark. A click needs an
 * independent consequence. A hover, the cursor position, or a mark that
 * was cleared is never a substitute for a click. */
export function lessonEvidence(
  lines: readonly LessonLine[],
  shown: ObserveFrame,
  look: ObserveFrame,
  changed: boolean,
  clickedTarget?: boolean,
  atTarget = false,
): "match" | "check" | "elsewhere" | "none" {
  const different = screenFacts(look) !== screenFacts(shown);
  if (!changed && !different && clickedTarget === undefined) return "none";
  const last = lines.findLast((line) => line.kind === "ink");
  if (!last || last.kind !== "ink" || last.ink.shape === "clear" || clickedTarget === false)
    return "elsewhere";
  const named = last.element;
  const sameOwner = look.app.pid === shown.app.pid && look.app.bundleId === shown.app.bundleId;
  if (!sameOwner)
    return clickedTarget && named?.role === "AXLink" && linkDestination(look)
      ? "match"
      : "elsewhere";
  if (clickedTarget && changed && atTarget) return "match";
  if (
    clickedTarget &&
    last.ink.shape === "pointElement" &&
    shown.window?.id !== look.window?.id &&
    expectedTransition({ verb: "pressElement", n: last.ink.n }, shown, look)
  )
    return "match";
  const sameView = sameViewOf(viewOf(shown), look);
  // A button can repaint the results instead of itself. A click and a
  // change in named content warrant a fresh visual check, never automatic
  // credit. A canvas-only repaint also needs that check. A changed
  // focus alone, reordering or a ticking clock cannot establish success.
  if (clickedTarget && changed && sameView) {
    const content = (obs: ObserveFrame) =>
      obs.elements
        .filter((e) => e.name.trim())
        .map((e) => JSON.stringify([e.role, e.name.replace(/\d+/gu, "#")]))
        .sort()
        .join("\n");
    if (!different || content(shown) !== content(look)) return "check";
  }
  const unverified = clickedTarget && sameView ? "none" : "elsewhere";
  if (!sameView || !named || !named.name || !look.focused || sameFocus(look.focused, shown.focused))
    return unverified;
  const matches = (e: { role: string; name: string }) =>
    e.role === named.role && e.name === named.name;
  const prior = shown.elements.filter(matches);
  const next = look.elements.filter(matches);
  if (
    shown.controlsComplete === false ||
    look.controlsComplete === false ||
    prior.length !== 1 ||
    next.length !== 1 ||
    !matches(look.focused)
  )
    return unverified;
  const a = prior[0]!,
    b = next[0]!;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h ? "match" : "elsewhere";
}

/** Keys and names that open a window of the same app, which may come a moment later. */
const OPENS_WINDOW =
  /^(?:cmd\+(?:n|o|s|p|,)|cmd\+shift\+s|new|new (?:window|message|document|email)|compose(?: mail| message)?|create|choose|open|save|save as|settings|preferences|export|print)$/;
function opensWindow(command: AgentCommand, before: ObserveFrame): boolean {
  if (command.verb === "press")
    return command.then === undefined && OPENS_WINDOW.test(command.keys.join("+").toLowerCase());
  if (command.verb !== "pressElement" && command.verb !== "click") return false;
  const name = targetOf(command, before)?.element?.name ?? "";
  return OPENS_WINDOW.test(
    name
      .trim()
      .toLowerCase()
      .replace(/(?:…|\.\.\.)$/u, ""),
  );
}

/** The page and the controls a look names; null for a read without a picture. */
const shownIn = (obs: Turn["obs"]): string | null =>
  obs.op === "facts"
    ? null
    : `${obs.window?.title}|${obs.elements.map(({ role, name }) => `${role}:${name}`).join("|")}`;
/** Whether a later look names another page, or other controls, than the one a step was planned on. */
const otherView = (before: Turn["obs"], after: Turn["obs"]): boolean => {
  // A clock or an unread count changes by itself and shows nothing.
  const [was, is] = [before, after].map((obs) => shownIn(obs)?.replace(/\d+/g, "0") ?? null);
  return was != null && is != null && was !== is;
};

/** Whether the window a step was planned on went away and one that was not there took its place. */
const otherWindow = (before: Turn["obs"], after: Turn["obs"]): boolean =>
  before.op === "observe" &&
  after.op === "observe" &&
  before.app.pid === after.app.pid &&
  before.window != null &&
  after.window != null &&
  before.window.id !== after.window.id &&
  after.visibleWindows?.includes(before.window.id) === false &&
  before.visibleWindows?.includes(after.window.id) === false;

/** A different window proves only a transition the specific action can
 * produce. The rest of a multi-command transcript supplies no evidence. */
function expectedTransition(
  command: AgentCommand,
  before: ObserveFrame,
  look: ObserveFrame,
): boolean {
  const sameOwner = look.app.pid === before.app.pid && look.app.bundleId === before.app.bundleId;
  const target = targetOf(command, before)?.element;
  const hit = command.verb === "pressElement" || command.verb === "click";
  if (!sameOwner) return hit && target?.role === "AXLink" && linkDestination(look);
  if (look.window?.id === before.window?.id) return false;
  const key = command.verb === "press" ? command.keys.join("+").toLowerCase() : "";
  const label = hit
    ? (target?.name ?? "")
        .trim()
        .toLowerCase()
        .replace(/(?:…|\.\.\.)$/u, "")
    : "";
  const title = look.window?.title.trim().toLowerCase() ?? "";
  // The window the button was in went away: "Create" in a template chooser.
  const box = before.window?.frame;
  const inWindow =
    hit &&
    !!target &&
    !!box &&
    target.x >= box.x &&
    target.y >= box.y &&
    target.x + target.w <= box.x + box.w &&
    target.y + target.h <= box.y + box.h;
  const appeared =
    !!look.window &&
    (before.window !== null || before.visibleWindows?.length === 0) &&
    before.visibleWindows?.includes(look.window.id) === false &&
    look.visibleWindows?.includes(look.window.id) === true;
  const closed =
    !!before.window &&
    (look.window !== null || look.visibleWindows?.length === 0) &&
    before.visibleWindows?.includes(before.window.id) === true &&
    look.visibleWindows?.includes(before.window.id) === false;
  if (key === "cmd+w" || key === "escape" || /^(?:close(?: window)?|cancel|dismiss)$/.test(label))
    return closed;
  if (inWindow && target.role === "AXButton" && closed) return true;
  if (label.length > 1 && label === title) return true;
  if (!appeared) return false;
  if (
    key === "cmd+n" ||
    /^(?:compose(?: mail| message)?|new(?: window| message| document| email)?)$/.test(label)
  )
    // A template chooser may have no title at all.
    return /^(?:$|untitled|new (?:message|document|window|email)|compose|no subject|choose a (?:project|template|theme))(?:\b|$)/i.test(
      title,
    );
  if (key === "cmd+o" || label === "open") return !title || /^open\b/.test(title);
  if (key === "cmd+s" || key === "cmd+shift+s" || /^(?:save|save as)$/.test(label))
    return !title || /^save\b/.test(title);
  if (key === "cmd+," || /^(settings|preferences)$/.test(label))
    return title === "general" || /\b(settings|preferences)\b/.test(title);
  if (label === "export") return /^export\b/.test(title);
  if (key === "cmd+p" || label === "print") return !title || /^print\b/.test(title);
  return hit && target?.role === "AXLink" && linkDestination(look);
}

/**
 * The control an approved step acted on (the pressed or clicked element, or the focused one for a
 * key) is no longer in the same window: Delete took its row with it. Elements are numbered per
 * look, so this counts controls of that role and name; a list of Delete buttons has one fewer.
 * Only a complete element list says something is missing.
 */
function controlGone(command: AgentCommand, before: ObserveFrame, look: ObserveFrame): boolean {
  if (look.app.pid !== before.app.pid || look.app.bundleId !== before.app.bundleId) return false;
  if (!before.window || look.window?.id !== before.window.id) return false;
  if (before.controlsComplete !== true || look.controlsComplete !== true) return false;
  const focus = before.focused;
  const target =
    command.verb === "press"
      ? focus && !focus.isTextField
        ? { role: focus.role, name: focus.name }
        : undefined
      : targetOf(command, before)?.element;
  if (!target || !target.name.trim()) return false;
  const count = (frame: ObserveFrame) =>
    frame.elements.filter((item) => item.role === target.role && item.name === target.name).length;
  const had = count(before);
  if (had === 0 || count(look) >= had) return false;
  // A closed confirm sheet takes its Delete with it, whatever was pressed: when a way out
  // ("Cancel", "Don't Delete", "Keep") left too, the item may still be there.
  const wayOut = (item: { role: string; name: string }) =>
    /^(?:cancel|don[’']?t\b.*|no|keep\b.*|not now|dismiss|close)$/i.test(item.name.trim());
  const outs = (frame: ObserveFrame) =>
    frame.elements.filter((item) => wayOut(item)).map((item) => `${item.role} ${item.name}`);
  const left = outs(look);
  return outs(before).every((out) => left.includes(out));
}

const DRAWS_ITSELF =
  "This app draws its own controls: type never works here. Use its menus with clicks, and press for single keys and digits.";
/** What the planner is told after a step that showed nothing. */
const NOTHING_SHOWN =
  "The last step showed no visible change. Check this screenshot: if it did not work, try another way once.";
/** The same when presses after it did show something. */
const PRESS_SHOWED_NOTHING =
  "One of the last presses showed no visible change. Check this screenshot: do only what is still missing.";
const NOTHING_TYPED =
  "The typing showed no visible change. Check the field in this screenshot first: type again only if it is empty.";
/** Changes elsewhere on screen that a late look at one step's target reads past. */
const MAX_LATE_CHANGES = 24;
/** How often one request may look again after a press nobody could judge. */
const MAX_UNSURE = 2;
const UNSURE_FEEDBACK =
  "Nothing was pressed: another control may take that click. Look again, then press the control itself by its number, or use the keyboard.";
/** How often one request may be sent back to look at what stayed unconfirmed. */
const MAX_DONE_CHECKS = 2;
/** Planner words the person may hear while a step is unconfirmed: told as a sight, not a success. */
const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
export const seenText = (seen: string) =>
  `On screen I see: ${sentence(seen)} I couldn't confirm every step.`;
/** Why the planner gave up, while a step before it is still unconfirmed. */
export const stoppedText = (why: string) => `I stopped before finishing: ${sentence(why)}`;
const doneCheck = (steps: readonly string[]) =>
  `Not confirmed on this Mac: ${steps.join("; ")}. Look at this new screenshot. Write done "what you see that proves it" only if it shows the whole request done. Otherwise do what is missing. Never guess.`;

/** Helper errors that answer an act before anything was posted. */
const NOT_POSTED_ERRORS: ReadonlySet<HelperError> = new Set([
  "bad_request",
  "guide_mode",
  "stale_observation",
  "unknown_observation",
]);
const NOT_POSTED_OUTCOMES: ReadonlySet<ActOutcome> = new Set(["refused", "stale_target"]);

/**
 * Helper refusals that end the request instead of a new plan: the helper's own safety rules said
 * no (a control nobody judged, a target it could not prove, a credential field), or the screen
 * changed between the steps of one gesture. Another plan on the same screen would only look for a
 * way around the refusal. `person_input` is not here: the next turn looks again, and the helper
 * still needs a new frame and 1.5 s of quiet before any act.
 */
const FINAL_REFUSALS: ReadonlySet<string> = new Set([
  "key_tap_blind",
  "layout_windows",
  "layout_not_running",
  "no_window",
  "not_resizable",
  "in_full_screen",
  "at_largest",
  "at_smallest",
  "nothing_to_restore",
  "restore_changed",
  "unjudged_control",
  "unknown_target",
  "credential_field",
  "credential_paste",
  "cancelled",
  "target_changed",
  "changed_between_steps",
  "event_failed",
]);

/**
 * What the person hears when the helper's refusal ends the request. `app` is the front app of the
 * look the step was bound to: a window line names it, so "this window" is never a guess.
 */
export function finalRefusalText(reason: string, app?: string): string {
  const name = app === undefined ? "" : spokenName(app);
  const window = name ? `the ${name} window` : "this window";
  const Window = name ? `The ${name} window` : "This window";
  switch (reason) {
    case "key_tap_blind":
      return notDoneText("key_tap_blind");
    case "layout_windows":
      return "Keep one resizable window per app fully on this display. Bring one of them to the front and try again.";
    case "layout_not_running":
      return "One of those apps is not running any more, so I moved nothing.";
    case "no_window":
      return name
        ? `I couldn't find a ${name} window in front to resize. Try opening the app by name.`
        : "I couldn't find a window in front to resize. Try opening the app by name.";
    case "not_resizable":
      return `${Window} cannot change size.`;
    case "in_full_screen":
      return `${Window} is in full screen. Say exit full screen first.`;
    case "at_largest":
      // The one question for a request that is truly unclear; nothing changed.
      return "Full screen, or fill the screen and keep the menu bar?";
    case "at_smallest":
      return `${Window} is as small as I can make it.`;
    case "nothing_to_restore":
      return `I haven't resized ${window}, so there is nothing to put back.`;
    case "restore_changed":
      return `${Window} changed since I resized it, so I left it as it is.`;
    case "credential_field":
    case "credential_paste":
      return "That is a password or card field, so I stopped. Type it yourself.";
    case "unjudged_control":
    case "unknown_target":
      return "I couldn't be sure what that step would press, so I stopped.";
    default:
      return "The screen changed while I was acting, so I stopped. Check it and ask again.";
  }
}

/**
 * Steps that are the person's own (t83, section 7): a check that a person is here, and a
 * signature. Persi never does them, and says so in one line instead of a new plan.
 */
const YOURS_TEXT: Readonly<Record<string, string>> = {
  human_check: "This one is yours. It checks that a person is here.",
  signature_field: "This one is yours. A signature has to come from you.",
};
const yours = (reason: string | undefined): string | null =>
  reason !== undefined && Object.hasOwn(YOURS_TEXT, reason) ? YOURS_TEXT[reason]! : null;

/** Window reasons where the helper found the window as asked and wrote nothing. */
const WINDOW_UNCHANGED: ReadonlySet<string> = new Set([
  "already_full",
  "already_filled",
  "not_full",
]);

/** What a finished window step adds when it needed no change or changed in another way. */
function windowDoneText(reason: string, action: WindowAction): string | null {
  switch (reason) {
    case "already_full":
      return "It is already full screen.";
    case "already_filled":
      // Full screen ends here only when the app has none.
      return action === "full"
        ? "This app has no full screen, and the window already fills the screen."
        : "It already fills the screen. Say full screen to hide the menu bar.";
    case "filled_instead":
      return "This app has no full screen, so I filled the screen.";
    case "not_full":
      return "It is not in full screen.";
    default:
      return null;
  }
}

const WINDOW_DONE_IN: Readonly<Record<WindowAction, string>> = {
  full: "put the {app} window in full screen",
  fill: "made the {app} window fill the screen",
  bigger: "made the {app} window bigger",
  smaller: "made the {app} window smaller",
  restore: "put the {app} window back",
  exit: "took the {app} window out of full screen",
};

/** What the person hears for a window step on the app brought forward from behind Persi. */
export function yieldedWindowText(
  app: string,
  action: WindowAction,
  rule: "refuse" | "act" = "refuse",
) {
  const name = spokenName(app) || "Another app";
  return rule === "refuse"
    ? `Persi Jarvis doesn't change Persi's own window. ${name} is in front now. Ask again to change its window.`
    : `Persi was in front, so I ${WINDOW_DONE_IN[action].replace("{app}", name)}.`;
}

const WINDOW_PREVIEW: Readonly<Record<WindowAction, string>> = {
  full: "make this window full screen",
  fill: "fill the screen",
  bigger: "make this window bigger",
  smaller: "make this window smaller",
  restore: "put this window back",
  exit: "leave full screen",
};

/** Whether an act's answer proves that no input was posted. No answer proves nothing. */
function provenNotPosted(
  reply: { readonly error: HelperError } | { readonly outcome: ActOutcome } | null,
): boolean {
  if (!reply) return false;
  return "error" in reply
    ? NOT_POSTED_ERRORS.has(reply.error)
    : NOT_POSTED_OUTCOMES.has(reply.outcome) &&
        // The first click of a double click went in before the target changed.
        !("reason" in reply && reply.reason === "one_click");
}

/** Keys or text that land wherever keyboard focus is. */
function isKeyed(command: AgentCommand): boolean {
  return command.verb === "type" || command.verb === "press";
}

// A key, text at the current focus or a window resize uses no control IDs or hit targets.
// The preflight has no screen. Only the match on the real observation can dispatch a step.
const preflightFrame = { width: 1, height: 1 };
function needsOnlyFocus(match: InstantMatch | null): boolean {
  return (
    !!match?.lines.length &&
    match.lines.every((line) => {
      const parsed = parseCommandLine(line, preflightFrame);
      return (
        parsed.kind === "command" && (isKeyed(parsed.command) || parsed.command.verb === "window")
      );
    })
  );
}

/** Where a pointer action lands, or null for keys, typing into focus and opening an app. */
function targetOf(command: AgentCommand, obs: TurnLook) {
  if (obs.op === "facts") return null;
  switch (command.verb) {
    case "move":
    case "click":
    case "scroll": {
      const element = elementAt(obs.elements, command.x, command.y);
      // The smallest element names the spot; any control around it may handle the click (C1).
      const reachable = reachableElements(obs.elements, command.x, command.y, element, "around");
      return { point: { x: command.x, y: command.y }, element, reachable };
    }
    case "pressElement":
    case "typeElement":
    case "focusElement": {
      const element = obs.elements.find((item) => item.n === command.n);
      if (!element) return null;
      const point = centre(element, obs.frame);
      // A press may fall back to a click at the centre: whatever is there, inside or around, is
      // reached. Focusing or typing into a field may click it: only what is inside counts (C1).
      const reachable = reachableElements(
        obs.elements,
        point.x,
        point.y,
        element,
        command.verb === "pressElement" ? "around" : "within",
      );
      return { point, element, reachable };
    }
    case "drag": {
      // A drag is judged as a click on its start (t83, 5.1): the flight goes there too.
      const element = elementAt(obs.elements, command.x1, command.y1);
      const reachable = reachableElements(obs.elements, command.x1, command.y1, element, "around");
      return { point: { x: command.x1, y: command.y1 }, element, reachable };
    }
    case "draw": {
      // The flight goes to the drawing's first point; the box is judged as a whole elsewhere.
      const first = command.strokes[0]?.[0];
      if (!first) return null;
      const element = elementAt(obs.elements, first.x, first.y);
      return { point: { x: first.x, y: first.y }, element, reachable: [] };
    }
    default:
      return null;
  }
}

/**
 * What one step of a request came to (H10). Only `proven` is a success; `unproven` becomes
 * `proven` when the screen is seen to change after it. The others never change.
 */
/**
 * `missed`: the target or the screen moved first, so nothing was posted and the planner looks again.
 * `quiet`: a step that can do no harm showed nothing. `unseen`: any other step that ran without
 * asking and showed nothing, so it may have worked. Only proof of that very step settles these.
 */
type StepResult =
  | "unproven"
  | "proven"
  | "refused"
  | "failed"
  | "missed"
  | "unknown"
  | "quiet"
  | "unseen";

/** What a step does, whichever verb says it: a click on a button and a press of it are one deed. */
interface Deed {
  readonly app: string;
  readonly window: number | null;
  readonly kind: "activate" | "type" | "launch" | "app" | "other";
  readonly what: string | null;
  readonly at: { readonly x: number; readonly y: number } | null;
  /** The field it chooses or types into, or the cell. */
  readonly field: string | null;
  /** No other field on that screen has the same role and name. */
  readonly sole: boolean;
  /** Nothing else on that screen has the target's role and name. */
  readonly alone: boolean;
  /** For the planner: the step in words, by the name it had then. */
  readonly words: string;
}

const NO_DEED: Deed = {
  app: "",
  window: null,
  kind: "other",
  what: null,
  at: null,
  field: null,
  sole: false,
  alone: false,
  words: "",
};

/** A step with an open question, and what a later look needs to settle it. */
interface OpenStep {
  readonly deed: Deed | null;
  readonly turn: Turn;
  /** Null for a step that never ran: no later look can prove it. */
  readonly command: AgentCommand | null;
  readonly after: number;
  readonly aim: WaitAim;
  readonly flow: KeyFlow | null;
  /** The person was asked about it, so no answer of the planner settles it. */
  readonly asked: boolean;
  /** The app a launch was handed to, when the helper knows it. */
  readonly opened?: Pick<ObserveFrame["app"], "pid" | "bundleId"> | undefined;
  /** Only the first click of a double click went in. */
  readonly partial?: boolean;
}

/** `field`: what a typing step writes into, by `fieldKey` or by its cell. */
function deedOf(command: AgentCommand, obs: TurnLook, field: string | null = null): Deed {
  const target = targetOf(command, obs);
  const element = target?.element ?? null;
  const what = element ? `${element.role} ${element.name}` : null;
  const name = element?.name.trim() ? `"${ONE_LINE(element.name, 60)}"` : "a control";
  const into = field ?? (element && TEXT_ROLE.test(element.role) ? fieldKey(element) : null);
  const deed = (kind: Deed["kind"], of: string | null, words: string): Deed => ({
    app: obs.op === "facts" ? "" : obs.app.bundleId,
    window: obs.op === "facts" ? null : (obs.window?.id ?? null),
    kind,
    what: of,
    at: kind === "activate" || command.verb === "typeElement" ? (target?.point ?? null) : null,
    field: into,
    // A field the picture does not list, or one without a name, may be any of several.
    sole:
      into !== null &&
      (into.startsWith("cell ") ||
        (/ \S/.test(into) &&
          obs.elements.filter((other) => fieldKey(other) === into).length === 1)),
    alone:
      !!element?.name.trim() &&
      obs.elements.filter((other) => other.role === element.role && other.name === element.name)
        .length === 1,
    words,
  });
  switch (command.verb) {
    case "click":
    case "pressElement":
      return deed("activate", what, `press ${name}`);
    case "type":
    case "typeElement":
      return deed("type", command.text, `type "${ONE_LINE(command.text, 60)}"`);
    case "press":
      // These press whatever has the keyboard, so they can repeat any button.
      return deed(
        command.keys.some((key) => key === "return" || key === "enter" || key === "space")
          ? "activate"
          : "other",
        command.keys.some((key) => key === "return" || key === "enter" || key === "space")
          ? null
          : JSON.stringify(command),
        `press ${command.keys.join("+")}`,
      );
    case "focusElement":
      return deed("other", `focus ${what ?? command.n}`, `focus ${name}`);
    case "visit":
    case "openFolder":
    case "openFile":
      return deed("launch", JSON.stringify(command), "open it");
    case "open":
      return deed("app", command.name.toLowerCase(), `open "${ONE_LINE(command.name, 60)}"`);
    default:
      return deed("other", JSON.stringify(command), command.verb);
  }
}

/**
 * Whether an uncertain step is of a kind a request may go on after. Never text, a key that
 * presses whatever has the keyboard, a page, a file, a window or a drag, and never one that was cut
 * short or whose key or button may still be down.
 */
function mayGoOnAfter(command: AgentCommand, reason: string | undefined): boolean {
  if (reason === "cancelled" || reason === "release_failed") return false;
  switch (command.verb) {
    case "click":
    case "pressElement":
    case "focusElement":
    case "move":
    case "scroll":
    case "open":
      return true;
    case "press":
      return (
        command.then === undefined &&
        // A paste is text too.
        !command.keys.some((key) => ["return", "enter", "space", "v"].includes(key))
      );
    default:
      return false;
  }
}

/** The app a launch names, "" when it names none, or undefined for any other step. */
function launchedApp(command: AgentCommand): string | undefined {
  switch (command.verb) {
    case "open":
      return command.name;
    case "openFolder":
    case "openFile":
    case "visit":
      return command.app ?? "";
    default:
      return undefined;
  }
}

/** Looks again at an app that is still changing its window or editor, and the time between them. */
const SETTLE_LOOKS = 3;
const SETTLE_LOOK_MS = 120;

/** Two points this close, in screenshot pixels, are the same button. */
const SAME_SPOT = 24;
/** How far a small box, such as a passenger picker, reaches from its button. */
const NEAR_BOX = 350;
const nearTo = (
  obs: Pick<ObserveFrame, "elements">,
  point: { readonly x: number; readonly y: number },
): SafetyTarget[] =>
  obs.elements
    .filter(
      (near) =>
        Math.hypot(near.x + near.w / 2 - point.x, near.y + near.h / 2 - point.y) <= NEAR_BOX,
    )
    .map(({ role, name }) => ({ role, name }));

/**
 * Whether a step may repeat an earlier one: the doubt that makes the person decide. A renamed
 * button in the same spot counts, and so does a key that presses whatever has the keyboard.
 */
function mayRepeat(a: Deed, b: Deed): boolean {
  if (a.kind !== b.kind) return false;
  // Where a page or file opens does not depend on the app that was in front when it was asked for.
  if (a.kind === "launch") return a.what === b.what;
  if (a.app !== b.app) return false;
  if (a.kind === "type")
    return a.what === b.what && (a.field === null || b.field === null || a.field === b.field);
  if (a.kind !== "activate") return a.what === b.what;
  if (a.at === null || b.at === null) return true;
  return (a.what !== null && a.what === b.what) || sameSpot(a, b);
}

const sameSpot = (a: Deed, b: Deed) =>
  a.at !== null &&
  b.at !== null &&
  Math.abs(a.at.x - b.at.x) <= SAME_SPOT &&
  Math.abs(a.at.y - b.at.y) <= SAME_SPOT;

/**
 * Whether `done`, which was seen to work, is what `open` was meant to do: the same action on the
 * same control of the same window. Unlike `mayRepeat`, any doubt is a no: a key that names no
 * control proves nothing but itself.
 */
function samePurpose(open: Deed, done: Deed): boolean {
  // An app that was seen to open is open, whatever was in front when it was asked for.
  if (open.kind === "app") return done.kind === "app" && open.what === done.what;
  if (open.app !== done.app || open.window !== done.window) return false;
  // Two fields of the same name are told apart only by where they are.
  const sameField =
    open.field !== null &&
    open.field === done.field &&
    ((open.sole && done.sole) || sameSpot(open, done));
  // Text seen in a field also shows that the field was chosen.
  if (done.kind === "type" && open.kind !== "type") return sameField;
  if (open.kind !== done.kind || open.what === null || open.what !== done.what) return false;
  if (open.kind === "type") return sameField;
  if (open.kind === "activate") return (open.alone && done.alone) || sameSpot(open, done);
  return open.kind === "other";
}

/** Text that went into the field the step before it was on, with nothing in between. */
const intoSame = (open: Deed, done: Deed) =>
  done.kind === "type" &&
  open.app === done.app &&
  open.window === done.window &&
  open.field !== null &&
  open.field === done.field;

/** An open that found nothing here, not even a close name. */
const isUnmatched = (
  plan: OpenPlan,
): plan is Extract<OpenPlan, { kind: "ask" }> & { readonly unmatched: true } =>
  plan.kind === "ask" && plan.unmatched === true;

/** A typed command built on this Mac, as a parsed line: no text ever parses to it. */
function openLine(step: {
  readonly command: AgentCommand;
  readonly canonical: string;
}): Extract<ParsedLine, { kind: "command" }> {
  return {
    kind: "command",
    command: step.command,
    canonical: step.canonical,
    written: step.canonical,
    line: step.canonical,
  };
}

/** A command this Mac made from a `handwrite` or `place` line, as a parsed line. */
function madeLine(
  command: AgentCommand,
  canonical: string,
): Extract<ParsedLine, { kind: "command" }> {
  return { kind: "command", command, canonical, written: canonical, line: canonical };
}

/**
 * The line the risk check is asked about, or null when no line it accepts names the step. A made
 * line (a part of handwriting) is named by its own command. A drawing whose points run past the
 * check's line limit (a long curve) is named by its kind, size and place instead; any other step
 * past the limit gets no line, so it has no score and a step the score counts for asks.
 */
export function decideLine(
  line: Extract<ParsedLine, { kind: "command" }>,
  scored?: string,
): string | null {
  if (scored !== undefined) return isDecideCommandLine(scored) ? scored : null;
  if (isDecideCommandLine(line.canonical)) return line.canonical;
  const own = formatCommand(line.command);
  if (isDecideCommandLine(own)) return own;
  if (line.command.verb !== "draw") return null;
  const points = line.command.strokes.flat();
  if (points.length === 0) return null;
  let [x, y, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of points) {
    x = Math.min(x, p.x);
    y = Math.min(y, p.y);
    right = Math.max(right, p.x);
    bottom = Math.max(bottom, p.y);
  }
  const summary = [
    `draw ${line.command.source === "handwrite" ? "handwriting" : "path"}`,
    `of ${line.command.strokes.length} strokes and ${points.length} points`,
    `inside ${x} ${y} ${right - x} ${bottom - y}`,
    `speed ${line.command.speed}`,
  ].join(" ");
  return isDecideCommandLine(summary) ? summary : null;
}

/** Why a request ended, from its outcome, when nothing more precise was recorded. */
/** Screen states a look may name. Never one that tells which app was in front (`denied_app`). */
const MISSED_STATES: ReadonlySet<string> = new Set(["no_display", "secure_input", "locked"]);

/** Why a look brought no picture, as a code: a helper that says no cause, or never answered, too. */
function missedPicture(
  reply:
    | { readonly error: string }
    | { readonly withheld: string; readonly cause?: string }
    | object
    | null,
): string | undefined {
  if (!reply) return "no_answer";
  if ("error" in reply)
    return reply.error === "stopped" || reply.error === "cancelled" ? undefined : reply.error;
  if (!("withheld" in reply)) return undefined;
  if (reply.withheld === "no_frame")
    return "cause" in reply && reply.cause ? reply.cause : "unknown";
  return MISSED_STATES.has(reply.withheld) ? reply.withheld : undefined;
}

function endReason(outcome: ActionOutcome, task: { readonly withheld?: unknown }): EndReason {
  switch (outcome) {
    case "simulated":
      return "done";
    case "refused":
      return task.withheld ? "withheld" : "refused";
    case "budget":
      // Turns and time record their own reason; what is left is the spending cap.
      return "spend_limit";
    default:
      return outcome;
  }
}

/** An untrusted name, cleaned and quoted, for feedback the planner reads as data. */
const quoteName = (name: string) => JSON.stringify(spokenName(name));

interface Flight {
  readonly reply: ReplyFor<"fly"> | null;
  readonly flewAt: number;
  readonly landedAt: number;
}

/** Half the side of the patch watched around an acted point with no element (fix 1). */
const AIM_HALF = 48;

type WaitAim = {
  readonly obs?: string;
  readonly region?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly element?: number;
};

/** What a recheck reads: the app, window, focus and pointer now, and the look id to bind to. */
type ScreenFacts = Pick<ObserveFrame, "obs" | "t" | "cursor" | "app" | "window" | "focused">;

/** The opaque key of the front app and window, for the progress rule. */
/** t98: which way a scroll goes, by axis and sign: 1 or -1 down or up, 2 or -2 right or left. */
const scrollWay = (command: { readonly dx: number; readonly dy: number }): number =>
  command.dy !== 0 ? Math.sign(command.dy) : 2 * Math.sign(command.dx);

/**
 * t98: two scroll lines in a row at the same point and the same way, as one scroll of both
 * distances (capped), so "scroll 5 times" is one step with one proof; null when they differ.
 */
export function joinScrolls(first: ParsedLine, next: ParsedLine): ParsedLine | null {
  if (first.kind !== "command" || next.kind !== "command") return null;
  const a = first.command;
  const b = next.command;
  if (a.verb !== "scroll" || b.verb !== "scroll" || a.x !== b.x || a.y !== b.y) return null;
  if ((a.dx !== 0 && a.dy !== 0) || (b.dx !== 0 && b.dy !== 0)) return null;
  if (scrollWay(a) === 0 || scrollWay(a) !== scrollWay(b)) return null;
  const cap = (value: number) =>
    Math.sign(value) * Math.min(LIVE_AGENT_MAX_SCROLL_PX, Math.abs(value));
  const command = { ...a, dx: cap(a.dx + b.dx), dy: cap(a.dy + b.dy) };
  const canonical = formatCommand(command);
  // `written` stays the model's own first line, in its own coordinate space.
  return { ...first, command, canonical, line: canonical };
}

const frontKey = (obs: Pick<ObserveFrame, "app" | "window">) =>
  `${obs.app.bundleId}:${obs.window?.id ?? "none"}`;

/** FNV-1a of a step's description: an opaque key kept in memory, never logged or sent. */
function stepKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Speech cut off at the utterance cap, with nothing after it to finish the sentence. */
export const CAPPED_TEXT = "I only caught part of that. Say it again in shorter parts.";

/** Shown when a repeat or "okay" leaves the running request alone. */
export const STILL_WORKING_TEXT = "Still working on it.";
/** Shown when the same words come again after a step ran: they run once this request ends. */
export const NEXT_TEXT = "I'll do that again next.";
/** Shown when a new request ends the one that ran. */
export const REPLACED_TEXT = "Stopped the last request to do this one.";
/** Shown when words after a stop word are no clear request: they start nothing. */
export const STOPPED_SAY_TEXT = "Stopped. Say what to do next.";
/** The same when nothing was running. */
export const NOT_STARTED_TEXT = "Nothing started. Say what to do next.";
/** Shown when Persi started speaking in the middle of the person's sentence and cut it off. */
export const MISSED_SPEECH_TEXT = "Persi was speaking and missed that. Say it again.";

/** How long a speech fallback note stays on the pill once shown, through the request's states. */
export const SPEECH_NOTE_MS = 4_000;

/** The local model's reasons: the recognizer on this Mac serves the rest of the session. */
const LOCAL_SPEECH_FALLBACK = new Set<LiveAgentSpeechFallbackReason>([
  "model_missing",
  "model_failed",
  "not_built",
]);

const LOCAL_SPEECH_WHY: Partial<Record<LiveAgentSpeechFallbackReason, string>> = {
  model_missing: "The local speech model is not downloaded.",
  model_failed: "The local speech model could not run.",
  not_built: "This version of Persi cannot run the local speech model.",
};

/**
 * The pill's note when the chosen speech backend could not serve. Shown, never spoken. Without
 * Speech Recognition the recognizer on this Mac cannot take over, so the note asks for it instead.
 */
export function speechFallbackText(
  reason: LiveAgentSpeechFallbackReason,
  appleSpeech = true,
  platform: LiveAgentPlatform = "macos",
): string {
  const why = LOCAL_SPEECH_WHY[reason];
  // A PC has no recognizer to take over (design 10): it says so and asks for typing.
  if (platform === "windows") {
    if (why) return `${why} Type your request instead.`;
    return reason === "no_key"
      ? "OpenAI speech has no key. Nothing was run. Type your request instead."
      : "OpenAI speech did not answer. Nothing was run. Say it again or type it.";
  }
  if (why)
    return `${why} ${appleSpeech ? "Using speech recognition on this Mac." : "Allow Speech Recognition or type."}`;
  // Without Speech Recognition, the recognizer on this Mac did not hear this request either.
  if (!appleSpeech)
    return reason === "no_key"
      ? "OpenAI speech has no key, and Speech Recognition is off. Nothing was run. Allow it or type."
      : "OpenAI speech did not answer, and Speech Recognition is off. Nothing was run. Say it again.";
  if (reason === "lost") return "OpenAI speech did not answer. Nothing was run. Say it again.";
  return reason === "no_key"
    ? "OpenAI speech has no key. This request used speech recognition on this Mac."
    : "OpenAI speech did not answer. This request used speech recognition on this Mac.";
}

export class LiveAgentLoop {
  readonly #deps: LoopDeps;
  readonly #platform: LiveAgentPlatform;
  readonly #share: LiveAgentShare | undefined;
  readonly #voice: VoiceIntent;
  #generation = 0;
  #release: Promise<boolean> | null = null;
  /** Numbers each act request; the helper refuses an act id it already posted. */
  #actSeq = 0;
  /** Keeps ids from two loops on one helper apart. */
  readonly #actPrefix = NodeCrypto.randomBytes(6).toString("base64url");
  #task: Task | null = null;
  #turnAbort: AbortController | null = null;
  #mode: LiveAgentMode;
  /** The mode the person last picked in the panel; `#mode` follows once a grant allows it. */
  #requested: LiveAgentMode;
  #paused = false;
  #closed = false;
  #cancelTick: (() => void) | null = null;
  #lastScroll: { dy: number; atMs: number; view: StepView } | undefined;
  /** When a window step was last proven, so "put it back" right after it means that window. */
  #lastWindowAt: number | undefined;
  /** When font help or a font change ran in this session, grounding bare "make it bigger" follow-ups. */
  #lastFontQuestionAt: number | undefined;
  /**
   * The last risk check asked for. The service runs one check per session at a time (H7) and
   * answers a second one with nothing, so checks are asked one after another, never together.
   */
  #decideLanes: Promise<unknown>[] = Array.from({ length: DECIDE_LANES }, () => Promise.resolve());
  #decideNext = 0;
  /** When the speech of the final being handled ended, if the helper said; read by its request. */
  #finalAudioEnd: number | null = null;
  #voiceMs: ((requestAt: number) => TimingRow["voiceMs"]) | undefined;
  /** The final being handled ended at the utterance cap, mid-speech. */
  #finalCapped = false;
  /** The backend id the final being handled came from, if the helper said. */
  #finalSpeech: string | undefined;
  /** Cloud speech moments of the final being handled, if the helper said. */
  #finalSpeechMs: TimingRow["speechMs"];
  /** A speech fallback note for the pill's unlabeled states. */
  #speechNote: string | null = null;
  /** Generation of an open approval card: speech while it stands starts nothing (M3-07). */
  #confirmGen: number | null = null;
  /** Highest utterance started while an approval card was open; its later chunks never overtake. */
  #confirmHeard = 0;
  /** When the note leaves the pill; null until it is first shown. */
  #speechNoteUntil: number | null = null;
  /** The local model's fallback note was given; it lasts the session, so it is never repeated. */
  #localSpeechNoted = false;
  /** What an utterance's plans already used, so a revised plan never starts its budget again. */
  #spent: { utterance: number; startedAt: number; turns: number } | null = null;
  readonly #handoffs = new Set<() => void>();
  /** The assistant's question last said: the next request of new words may answer it. */
  #assistantAsk: AssistantAsk | null = null;
  /**
   * A plan on partial speech that could not go on (no frame, a broken answer): dropped without a
   * word, and run again from the start when its final promotes it (H-10).
   */
  #retry: { readonly utterance: number; readonly revision: number } | null = null;
  /** The Guide lesson so far, and the step last shown; "repeat" and "back" move over it. */
  #lesson: LessonStep[] = [];
  #lessonAt = -1;
  /** Requests that ended in this panel session, oldest first; memory only, never written. */
  readonly #recent: LiveAgentRecentRequest[] = [];
  /**
   * The person's words of the request just before, whatever ran it (a local open too). A protected
   * app's "try again" counts only that request, never an older one `#recent` kept.
   */
  #lastSaid = "";
  /** When the newest utterance was first heard. */
  #opened: { readonly utterance: number; readonly at: number; warmPending: boolean } | null = null;
  /**
   * A plan on partial speech that was not started because a request runs or the words are settled
   * on this Mac: the final decides, and the running request goes on if the speech is dropped.
   */
  #parked: { readonly utterance: number; readonly revision: number } | null = null;
  /** The utterance of the last spoken stop, and whether it ended a request. */
  #stopped: { readonly utterance: number; readonly task: boolean } | null = null;
  /** Same words said again after a step ran: they run one by one once the request ends. */
  #next: readonly {
    readonly text: string;
    readonly utterance: number;
    readonly audioEndAt: number | null;
  }[] = [];
  /** Since when the open speech takes the running request back. */
  #refusal: { readonly utterance: number; readonly at: number } | null = null;
  /** Until when other open speech holds the next effect. */
  #spokenOver: { readonly utterance: number; readonly until: number } | null = null;
  /** The end of what was said aloud, to tell an echo of it from the person. */
  #aloud = "";
  /** Steps waiting to hear whether new speech finishes their request. */
  readonly #speechWaiters = new Set<() => void>();
  /** What the helper offers; capability-gated requests are sent only with it. */
  readonly #capabilities: ReadonlySet<LiveAgentCapability>;
  /** The line a made command is shown as in the history, with its part number. */
  readonly #shownAs = new WeakMap<
    ParsedLine,
    { readonly line: ParsedLine; readonly part: number; readonly of: number }
  >();
  /** The helper's app index for this session, refreshed with `since` on each lookup. */
  #apps: { readonly generation: number; readonly entries: readonly AppEntry[] } | null = null;
  /** Persi's projects, asked again after `PROJECTS_TTL_MS`. */
  #projects: { readonly at: number; readonly list: readonly LiveAgentProject[] } | null = null;
  /** The question last asked about a tie of names; only the next request may answer it. */
  #choice: PendingChoice | null = null;
  /** The question last asked about which tests to run; only the next request may answer it. */
  #testsAsk: TestsAsk | null = null;
  /** Test routines started; a routine overtaken by a newer one leaves the switch to it. */
  #testsRuns = 0;
  /** The question last asked about two windows for a follow-up; only the next request answers. */
  #targetChoice: TargetChoice | null = null;
  #windowChoice: WindowQuestion | ExpiredWindow | null = null;
  #cancelWindowExpiry: (() => void) | null = null;
  /** The helper said the microphone sends no sound (fix 11). */
  #micSilent = false;
  /** The state this loop last showed on the pill. */
  #shown: LiveAgentState = "idle";

  constructor(
    deps: LoopDeps,
    mode: LiveAgentMode,
    voice = new VoiceIntent(),
    requested: LiveAgentMode = mode,
  ) {
    this.#deps = deps;
    this.#platform = deps.platform ?? "macos";
    this.#share = deps.grants.grant?.share;
    this.#mode = mode;
    this.#requested = requested;
    this.#voice = voice;
    const capabilities = new Set(deps.capabilities ?? []);
    // App and folder resolution inspect other applications, even for a failed lookup.
    if (this.#share?.kind !== "screen") {
      capabilities.delete("place");
      capabilities.delete("apps");
      capabilities.delete("openContext");
      capabilities.delete("folders");
      capabilities.delete("files");
    }
    this.#capabilities = capabilities;
  }

  #scopeCurrent(): boolean {
    const grant = this.#deps.grants.grant;
    return !!grant && !!this.#share && sameLiveAgentShare(this.#share, grant.share, this.#platform);
  }

  #inScope(bundleId: string): boolean {
    return (
      this.#scopeCurrent() &&
      (this.#share?.kind === "screen" ||
        this.#share?.bundleId.toLowerCase() === bundleId.toLowerCase())
    );
  }

  /**
   * Why a look or step ended outside the one shared app, or null. Any app in front but that one
   * and Persi is `other_app`, a protected app too: what is protected is not told apart there.
   */
  #outsideReason(reason: string | undefined): "other_app" | "shared_app_away" | null {
    if (reason === "other_app" || reason === "shared_app_away") return reason;
    return reason === "denied_app" && this.#share?.kind === "app" ? "other_app" : null;
  }

  async #outside(task: Task, gen: number, reason: WithheldReason = "other_app"): Promise<void> {
    if (this.#stale(gen) || task.finished || this.#dropSpeculative(task)) return;
    const why = this.#outsideReason(reason) ?? reason;
    task.withheld = why;
    task.steps.push("refused");
    await this.#say("exact", withheldText(why, this.#share, this.#platform), gen).catch(() => null);
    if (!this.#stale(gen)) this.#finish(task, "refused");
  }

  #can(capability: LiveAgentCapability): boolean {
    return this.#capabilities.has(capability);
  }

  get generation(): number {
    return this.#generation;
  }

  get mode(): LiveAgentMode {
    return this.#mode;
  }

  get busy(): boolean {
    return this.#task !== null;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** The mode the loop plans in: at most what the current grant and the person's choice allow. */
  setMode(mode: LiveAgentMode): void {
    if (mode === this.#mode) return;
    this.#lesson = [];
    this.#lessonAt = -1;
    // A task planned in one mode never runs its queued lines under another (C-02): a Guide or
    // Dry-run plan that became Act mid-turn would post real input its risk check never scored.
    if (this.#task) this.#stopTask();
    this.#expireWindow();
    // A tie asked in one mode is never answered in another: a protected app it holds was checked
    // only for the mode it was asked in.
    this.#choice = null;
    this.#mode = mode;
  }

  /** The session ended: nothing more runs, and no answer is spoken. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#expireWindow();
    this.#windowChoice = null;
    this.#cancelTick?.();
    for (const cancel of this.#handoffs) cancel();
    this.#handoffs.clear();
    this.#assistantAsk = null;
    this.#invalidate(false);
    const task = this.#task;
    if (task) this.#finish(task, "stopped");
  }

  // ---------------------------------------------------------------------------------------------
  // Events from the helper

  /**
   * A speech note from the session (GPT-Live fell back, or one request's words came from this
   * Mac): shown on the pill like a helper's fallback note, never spoken.
   */
  speechNote(text: string): void {
    if (this.#closed) return;
    this.#speechNote = text;
    this.#speechNoteUntil = null;
    if (!this.#task) this.#state(this.#shown);
  }

  handle(event: HelperEvent): void {
    if (this.#closed) return;
    try {
      this.#handle(event);
    } finally {
      // A step held for new speech looks again at whether it is still open.
      this.#wakeSpeech();
      // A repeat held for the same reason starts once the speech is over and ran nothing.
      this.#runNext();
    }
  }

  #confirmOpen(): boolean {
    return this.#confirmGen !== null && this.#confirmGen === this.#generation;
  }

  #handle(event: HelperEvent): void {
    const now = this.#deps.now();
    switch (event.event) {
      case "partial": {
        if (stopPhrase(event.text) === null) {
          if (this.#confirmOpen()) {
            this.#confirmHeard = Math.max(this.#confirmHeard, event.utterance);
            if (event.text.trim()) this.#state("waiting", undefined, CONFIRM_SPEECH_TEXT);
            return;
          }
          if (event.utterance <= this.#confirmHeard) return;
        }
        const before = this.#voice.utterance;
        const actions = this.#voice.onPartial(
          event.utterance,
          event.revision,
          event.text,
          now,
          this.#noIsAnswer(event.text),
        );
        const open = this.#voice.utterance;
        if (open !== null && open !== before)
          this.#opened = { utterance: open, at: now, warmPending: true };
        // A warm-up counts as a plan turn. Wait while the words match a local request
        // or a possible mic check, even if a later revision becomes a screen request.
        if (
          open === event.utterance &&
          this.#opened?.warmPending &&
          !couldBeMicCheck(this.#voice.heard) &&
          !this.#isLocalJarvisRequest(this.#voice.heard)
        ) {
          this.#opened.warmPending = false;
          if (
            !this.#windowChoice &&
            this.#openAsk(this.#voice.heard) === null &&
            !showBar(this.#voice.heard) &&
            !windowRequest(this.#voice.heard)
          )
            this.#warmPlan();
        }
        this.#heed();
        this.#voiceActions(actions);
        this.#scheduleTick();
        return;
      }
      case "finishDictation": {
        // A move to Finish changes both the cursor and the helper's input epoch. Never promote
        // the earlier view, even if the words stay identical. Keep the real takeover counters.
        const task = this.#task;
        if (task?.speculative && task.bound?.utterance === event.utterance) {
          this.#retry = task.bound;
          this.#invalidate(true);
          this.#discard(task);
        }
        return;
      }
      case "final": {
        if (stopPhrase(event.text) === null && !isSpeedCue(event.text)) {
          if (this.#confirmOpen()) {
            this.#confirmHeard = Math.max(this.#confirmHeard, event.utterance);
            this.#voiceActions(this.#voice.retire());
            if (event.text.trim()) this.#state("waiting", undefined, CONFIRM_SPEECH_TEXT);
            return;
          }
          if (event.utterance <= this.#confirmHeard) {
            this.#voiceActions(this.#voice.retire());
            return;
          }
        }
        this.#finalAudioEnd = event.audioEndMsAgo === undefined ? null : now - event.audioEndMsAgo;
        const elapsed = event.turnStartMsAgo;
        if (elapsed !== undefined) {
          // Anchor the native offsets to final receipt on this process's monotonic clock.
          this.#voiceMs = (requestAt) => ({
            start: 0,
            ...(event.firstSoundMsAgo === undefined
              ? {}
              : { firstSound: Math.max(0, elapsed - event.firstSoundMsAgo) }),
            ...(event.audioEndMsAgo === undefined
              ? {}
              : { lastSound: Math.max(0, elapsed - event.audioEndMsAgo) }),
            ...(event.firstSentMsAgo === undefined
              ? {}
              : { firstSent: Math.max(0, elapsed - event.firstSentMsAgo) }),
            ...(event.firstPartialMsAgo === undefined
              ? {}
              : { firstPartial: Math.max(0, elapsed - event.firstPartialMsAgo) }),
            final: elapsed,
            request: Math.max(0, Math.min(120_000, Math.round(elapsed + requestAt - now))),
          });
        }
        this.#finalCapped = event.end === "cap";
        this.#finalSpeech = event.speech;
        const speechMs = {
          ...(event.firstSentMsAgo === undefined ? {} : { firstSentToFinal: event.firstSentMsAgo }),
          ...(event.firstPartialMsAgo === undefined
            ? {}
            : { firstPartialToFinal: event.firstPartialMsAgo }),
        };
        this.#finalSpeechMs = Object.keys(speechMs).length > 0 ? speechMs : undefined;
        try {
          this.#voiceActions(
            this.#voice.onFinal(
              event.utterance,
              event.revision,
              event.text,
              now,
              this.#noIsAnswer(event.text),
            ),
          );
        } finally {
          this.#finalAudioEnd = null;
          this.#voiceMs = undefined;
          this.#finalCapped = false;
          this.#finalSpeech = undefined;
          this.#finalSpeechMs = undefined;
          // A final that started no new request still shows why its words came from this Mac.
          if (this.#speechNote !== null && this.#speechNoteUntil === null) this.#state(this.#shown);
        }
        return;
      }
      case "speechFallback": {
        // The words still come, from this Mac: the request runs as usual, and the pill says so,
        // never aloud. The helper sends at most one per utterance. The local model does not come
        // back within a session, so its note shows once.
        // A helper that cannot run GPT-Live says so once; the desktop words every other GPT-Live note.
        if (event.from === LIVE_AGENT_LIVE_VOICE_BACKEND) {
          if (this.#localSpeechNoted) return;
          this.#localSpeechNoted = true;
          this.speechNote(voiceFallbackText("not_built"));
          return;
        }
        if (LOCAL_SPEECH_FALLBACK.has(event.reason)) {
          if (this.#localSpeechNoted) return;
          this.#localSpeechNoted = true;
        }
        const note = speechFallbackText(
          event.reason,
          this.#deps.appleSpeech?.() ?? true,
          this.#platform,
        );
        // A model that failed before the first request is told at once, not with that request.
        if (LOCAL_SPEECH_FALLBACK.has(event.reason)) return this.speechNote(note);
        this.#speechNote = note;
        this.#speechNoteUntil = null;
        return;
      }
      case "typed": {
        // A typed request closes any open utterance first; it has no utterance of its own.
        this.#voiceActions(this.#voice.retire());
        // t98: a typed line that opens with a stop word and goes on ("no, d4 instead") is a
        // correction. t101: it always stops the running request first, and only an explicit
        // correction shape then starts a new one; any other words after a stop only stop.
        if (stopPhrase(event.text) !== null && !this.#noIsAnswer(event.text)) {
          const correction = correctionAfterStop(event.text);
          this.#stopTask();
          if (correction === null) return;
        }
        void this.#request(event.text, null, null, null, now);
        return;
      }
      case "speaking":
        this.#voiceActions(this.#voice.onSpeaking(event.on, now));
        return;
      case "mute":
        this.#voiceActions(this.#voice.onMute(event.on));
        return;
      case "mode":
        // Compared with the last choice, not the applied mode: a second change while a new grant
        // is on its way must reach the session too.
        if (event.mode === this.#requested) return;
        this.#requested = event.mode;
        this.#stopTask();
        this.#deps.modeChanged(event.mode);
        return;
      case "takeover":
        this.#takeover();
        return;
      case "idle":
        this.#resume();
        return;
      case "quiet": {
        // Fix 4: the helper heard the first quiet after speech. A plan may start now on the words
        // so far instead of after the stability wait; it still runs nothing before the final.
        // Only for the words it followed, and never inside the deaf window.
        if (event.utterance !== this.#voice.utterance) return;
        this.#heed(true);
        this.#voiceActions(this.#voice.onQuiet(event.utterance, event.revision, now));
        return;
      }
      case "mic":
        // Fix 11: logged with the request; it never ends one.
        this.#micSilent = event.state === "silent";
        if (this.#micSilent && this.#task) this.#task.micSilent = true;
        return;
      case "permissions":
      case "stop":
        // The session owns both: a checklist change or the end of the session.
        return;
    }
  }

  /**
   * t103: the ending for a turn that gave no answer, with its true reason. On the plan the plan
   * check names it (a reached limit until its reset, a sign-out); it never switches the planner.
   */
  async #failureText(result: TurnResult): Promise<string> {
    const code = result.ok ? result.end.code : undefined;
    const provider = this.#deps.grants.grant?.provider;
    const ask = this.#deps.server.planStatus;
    if (provider === "codex-plan" && ask && code !== undefined && PLAN_CHECKED_CODES.has(code)) {
      let cancel = () => {};
      const answer = await Promise.race([
        ask.call(this.#deps.server, false).catch(() => null),
        new Promise<null>((resolve) => {
          cancel = this.#deps.after(PLAN_STATUS_WAIT_MS, () => resolve(null));
        }),
      ]);
      cancel();
      const status = planStatusOf(answer);
      const said = status === null ? null : planFailureText(status);
      if (said !== null) return said;
    }
    return turnFailureText(code, provider);
  }

  #localAnswer(text: string) {
    // @effect-diagnostics-next-line globalDate:off -- A spoken time reads the local wall clock.
    return quickAnswer(text, new Date((this.#deps.wallClock ?? Date.now)()));
  }

  /** New speech on the ChatGPT plan: a thread warms while the person talks, once per utterance. */
  #warmPlan(): void {
    const grant = this.#deps.grants.grant;
    const warm = this.#deps.server.planWarm;
    if (!grant || grant.provider !== "codex-plan" || !warm) return;
    warm.call(this.#deps.server, grant.session).catch(() => undefined);
  }

  /**
   * Final words the follow-up rule settles on this Mac, so a plan on partial speech never acts on
   * them: the words that forget, or an answer to the question about two windows. A plain "open X"
   * never plans on a partial anyway (`VoiceIntent`).
   */
  #followUpWords(text: string, choice: TargetChoice | null): boolean {
    if (FORGET_WORDS.test(text.trim())) return true;
    return (
      this.#mode === "act" &&
      choice !== null &&
      answerTarget(text, choice.options, this.#platform) !== null
    );
  }

  #scheduleTick(): void {
    this.#cancelTick?.();
    this.#cancelTick = this.#deps.after(360, () => {
      this.#cancelTick = null;
      if (this.#closed) return;
      const actions = this.#voice.onTick(this.#deps.now());
      this.#heed();
      this.#voiceActions(actions);
      this.#wakeSpeech();
    });
  }

  #hasRecentFontTopic(): boolean {
    return (
      this.#lastFontQuestionAt !== undefined &&
      this.#deps.now() - this.#lastFontQuestionAt <= 120_000
    );
  }

  #jarvisAssistantIntent(text: string): JarvisAssistantIntent | null {
    const intent = parseJarvisAssistantIntent(text);
    if (!intent) return null;
    // Bare "make it bigger" / "make it smaller" only targets Persi interface font size
    // after a recent font question; otherwise keep existing desktop window-resize handling.
    if (intent.kind === "font_change" && intent.bare && !this.#hasRecentFontTopic()) {
      return null;
    }
    return intent;
  }

  // Any words the shared parser knows wait for the final, a bare "make it bigger" too: whether
  // it means Persi's font is settled then, against the window in front.
  #isLocalJarvisRequest(text: string): boolean {
    return (
      projectRequest(text) !== null ||
      jarvisIntent(text) !== null ||
      parseJarvisAssistantIntent(text) !== null
    );
  }

  /** Words answered on this Mac as they stand: a bare "make it bigger" only after a font question. */
  #answersOnThisMac(text: string): boolean {
    return (
      projectRequest(text) !== null ||
      jarvisIntent(text) !== null ||
      this.#jarvisAssistantIntent(text) !== null
    );
  }

  /** A bare "make it bigger" with no font question before it: Persi's font only when Persi is in front. */
  #bareFontIntent(text: string): JarvisAssistantIntent | null {
    const intent = parseJarvisAssistantIntent(text);
    return intent?.kind === "font_change" && intent.bare ? intent : null;
  }

  #voiceActions(actions: readonly VoiceAction[]): void {
    for (const action of actions) {
      const task = this.#task;
      switch (action.type) {
        case "plan":
          // An answer to the last question ("the second one") is settled on the final words,
          // on this Mac; it never starts a plan on partial speech.
          // Wait for final words before spending a faster tier or interrupting a live task: a
          // plan on partial speech is dropped when its words come to nothing, and the request it
          // ended would not come back.
          if (
            (task && !task.finished && !task.speculative) ||
            // Words to repeat wait for this sentence; its final says whether they still count.
            this.#next.length > 0 ||
            this.#windowChoice !== null ||
            this.#openAsk(action.text) !== null ||
            (this.#can("windowTargets") && windowRequest(action.text) !== null) ||
            this.#isLocalJarvisRequest(action.text) ||
            showBar(action.text) ||
            // Even the first quiet can trigger a screenshot before the final words arrive.
            couldBeMicCheck(action.text) ||
            this.#localAnswer(action.text) !== null ||
            isSpeedCue(action.text) ||
            speedInstruction(action.text) !== null ||
            parallelRequest(action.text) ||
            pendingWatch(action.text)
          ) {
            this.#parked = { utterance: action.utterance, revision: action.revision };
            break;
          }
          if (
            (this.#choice && answerChoice(action.text, this.#choice, this.#platform) !== null) ||
            (this.#testsAsk && answerRunTests(action.text, this.#testsAsk.options) !== null)
          ) {
            // Its final then runs from the start, as after a plan dropped quietly.
            this.#retry = { utterance: action.utterance, revision: action.revision };
            break;
          }
          if (this.#followUpWords(action.text, this.#targetChoice)) {
            // A follow-up is settled on the final words, against the window in front then.
            this.#retry = { utterance: action.utterance, revision: action.revision };
            break;
          }
          void this.#request(
            action.text,
            { utterance: action.utterance, revision: action.revision },
            null,
            action.utterance,
          );
          break;
        case "drop":
          if (
            this.#parked?.utterance === action.utterance &&
            this.#parked.revision === action.revision
          )
            this.#parked = null;
          if (task?.speculative && this.#boundTo(task, action.utterance, action.revision)) {
            // A plan for words that were never final leaves no row.
            this.#invalidate(true);
            this.#discard(task);
            this.#restoreChoice(task);
          }
          break;
        case "promote":
          if (
            task?.speculative &&
            this.#boundTo(task, action.utterance, action.revision) &&
            (this.#finalCapped ||
              this.#localAnswer(action.text) !== null ||
              parallelRequest(action.text) ||
              watchPhotoBooth(action.text) ||
              (this.#can("windowTargets") && windowRequest(action.text) !== null) ||
              this.#isLocalJarvisRequest(action.text) ||
              showBar(action.text) ||
              (task.choice !== null &&
                answerChoice(action.text, task.choice, this.#platform) !== null) ||
              (task.testsAsk !== null &&
                answerRunTests(action.text, task.testsAsk.options) !== null) ||
              this.#followUpWords(action.text, task.targetChoice ?? null))
          ) {
            // The final words answer the question about a tie, or were cut off at the cap: the
            // plan on partial speech is dropped and the final runs from the start, with the
            // question, through the local answer or the cap rule. No planner hears an answer.
            void this.#request(
              action.text,
              null,
              task,
              action.utterance,
              this.#finalAudioEnd,
              this.#carryFor(action.utterance, action.text),
            );
          } else if (task?.speculative && this.#boundTo(task, action.utterance, action.revision)) {
            task.speculative = false;
            task.finalAt = this.#deps.now();
            task.voiceMs = this.#voiceMs?.(task.startedAt);
            task.speech = this.#finalSpeech;
            task.speechMs = this.#finalSpeechMs;
            task.audioEndAt = this.#finalAudioEnd;
            if (task.audioEndAt !== null) task.clocks?.markAt("audioEnd", task.audioEndAt);
            task.clocks?.mark("final");
            task.promoted.resolve();
          } else if (
            this.#parked?.utterance === action.utterance &&
            this.#parked.revision === action.revision
          ) {
            void this.#request(
              action.text,
              null,
              null,
              action.utterance,
              this.#finalAudioEnd,
              this.#carryFor(action.utterance, action.text),
            );
          } else if (
            !task &&
            this.#retry?.utterance === action.utterance &&
            this.#retry.revision === action.revision
          ) {
            // The plan on partial speech was dropped quietly: the final words run from the start.
            void this.#request(
              action.text,
              null,
              null,
              action.utterance,
              this.#finalAudioEnd,
              this.#carryFor(action.utterance, action.text),
            );
          }
          break;
        case "replace": {
          const inherit =
            task && this.#boundTo(task, action.utterance, action.planRevision) ? task : null;
          void this.#request(
            action.text,
            null,
            inherit,
            action.utterance,
            this.#finalAudioEnd,
            this.#carryFor(action.utterance, action.text),
          );
          break;
        }
        case "run":
          void this.#request(
            action.text,
            null,
            null,
            action.utterance,
            this.#finalAudioEnd,
            this.#carryFor(action.utterance, action.text),
          );
          break;
        case "stop":
          this.#stopped = {
            utterance: action.utterance,
            task: task !== null && !task.finished && !task.speculative,
          };
          this.#stopTask();
          if (this.#stopped.task) this.#state("idle", undefined, ENDING_FALLBACK.stopped);
          break;
        case "afterStop": {
          const stopped = this.#stopped?.utterance === action.utterance && this.#stopped.task;
          const text = requestAfterStop(action.text, stopped);
          if (text !== null)
            void this.#request(
              text,
              null,
              null,
              action.utterance,
              this.#finalAudioEnd,
              null,
              action.text,
            );
          else if (!this.#task)
            this.#state("idle", undefined, stopped ? STOPPED_SAY_TEXT : NOT_STARTED_TEXT);
          break;
        }
        case "missed":
          // One word is too little to tell the person from noise; Persi's own words are an echo.
          if (/\S\s+\S/.test(action.text) && !echoesReply(action.text, this.#aloud))
            this.speechNote(MISSED_SPEECH_TEXT);
          break;
      }
    }
  }

  #boundTo(task: Task, utterance: number, revision: number): boolean {
    return task.bound?.utterance === utterance && task.bound.revision === revision;
  }

  /**
   * Whether new speech of `utterance` may finish `task`'s sentence: the task came from speech
   * before it, is still running and started no step yet.
   */
  #joinable(task: Task, utterance: number): boolean {
    return (
      !task.finished &&
      !task.speculative &&
      !task.committed &&
      task.utterance !== null &&
      utterance > task.utterance &&
      task.finalAt !== null
    );
  }

  /** The speech of `utterance` started right after `task`'s final, as after a pause mid-sentence. */
  #soonAfter(task: Task, utterance: number): boolean {
    const opened = this.#opened?.utterance === utterance ? this.#opened.at : this.#deps.now();
    return task.finalAt !== null && opened - task.finalAt <= VOICE_CONTINUE_MS;
  }

  /**
   * Whether `text` finishes `task`: later than a short pause, only words that carry on do, and
   * only while nothing was said or shown for the task.
   */
  #finishes(task: Task, utterance: number, text: string): boolean {
    if (!this.#soonAfter(task, utterance))
      return !task.talked && !task.drew && finishesSentence("", text);
    return task.capped || finishesSentence(task.text, text);
  }

  /** The request whose sentence `text` of `utterance` finishes, or null for a request of its own. */
  #carryFor(utterance: number, text: string): Carry | null {
    const task = this.#task;
    if (!task || !this.#joinable(task, utterance) || !this.#finishes(task, utterance, text))
      return null;
    return { utterance, prefix: task.text, source: task };
  }

  /** New speech is open that may still finish this request's sentence. */
  #speechPending(task: Task): boolean {
    const open = this.#voice.utterance;
    if (open === null || this.#voice.latched || !this.#joinable(task, open)) return false;
    const heard = this.#voice.heard;
    if (heard !== "") return this.#finishes(task, open, heard);
    return this.#soonAfter(task, open) && (task.capped || endsOpen(task.text));
  }

  /** The open speech over this running request, or null: its own words and a stop are none. */
  #speechOver(task: Task): number | null {
    const open = this.#voice.utterance;
    return task.finished || task.speculative || this.#voice.latched || open === task.utterance
      ? null
      : open;
  }

  /**
   * Reads the open speech over a running request. Words that took it back for as long as words must
   * stand still end it here, whatever step it is on. Other words of a sentence hold its next effect
   * from now on. `quiet`: the person paused, so the words stand already.
   */
  #heed(quiet = false): void {
    const task = this.#task;
    const open = task && this.#speechOver(task);
    if (!task || open === null) return;
    const now = this.#deps.now();
    const heard = this.#voice.heard;
    if (takesBack(heard)) {
      if (this.#refusal?.utterance !== open) this.#refusal = { utterance: open, at: now };
      if (!quiet && now - this.#refusal.at < VOICE_STABLE_MS) return;
      this.#stopTask(this.#overtaken(task));
      this.#state("idle", undefined, ENDING_FALLBACK.stopped);
      return;
    }
    this.#refusal = null;
    if (
      this.#spokenOver?.utterance !== open &&
      (quiet || this.#voice.stable(now)) &&
      heard.split(/\s+/).length >= VOICE_MIN_WORDS
    )
      this.#spokenOver = { utterance: open, until: now + SPEECH_OPEN_MS };
  }

  /**
   * Until when open speech holds this request's next effect, or null when none does. Words that
   * take it back hold it with no limit: they end it in a moment (`#heed`).
   */
  #heldUntil(task: Task): number | null {
    const open = this.#speechOver(task);
    if (open === null) return null;
    if (takesBack(this.#voice.heard)) return Infinity;
    const over = this.#spokenOver;
    return over?.utterance === open && over.until > this.#deps.now() ? over.until : null;
  }

  /**
   * Waits while new speech may finish this request's sentence, so a pause never acts on or
   * answers half a sentence, and while other speech holds its next effect (`#heldUntil`). When the
   * speech joins or takes it back, this generation ends; when it is dropped or runs too long, the
   * request goes on and looks again before input.
   */
  async #awaitSpeech(task: Task, gen: number): Promise<void> {
    const joins = this.#deps.now() + SPEECH_HOLD_MS;
    while (!this.#stale(gen) && !task.finished) {
      const until = Math.max(this.#heldUntil(task) ?? 0, this.#speechPending(task) ? joins : 0);
      const left = until - this.#deps.now();
      if (left <= 0) return;
      const wake = Promise.withResolvers<void>();
      this.#speechWaiters.add(wake.resolve);
      const cancel = left < Infinity ? this.#deps.after(left, wake.resolve) : () => undefined;
      await wake.promise;
      cancel();
      this.#speechWaiters.delete(wake.resolve);
    }
  }

  /** The permission right before an effect, with no speech left that holds it. */
  async #cleared(task: Task, gen: number): Promise<boolean> {
    do {
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished || !(await this.#grantOk(task, gen))) return false;
    } while (this.#heldUntil(task) !== null || this.#speechPending(task));
    return true;
  }

  #wakeSpeech(): void {
    const waiters = [...this.#speechWaiters];
    this.#speechWaiters.clear();
    for (const wake of waiters) wake();
  }

  /** The helper left a call unanswered: the running request's row says so. */
  helperLate(): void {
    this.#task?.marks.add("helper_late");
  }

  // ---------------------------------------------------------------------------------------------
  // Generations

  /** Every outstanding callback of the current generation becomes a no-op. */
  #invalidate(cancelHelper: boolean): number {
    this.#generation++;
    this.#wakeSpeech();
    this.#turnAbort?.abort();
    this.#turnAbort = null;
    const task = this.#task;
    // A held line waits on the plan: let it unwind and find its generation gone. A plan that
    // still rests on partial speech keeps holding its next turn's lines.
    if (task) {
      const held = task.promoted;
      if (task.speculative) task.promoted = Promise.withResolvers<void>();
      held.resolve();
    }
    if (cancelHelper) {
      const mustDrain =
        this.#release !== null || this.#deps.helper.actOpen || (task?.inFlight ?? 0) > 0;
      const release = this.#deps.helper
        .request({ op: "cancel", generation: this.#generation })
        .then((reply) => !("error" in reply) && reply.stopped && reply.released)
        .catch(() => false);
      if (mustDrain) {
        this.#release = release;
        void release.then((ok) => {
          if (ok && this.#release === release) this.#release = null;
        });
      }
    }
    return this.#generation;
  }

  #stale(gen: number): boolean {
    return this.#closed || gen !== this.#generation;
  }

  /** Whether "no" opens the answer to a question from the assistant: only while nothing runs. */
  #noIsAnswer(text: string): boolean {
    return (
      (!this.#task || this.#task.finished) &&
      !this.#finalCapped &&
      !this.#confirmOpen() &&
      opensWithNo(text) &&
      this.#openAsk(text) !== null
    );
  }

  #stopTask(outcome: ActionOutcome = "stopped"): void {
    this.#expireWindow();
    const task = this.#task;
    // A stop closes the question too: what comes next is an ordinary request.
    this.#assistantAsk = null;
    this.#retry = null;
    this.#parked = null;
    this.#next = [];
    // "No" or "cancel" after a question about which tests to run: a later "ok" never runs them.
    this.#testsAsk = null;
    this.#invalidate(true);
    this.#paused = false;
    if (task) this.#finish(task, outcome);
    // "Never mind" also ends a question about a tie and what "try again" would carry on.
    this.#choice = null;
    this.#lastSaid = "";
  }

  #takeover(): void {
    this.#expireWindow();
    const task = this.#task;
    if (!task || task.finished) return;
    // Input on its way when the person took over may still land (a cancel can release a held
    // button and finish a click): the request goes on read-only, never repeating it (C4).
    if (task.inFlight > 0 || task.steps.includes("unproven")) {
      task.steps.push("unknown");
      task.inputClosed = true;
    }
    // The person is in charge now: no later look of this request pulls them out of Persi.
    task.yieldSpent = true;
    task.switched = null;
    // The model turn that was waiting for the next screen ends here. The request goes on under a
    // new id, so its next screen starts a fresh model turn and the old one never sees it.
    task.requestId = this.#deps.requestId();
    this.#next = [];
    this.#paused = true;
    this.#invalidate(true);
    this.#state("paused");
  }

  #resume(): void {
    if (!this.#paused) return;
    this.#paused = false;
    const task = this.#task;
    if (!task || task.finished) return;
    // An instant command never calls a model: the person took over, so its effect is unknown.
    if (task.awaitingBackground || task.watch) return this.#finish(task, "stopped");
    if (task.clocks?.kind === "instant") return this.#finish(task, "unverified");
    void this.#resumeReleased(task, this.#generation);
  }

  /** The resumed request, once the helper confirmed the takeover's cancel let go of input. */
  async #resumeReleased(task: Task, gen: number): Promise<void> {
    // As for a replacement request: no look and no plan while a key or button may be held.
    if (this.#release) {
      const released = await this.#release;
      if (this.#stale(gen) || task.finished || this.#paused) return;
      if (!released) return this.#finish(task, "unverified");
    }
    // Taken over while the first look was on its way: the request is matched against the instant
    // grammar again before any model hears it (H-12).
    if (task.clocks === null) return this.#begin(task, gen);
    task.feedback =
      "The person used the mouse or keyboard. Look at the screen again before acting.";
    return this.#run(task, gen, null);
  }

  // ---------------------------------------------------------------------------------------------
  // Requests and tasks

  /** What final words that leave the running request alone are: filler, or the same said again. */
  #saidAgain(task: Task, text: string): "filler" | "repeat" | null {
    const relation = relatesTo(task.text, text);
    if (relation === "filler") return relation;
    // While the person has the mouse, saying it again asks for it anew.
    if (this.#paused) return null;
    return relation === "repeat" || relatesTo(task.transcripts.at(-1) ?? "", text) === "repeat"
      ? "repeat"
      : null;
  }

  /**
   * Runs the words said again after a step ("next slide", "next slide"), now that nothing runs.
   * Not while the person speaks: a new request drops them.
   */
  #runNext(): void {
    const [next, ...rest] = this.#next;
    if (!next || this.#closed || this.#task || this.#voice.utterance !== null) return;
    this.#next = [];
    void this.#request(next.text, null, null, next.utterance, next.audioEndAt);
    this.#next = rest;
  }

  /**
   * `utterance` is the speech the request comes from, null for typed text: plans of the same
   * utterance share one turn count and one deadline. `audioEndAt` is when its speech ended, or when
   * typed text came, null when unknown. `original`: the words with the stop word `text` leaves out.
   */
  async #request(
    text: string,
    bound: { readonly utterance: number; readonly revision: number } | null,
    inherit: Task | null,
    utterance: number | null = null,
    audioEndAt: number | null = null,
    carry: Carry | null = null,
    original?: string,
  ): Promise<void> {
    const previous = this.#task;
    const running = previous && !previous.speculative && !previous.finished ? previous : null;
    if (!bound && !carry && !this.#finalCapped && running) {
      // Keep the current generation, any held confirmation and the existing input ledger.
      // In-flight calls finish normally. Subsequent turns can use the higher tier.
      if (isSpeedCue(text)) {
        running.boost = true;
        this.#parked = null;
        return;
      }
      const again = utterance === null ? null : this.#saidAgain(running, text);
      if (utterance !== null && again !== null) {
        this.#parked = null;
        // Before a step it is the same request. After one it asks for the step once more.
        const next = again === "repeat" && (running.posted || running.inFlight > 0);
        if (next) this.#next = [...this.#next, { text, utterance, audioEndAt }];
        // A card or a hand-off that waits for a click keeps its own words.
        if (this.#shown === "thinking" || this.#shown === "working")
          this.#state(this.#shown, undefined, next ? NEXT_TEXT : STILL_WORKING_TEXT);
        return;
      }
    }
    const waiting = this.#next[0];
    if (!bound && !carry && !this.#finalCapped && !previous && utterance !== null && waiting) {
      // The request ended during this speech: "okay" or the same words leave its repeats alone.
      const relation = relatesTo(waiting.text, text);
      if (relation === "repeat") this.#next = [...this.#next, { text, utterance, audioEndAt }];
      if (relation === "repeat" || relation === "filler") {
        this.#parked = null;
        return;
      }
    }
    // Words said while a request runs belong to it, never to a question from the assistant.
    const busy = previous !== null && !previous.finished;
    const gen = this.#invalidate(previous !== null || this.#deps.helper.actOpen === true);
    this.#paused = false;
    this.#retry = null;
    this.#parked = null;
    this.#next = [];
    if (previous) this.#remember(previous);
    // A request whose sentence this one finishes leaves no row: the joined request is its row.
    if (previous && previous !== inherit && previous !== carry?.source) {
      previous.ended ??= "overtaken";
      previous.marks.add("replaced");
      this.#finish(previous, this.#overtaken(previous));
    } else if (previous) this.#discard(previous);
    const now = this.#deps.now();
    const final = !bound && !carry && !this.#finalCapped;
    // Final words that finish an earlier sentence: the joined sentence is complete, so the
    // answers of this Mac read it too. Only the checks on the new words alone need `final`.
    // Not once the earlier words were answered aloud or drawn for: a second answer would repeat it.
    const settled =
      !bound &&
      !this.#finalCapped &&
      (!carry || (!carry.source.drew && carry.source.said.length === 0));
    // Read before the questions of this Mac are taken: the last question asked is the one answered.
    const answers = final && !busy ? this.#openAsk(text) : null;
    // "No" opened an answer, and its question ran out since: then it only stops.
    if (final && !busy && !answers && this.#assistantAsk && opensWithNo(text))
      return this.#stopTask();
    if (answers) this.#assistantAsk = null;
    const taken = this.#takeChoice();
    const takenTests = this.#takeTestsAsk();
    const targetTaken = this.#takeTargetChoice();
    const windowChoice = this.#windowChoice;
    this.#cancelWindowExpiry?.();
    this.#cancelWindowExpiry = null;
    this.#windowChoice = null;
    const carried = utterance !== null && this.#spent?.utterance === utterance ? this.#spent : null;
    // What came before: the plan this one replaces, else the request it finishes.
    const base = inherit ?? carry?.source ?? null;
    const prefix = carry?.prefix ?? "";
    const fast = final ? speedInstruction(text) : null;
    const split =
      final &&
      !answers &&
      !projectRequest(text) &&
      this.#mode === "act" &&
      !(windowChoice && windowAnswer(text, windowChoice))
        ? parallelRequest(fast ?? text)
        : null;
    const whole = (original ?? text).trim();
    if (split) text = split.foreground;
    const instruction = `${prefix} ${text.trim()}`.trim();
    const task: Task = {
      boost: fast !== null || (bound === null && speedInstruction(instruction) !== null),
      ...(split ? { awaitingBackground: true } : {}),
      ...(final && this.#mode === "guide" && watchPhotoBooth(fast ?? text)
        ? { watch: { samples: 0 } }
        : {}),
      dispatchMs: {},
      text: instruction,
      utterance,
      prefix,
      original: `${carry?.source.original ?? ""} ${(original ?? text).trim()}`.trim(),
      heard: `${carry?.source.heard ?? ""} ${whole}`.trim(),
      posted: false,
      committed: false,
      talked: false,
      drew: false,
      said: [],
      withheld: undefined,
      noFrame: [],
      joined: inherit?.joined ?? (carry ? carry.source.joined + 1 : 0),
      corrected: false,
      heldNoAction: [],
      local: false,
      transcripts: [...(base?.transcripts ?? []), text.trim()].slice(-LIVE_AGENT_MAX_TRANSCRIPTS),
      bound,
      speculative: bound !== null,
      startedAt: base?.startedAt ?? carried?.startedAt ?? now,
      turns: Math.max(base?.turns ?? 0, carried?.turns ?? 0),
      progress: new TurnProgress(),
      turnOutcomes: [],
      turnConfirmed: false,
      explainedApproval: false,
      front: "",
      tried: [],
      refusals: [],
      refusalDetails: [],
      turnsMs: [],
      lookMs: null,
      proven: [],
      provenKeys: [],
      note: undefined,
      capped: bound === null && this.#finalCapped,
      ended: undefined,
      marks: new Set(),
      personTurns: 0,
      movedTurns: 0,
      shown: null,
      obsMoved: false,
      recovered: false,
      resolved: undefined,
      micSilent: this.#micSilent,
      // The question about a tie goes to the next request of new words, speculative or not, and
      // is cleared for everyone else. A replacement or a new plan of the same utterance keeps it.
      choice: inherit
        ? inherit.choice
        : previous?.speculative && utterance !== null && previous.utterance === utterance
          ? (previous.choice ?? taken)
          : taken,
      windowChoice,
      testsAsk: inherit
        ? inherit.testsAsk
        : previous?.speculative && utterance !== null && previous.utterance === utterance
          ? (previous.testsAsk ?? takenTests)
          : takenTests,
      targetChoice: inherit
        ? inherit.targetChoice
        : previous?.speculative && utterance !== null && previous.utterance === utterance
          ? (previous.targetChoice ?? targetTaken)
          : targetTaken,
      history: [...(base?.history ?? [])],
      feedback: undefined,
      cell: null,
      moving: null,
      doneChecks: 0,
      checking: null,
      answer: [],
      looked: false,
      page: null,
      inherits: false,
      toldDrawn: false,
      clocks: null,
      finalAt: bound === null ? now : null,
      verbs: [],
      acts: [],
      typedSinceFocus: false,
      typedSoFar: "",
      typedIn: new Map(),
      voiceMs: this.#voiceMs?.(now),
      speech: bound === null ? this.#finalSpeech : undefined,
      speechMs: bound === null ? this.#finalSpeechMs : undefined,
      audioEndAt: bound === null ? audioEndAt : null,
      inputClosed: false,
      staleRetried: false,
      unsure: 0,
      scrolled: [],
      open: new Map(),
      deed: null,
      asked: false,
      steps: [],
      inFlight: 0,
      finished: false,
      promoted: Promise.withResolvers<void>(),
      cancelDeadline: () => undefined,
      yieldSpent: false,
      switched: null,
      waits: 0,
      consults: 0,
      keptHere: false,
      requestId: this.#deps.requestId(),
      progressAt: base?.startedAt ?? carried?.startedAt ?? now,
      drawTurns: 0,
    };
    if (!task.text) return;
    this.#task = task;
    // Say that the request that ran is over: silence looks like a lost request.
    const replaced = running !== null && !carry;
    const noted = replaced && this.#speechNote === null;
    if (noted) this.speechNote(REPLACED_TEXT);
    const watch = () => {
      task.cancelDeadline = this.#deps.after(
        Math.max(0, taskDeadline(task) - this.#deps.now()),
        () => {
          if (this.#task !== task || task.finished) return;
          // The request got somewhere since: it has its time again, up to the longest request.
          if (taskDeadline(task) > this.#deps.now()) return watch();
          this.#invalidate(true);
          this.#stopShort(task, "time_limit");
        },
      );
    };
    watch();
    this.#stamp(task, "thinking");
    this.#state("thinking", task.text, replaced && !noted ? REPLACED_TEXT : undefined);

    // A replacement must observe after the cancelled input has drained. A
    // speculative turn, animation or idle cancellation alone adds no delay.
    if (this.#release) {
      const released = await this.#release;
      if (this.#stale(gen) || task.finished) return;
      if (!released) return this.#finish(task, "unverified");
    }
    if (!this.#scopeCurrent()) {
      this.#finish(task, "stopped");
      this.#deps.lost();
      return;
    }
    if (answers) return this.#answerAssistant(task, answers, gen);
    const nativeRequest = settled && !split ? projectRequest(instruction) : null;
    if (nativeRequest) {
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished || !(await this.#grantOk(task, gen))) return;
      const grant = this.#deps.grants.grant;
      if (!grant) return this.#finish(task, "stopped");
      task.local = true;
      task.committed = true;
      this.#clocks(task, "instant");
      const route = this.#deps.appControl?.projectRequest;
      const permitted =
        this.#share?.kind === "screen" &&
        (this.#mode === "act" || (this.#mode === "guide" && nativeRequest.kind !== "send"));
      const allowed = async () =>
        !this.#stale(gen) &&
        !task.finished &&
        this.#scopeCurrent() &&
        (await this.#cleared(task, gen)) &&
        this.#deps.grants.grant?.session === grant.session;
      const abort = new AbortController();
      this.#turnAbort = abort;
      let reviewing = false;
      let reviewed = false;
      const authorize = async (project: string) => {
        if (!(await allowed())) return false;
        if (nativeRequest.kind !== "send") return true;
        if (!project) return reviewed;
        if (reviewed || project.length > 80 || instruction.length > LIVE_AGENT_MAX_HANDOFF_TEXT)
          return false;
        reviewing = true;
        this.#state("waiting");
        const reply = await this.#deps.helper
          .request({
            op: "handoff",
            text: instruction,
            destination: "Persi · " + project,
            ...(this.#can("inlineReview") ? { editable: false as const } : {}),
          })
          .catch(() => null);
        reviewing = false;
        if (
          !reply ||
          "error" in reply ||
          reply.answer !== "send" ||
          reply.text !== instruction ||
          !(await allowed())
        )
          return false;
        reviewed = true;
        this.#state("thinking");
        return true;
      };
      const answer =
        permitted && route
          ? await route(instruction, abort.signal, authorize, this.#deps.requestId()).catch(
              () => "Check the active project in Persi.",
            )
          : "Open Persi in screen sharing mode. Sending work requires Act.";
      if (reviewing && !this.#stale(gen) && !task.finished) {
        this.#invalidate(true);
        this.#finish(task, "stopped");
        return;
      }
      if (!(await allowed())) return;
      await this.#say("exact", toSayText(answer), gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished)
        this.#finish(task, permitted && route ? "done" : "refused");
      return;
    }
    const intent = settled && !split ? jarvisIntent(instruction) : null;
    if (intent) {
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished || !(await this.#grantOk(task, gen))) return;
      const grant = this.#deps.grants.grant;
      if (!grant) return this.#finish(task, "stopped");
      task.local = true;
      task.committed = true;
      this.#clocks(task, "instant");
      const canChange = async () =>
        this.#mode === "act" &&
        (await this.#cleared(task, gen)) &&
        this.#deps.grants.grant?.session === grant.session;
      const { server } = this.#deps;
      const choose = this.#deps.planChoose ?? server.planChoose?.bind(server);
      const reply = await answerJarvis(
        intent,
        grant,
        {
          ...(server.planStatus ? { planStatus: server.planStatus.bind(server) } : {}),
          ...(choose ? { planChoose: choose } : {}),
        },
        canChange,
      ).catch(() => ({
        text: `I couldn't verify that. Check ${JARVIS_SETTINGS_PATH}.`,
        failed: true,
      }));
      // A newer request can cut the answer short but cannot undo a confirmed save.
      if (this.#stale(gen) || task.finished) return;
      await this.#say("exact", reply.text, gen).catch(() => null);
      if (this.#stale(gen) || task.finished) return;
      this.#finish(task, reply.failed ? "failed" : "done");
      return;
    }
    let assistantIntent = settled && !split ? this.#jarvisAssistantIntent(instruction) : null;
    let barePersiContext = assistantIntent ? this.#hasRecentFontTopic() : false;
    const bareFont =
      !assistantIntent && settled && !split ? this.#bareFontIntent(instruction) : null;
    if (bareFont) {
      // No font question came before it: it means Persi's font only while Persi is in front.
      const ctx = await this.#deps.appControl?.readWindowContext?.().catch(() => null);
      if (this.#stale(gen) || task.finished) return;
      if (ctx?.focused === true) {
        assistantIntent = bareFont;
        barePersiContext = true;
      }
    }
    if (assistantIntent) {
      const assistant = assistantIntent;
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished || !(await this.#grantOk(task, gen))) return;
      const grant = this.#deps.grants.grant;
      if (!grant) return this.#finish(task, "stopped");
      task.local = true;
      task.committed = true;
      this.#clocks(task, "instant");
      const stillAllowed = async () =>
        (await this.#cleared(task, gen)) && this.#deps.grants.grant?.session === grant.session;
      const canNavigate = async () =>
        (this.#mode === "act" || this.#mode === "guide") && (await stillAllowed());
      const canMutate = async () => this.#mode === "act" && (await stillAllowed());
      const reply = await answerJarvisAssistant({
        intent: assistant,
        grant,
        ...(this.#deps.appControl ? { appControl: this.#deps.appControl } : {}),
        ...(this.#deps.openSettings ? { openSettings: this.#deps.openSettings } : {}),
        canNavigate,
        canMutate,
        barePersiContext,
        // A PC names Persi's zoom and font shortcuts with Ctrl.
        ...(this.#platform === "windows" ? { isMac: false } : {}),
        ...(this.#share
          ? {
              readFrontApp: async () => {
                // Side-effect-free front-app read: never yield focus, never speak withheld/error text,
                // and never terminate the task so local Persi window context always stays available.
                if (this.#stale(gen) || task.finished) return null;
                if (!(await this.#grantOk(task, gen))) return null;
                if (this.#stale(gen) || task.finished) return null;
                const look = await this.#deps.helper
                  .request({ op: "observe", elements: false })
                  .catch(() => null);
                this.#missed(task, look);
                if (!look || this.#stale(gen) || task.finished) return null;
                if ("error" in look || "withheld" in look) return null;
                if (!this.#inScope(look.app.bundleId)) return null;
                return look.app.name;
              },
            }
          : {}),
      }).catch(() => {
        const path =
          assistant.kind === "open_jarvis_settings"
            ? JARVIS_SETTINGS_PATH
            : APPEARANCE_SETTINGS_PATH;
        return {
          text: `I couldn't verify that. Check ${path}.`,
          failed: true,
          rememberedFontTopic: false,
        };
      });
      if (reply.rememberedFontTopic) {
        this.#lastFontQuestionAt = this.#deps.now();
      }
      if (this.#stale(gen) || task.finished) return;
      // Always speak grounded local replies via "exact" so GPT-Live is never charged and exact
      // Settings paths and confirmed values stay verbatim.
      await this.#say("exact", reply.text, gen).catch(() => null);
      if (this.#stale(gen) || task.finished) return;
      this.#finish(task, reply.failed ? "failed" : "done");
      return;
    }
    if (split) {
      if (this.#share?.kind === "app") return this.#outside(task, gen);
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished) return;
      task.committed = true;
      const accepted = await this.#reviewSend(task, gen, split.background);
      if (this.#stale(gen) || task.finished) return;
      if (!accepted) return this.#finish(task, "asked");
      if (!(await this.#grantOk(task, gen))) return;
      task.awaitingBackground = false;
      this.#state("thinking", task.text);
    }
    await this.#begin(task, gen);
  }

  /**
   * The first look, then what needs no model: an answer to a question about a tie of names, a
   * plain open of an app or a project, the instant grammar and the lesson words. Then the planner.
   */
  async #begin(task: Task, gen: number): Promise<void> {
    if (task.capped && !task.speculative) {
      // Cut off at the cap while the person still talked: the next words join these. Alone,
      // half a sentence never runs, types or goes to a model.
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished) return;
      task.local = true;
      task.ended = "asked";
      this.#clocks(task, "instant");
      await this.#say("exact", CAPPED_TEXT, gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
      return;
    }
    if (task.watch) {
      this.#clocks(task, "guide");
      if (this.#deps.grants.grant?.provider !== "codex-plan") {
        await this.#say("exact", "Watching a preview needs a ChatGPT plan session.", gen).catch(
          () => null,
        );
        if (!this.#stale(gen)) this.#finish(task, "asked");
        return;
      }
      task.committed = true;
      const preview = await this.#observe(task, gen, "persi");
      if (!preview || this.#stale(gen) || task.finished) return;
      return this.#run(task, gen, preview);
    }
    const lesson = this.#mode === "guide" ? lessonCommand(task.text) : null;
    if (lesson && !task.speculative) return this.#lessonStep(task, lesson, gen);
    let first: ObserveFrame | null = null;
    if (!task.speculative) {
      if (FORGET_WORDS.test(task.text.trim())) return this.#forget(task, gen);
      if (showBar(task.text)) return this.#showBar(task, gen);
      // A request to run tests always reaches the test routine: an open question about windows
      // never takes "run the test" as its answer.
      const testsRequest = parseRunTests(task.text);
      const question = task.windowChoice;
      if (
        question &&
        testsRequest === null &&
        (replyResize(task.text) || !windowRequest(task.text))
      ) {
        const answer = windowAnswer(task.text, question);
        if (
          answer &&
          ("expiredName" in question ||
            this.#deps.now() - question.at >= CHOICE_TTL_MS ||
            this.#mode !== "act" ||
            !this.#can("windowTargets"))
        )
          return this.#windowMessage(task, WINDOW_CHANGED, gen);
        if (answer === "bar") return this.#showBar(task, gen);
        if (answer === "cancel")
          return this.#windowMessage(task, "I left the windows as they were.", gen);
        if (answer === "ambiguous")
          return this.#windowMessage(
            task,
            "I couldn’t tell which one you meant. Nothing changed.",
            gen,
          );
        if (answer && !("expiredName" in question)) {
          const direction = answer === "reply" ? replyResize(task.text) : null;
          return this.#selectWindow(
            task,
            direction ? { ...question, action: direction } : question,
            answer,
            gen,
          );
        }
      }
      if (this.#mode === "act" && this.#can("windowTargets")) {
        const request = windowRequest(task.text);
        if (request) return this.#proposeWindow(task, request, gen);
      }
      // The answer to the question about two windows runs the request it was asked about.
      const picked =
        this.#mode === "act" && task.targetChoice
          ? answerTarget(task.text, task.targetChoice.options, this.#platform)
          : null;
      if (picked && task.targetChoice)
        return this.#followUpAnswer(task, task.targetChoice, picked, gen);
      // t98: a question this Mac answers alone (the time, the date, arithmetic, a unit, the app
      // in front) is answered at once: no model, and no screenshot unless it names the front app.
      if (isSpeedCue(task.text))
        return this.#quickAnswer(task, "speed", "What should I speed up?", gen);
      const found = this.#localAnswer(task.text);
      // Typed words cannot show that the microphone works: that question goes to the planner.
      const quick =
        found?.kind === "hearing" && task.utterance === null && asksAboutMic(task.text)
          ? null
          : found;
      if (quick)
        return this.#quickAnswer(
          task,
          quick.kind,
          // Typed words prove nothing about the microphone.
          quick.kind === "hearing" && task.utterance === null ? HEARING_TYPED_TEXT : quick.text,
          gen,
        );
      // A plain request to run tests, or the answer to the question about it, runs VS Code's own
      // test commands with no model, before any open grammar reads the words.
      let testsYield: string | undefined;
      let testsLooked = false;
      const request = testsRequest;
      if (this.#mode === "act" && this.#can("labels") && this.#can("chords")) {
        const testsAnswer =
          request === null && task.testsAsk
            ? answerRunTests(task.text, task.testsAsk.options)
            : null;
        if (testsAnswer === "no") return this.#testsEnd(task, TEST_NOT_RUN_TEXT, "asked", gen);
        if (request !== null || testsAnswer !== null) {
          const spent = task.yieldSpent;
          const look = await this.#observe(
            task,
            gen,
            "persi",
            this.#can("focusFrame") ? "focus" : false,
          );
          if (!look || this.#stale(gen) || task.finished) return;
          // A request typed in the Persi panel finds VS Code brought forward: it runs there, and
          // every sentence names the workspace so the person hears which window ran.
          if (isTestHost(look.app.bundleId) && look.window !== null && !look.focusOnOtherDisplay) {
            // An answer holds only for the window the question was about.
            const asked = testsAnswer !== null ? task.testsAsk : null;
            if (asked && (look.app.pid !== asked.pid || look.window.id !== asked.windowId))
              return this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "asked", gen);
            return this.#runTests(
              task,
              request ? request.scope : testsAnswer,
              look,
              look.yieldedFrom !== undefined,
              gen,
              asked,
            );
          }
          // "This file" with VS Code gone is never sent to the planner.
          if (testsAnswer !== null)
            return this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "asked", gen);
          // Not VS Code in front: the request goes on as before, on a full look. Nothing was
          // brought forward, so the yield is as it was; a window brought forward stays one the
          // person never saw.
          if (look.yieldedFrom === undefined) task.yieldSpent = spent;
          else testsYield = look.yieldedFrom;
          testsLooked = true;
        }
      }
      // Words that run tests never open an app or match a shortcut, in any mode and with any helper:
      // "launch the tests" is not an app called "tests".
      const testWords = testsLooked || request !== null;
      // One app shared: words that open, launch or find a file would leave it. Words that run
      // tests are no open request; they ran above only when the shared app is VS Code in front.
      if (
        this.#share?.kind === "app" &&
        this.#mode !== "guide" &&
        !testWords &&
        (parseOpenRequest(task.text, this.#platform) ||
          parseFileRequest(task.text) ||
          onlyLaunches(task.text))
      )
        return this.#outside(task, gen);
      const indexed = this.#mode !== "guide" && this.#can("apps");
      const choice = task.choice;
      const answer = indexed && choice ? answerChoice(task.text, choice, this.#platform) : null;
      // "Open main.py", "open the main file": the project of the editor in front, on this Mac.
      // Settled before any open or site grammar, which would read "main.py" as a web address.
      // Words that run tests are never a file to open ("run the tests in this file").
      const fileAsk = indexed && !answer && !testWords ? parseFileRequest(task.text) : null;
      let fileLook: ObserveFrame | null = null;
      // Invariant: with a protected app in front, words the file grammar took never end in a look
      // that brings another app forward and then a planner turn, a named control, a file or a
      // folder opened there. Only words that settle on this Mac as a site visit ("open docs.rs",
      // "open docs.rs in Chrome") look again past it, as a site always did, and only that visit
      // or an app's launch may follow (`#behindProtected`).
      let fileDenied = false;
      if (fileAsk || (answer && choice && "file" in choice)) {
        // No control walk: the app, its window and its document are enough. It looks past
        // Persi only, never past a protected app: a file request or an answer about a tie with
        // 1Password in front is refused as any look there is, and never brings a hidden editor
        // forward. A code editor the words name ("open utils.py in Cursor", "in the editor")
        // makes them a file request; a browser this Mac does not visit by itself ("in Vivaldi",
        // "in the browser") is the planner's, which never looks past a protected app.
        const siteWords =
          fileAsk !== null &&
          !fileAsk.sure &&
          // Only the site grammar's words: "open up utils.py" or "switch to docs.rs" is no visit.
          matchSite(task.text) !== null &&
          !(
            fileAsk.app !== null &&
            namesEditor(fileAsk.app, await this.#appIndex(gen), this.#platform)
          );
        if (this.#stale(gen) || task.finished) return;
        const look = await this.#observe(task, gen, "persi", false, undefined, {
          document: true,
          deniedPasses: siteWords,
        });
        // "denied": a site's words with a protected app in front. The usual grammar looks again,
        // as it always did for a site, and never treats the app it brings forward as in front.
        if (look === "denied") fileDenied = true;
        else {
          if (!look || this.#stale(gen) || task.finished) return;
          if (answer && choice && "file" in choice) {
            const plan = await resolveFileAnswer(
              choice,
              answer as FolderEntry,
              this.#fileLookup(gen, look),
            );
            if (this.#stale(gen) || task.finished) return;
            return this.#filePlan(task, plan, look, gen);
          }
          const plan = await resolveFileOpen(fileAsk!, this.#fileLookup(gen, look));
          if (this.#stale(gen) || task.finished) return;
          if (plan.kind !== "pass") return this.#filePlan(task, plan, look, gen);
          // Words that may be a site, with no code editor in front: the usual grammar, on this look.
          fileLook = look;
        }
      }
      const open =
        indexed && !answer && !testWords ? parseOpenRequest(task.text, this.#platform) : null;
      // A request that only opens an app or a site may look past Persi and a protected app: it
      // types and clicks nothing there. Any other request looks past Persi only. Fix 10: with the
      // app index, an open is matched before any element walk; the look it acts on is kept.
      const placeAnswer = answer !== null && choice !== null && "place" in choice;
      // Guide never opens anything, so it never looks past a protected app either.
      // A request to run tests ("launch the tests") never opens an app.
      let launch =
        !testWords &&
        ((answer !== null && !placeAnswer) ||
          open !== null ||
          (this.#mode !== "guide" && onlyLaunches(task.text)));
      // A page on the web that is no known site ("the Lincoln page", "LinkedIn profile") is the
      // planner's: it looks past Persi only, with the elements, like any planner request.
      let planner = open !== null && namesPageOnly(open, task.text);
      const focus =
        !launch &&
        !answer &&
        !testWords &&
        !fileLook &&
        this.#mode === "act" &&
        this.#can("focusFrame") &&
        needsOnlyFocus(
          matchInstant(task.text, {
            pointer: null,
            frame: preflightFrame,
            nowMs: this.#deps.now(),
            ...(this.#platform === "windows" ? { platform: this.#platform } : {}),
          }),
        );
      // A named launch needs only the app list. Other opens can build it alongside the look.
      let index: Promise<readonly AppEntry[] | null> | undefined;
      const lookupApps = async () => {
        task.hadAppIndex ??= this.#apps !== null;
        this.#stamp(task, "indexStart");
        const entries = await this.#appIndex(gen);
        this.#stamp(task, "indexReady");
        return entries;
      };
      const single = open?.steps.length === 1 ? open.steps[0] : null;
      // Only an explicit final "open <name>" can run without a picture. Generic nouns,
      // projects, compound requests, corrections after takeover and model turns keep their look.
      if (
        open &&
        !fileLook &&
        single?.kind === "app" &&
        !genericKind(single.name) &&
        !task.yieldSpent &&
        this.#mode === "act" &&
        this.#can("openContext")
      ) {
        if (!(await this.#grantOk(task, gen))) return;
        index = lookupApps();
        const apps = await index;
        if (this.#stale(gen) || task.finished) return;
        const plan = await resolveOpen(open, task.text, {
          ...this.#lookup(gen, ""),
          apps: async () => apps,
        });
        if (this.#stale(gen) || task.finished) return;
        // A question about the words is no site visit: refused as the look past a protected app.
        // Settled before the follow-up rule, which never looks past a protected app either.
        if (fileDenied && plan.kind === "ask") return this.#behindProtected(task, gen);
        const miss = this.#followUpMiss(plan, single.name, apps, task.text);
        if (miss) {
          // No app has that name: it may be an item in the window the person works in.
          first = await this.#observe(task, gen, "persi", true);
          if (!first || this.#stale(gen)) return;
          return this.#followUp(task, miss, first, gen);
        }
        if (isUnmatched(plan)) return this.#lookForName(task, plan, null, gen);
        // A protected app, by any name that found it, is launched with no picture taken.
        if (
          plan.kind === "ask" ||
          (plan.kind === "run" && (plan.steps[0]?.denied || plan.steps[0]?.alone))
        )
          return this.#openPlan(task, plan, null, gen);
        if (
          plan.kind === "run" &&
          (plan.resolved.tier === "exact" || plan.resolved.tier === "alias")
        ) {
          const command = plan.steps[0]?.command;
          if (command?.verb === "open" && isLaunchBundle(command.name))
            return this.#openPlan(task, plan, null, gen);
        }
        // Settled with the index: an open that opens nothing and no site goes to the planner.
        // Without the index nothing is settled, and the words alone decide.
        if (plan.kind !== "pass") planner = false;
        else if (plan.resolved !== undefined) planner = matchSite(task.text) === null;
      }
      if (planner) launch = false;
      // The answer picked a protected app: launched with no picture, as when it is named at once.
      if (
        answer &&
        choice &&
        !("place" in choice) &&
        !("file" in choice) &&
        choice.slot === "app" &&
        this.#mode === "act" &&
        this.#can("openContext")
      ) {
        const plan = await resolveOpen(
          choice.request,
          choice.text,
          this.#lookup(gen, ""),
          withAnswer(choice, answer),
        );
        if (this.#stale(gen) || task.finished) return;
        // The tie was checked for every protected app in it when it was asked, in this mode.
        if (plan.kind === "run" && plan.steps.some((step) => step.alone))
          return this.#openPlan(task, plan, null, gen, true);
      }
      // The file look took no controls: a match that needs them looks again below.
      const light = (indexed && launch) || fileLook !== null;
      first =
        fileLook ??
        (await this.#observe(task, gen, launch ? "any" : "persi", focus ? "focus" : !light, () => {
          if (open) index ??= lookupApps();
        }));
      if (!first || this.#stale(gen)) return;
      if (testsYield !== undefined && first.yieldedFrom === undefined)
        first = { ...first, yieldedFrom: testsYield };
      if (answer && choice && "place" in choice)
        return this.#placeAnswer(task, choice, answer, first, gen);
      if (answer && choice && !("place" in choice) && !("file" in choice)) {
        const plan = await resolveOpen(
          choice.request,
          choice.text,
          this.#lookup(gen, first.app.bundleId),
          withAnswer(choice, answer),
        );
        if (this.#stale(gen) || task.finished) return;
        // The tie was checked for every protected app in it when it was asked, in this mode.
        if (plan.kind !== "pass") return this.#openPlan(task, plan, first, gen, true);
        // The answer could not be settled (no app index just now): it is never sent to the
        // planner, which would act on whatever "the second one" is on the screen.
        task.local = true;
        task.ended = "asked";
        this.#clocks(task, "instant");
        await this.#say("exact", "I couldn't finish that open. Try the name again.", gen).catch(
          () => null,
        );
        if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
        return;
      }
      if (open) {
        const plan = await resolveOpen(open, task.text, {
          ...this.#lookup(gen, first.app.bundleId),
          apps: () => index ?? this.#appIndex(gen),
        });
        if (this.#stale(gen) || task.finished) return;
        if (
          fileDenied &&
          plan.kind !== "pass" &&
          !(plan.kind === "run" && plan.steps.every((step) => step.command.verb === "open"))
        )
          return this.#behindProtected(task, gen);
        // Without the quick open, or after a takeover, the follow-up rule still decides. The look
        // above has no controls: it is never acted on. When it brought an app forward, it may have
        // looked past a protected app the person is in, so no follow-up runs and the answer stays
        // the one it was.
        const miss =
          single?.kind === "app" &&
          !genericKind(single.name) &&
          this.#mode === "act" &&
          this.#deps.followUp &&
          first.yieldedFrom === undefined
            ? this.#followUpMiss(plan, single.name, await (index ?? this.#appIndex(gen)), task.text)
            : null;
        if (this.#stale(gen) || task.finished) return;
        if (miss) {
          const look = await this.#observe(task, gen, "persi", true);
          if (!look || this.#stale(gen)) return;
          return this.#followUp(task, miss, look, gen);
        }
        // A look that brought an app forward may have passed a protected one: no plan follows it.
        if (isUnmatched(plan) && first.yieldedFrom === undefined)
          return this.#lookForName(task, plan, null, gen);
        if (plan.kind !== "pass") return this.#openPlan(task, plan, first, gen);
        task.resolved = plan.resolved;
        task.note = plan.missing;
      } else if (indexed && !answer && OPEN_ALONE.test(task.text.trim())) {
        // "Open", cut off before the name: ask on this Mac, with no model.
        this.#clocks(task, "instant");
        await this.#say("result", "What should I open?", gen).catch(() => null);
        if (!this.#stale(gen)) this.#finish(task, "asked");
        return;
      }
      const candidate = testWords ? null : launchTarget(task.text);
      // Without the helper's index, today's exact-name lookup decides "switch to". With it, an
      // open this lookup could not settle is never sent by its raw name: the planner looks.
      const installed =
        candidate && !indexed && this.#share?.kind === "screen"
          ? await this.#deps.installedApp?.(candidate)
          : undefined;
      if (this.#stale(gen) || task.finished) return;
      const instantContext = (look: ObserveFrame) => ({
        ...(installed && candidate ? { installedApp: candidate } : {}),
        ...((installed === false || indexed) && candidate ? { missingApp: candidate } : {}),
        pointer: look.cursor,
        frame: look.frame,
        // Browser shortcuts and web search match only with a browser in front.
        app: { name: look.app.name, bundleId: look.app.bundleId },
        ...(this.#lastScroll && look.window && sameViewOf(this.#lastScroll.view, look)
          ? { lastScroll: this.#lastScroll }
          : {}),
        ...(this.#lastWindowAt === undefined ? {} : { lastWindowAtMs: this.#lastWindowAt }),
        nowMs: this.#deps.now(),
        // A PC reads the browser by Windows app id and presses Ctrl and Alt chords, never Cmd.
        ...(this.#platform === "windows" ? { platform: this.#platform } : {}),
      });
      let match = testWords ? null : matchInstant(task.text, instantContext(first));
      const visitOnly = (m: typeof match) =>
        !!m && m.lines.every((line) => /^(?:open|visit) /.test(line));
      // Refused before any control walk of the window a denied file request brought forward.
      if (fileDenied && !visitOnly(match)) return this.#behindProtected(task, gen);
      if ((light && !visitOnly(match)) || (focus && !needsOnlyFocus(match))) {
        // The match now needs the controls. Never judge a pointer action without them.
        const yieldedFrom = first.yieldedFrom;
        first = await this.#observe(task, gen, undefined, true);
        if (!first || this.#stale(gen)) return;
        // The window the first look brought forward is still one the person never saw.
        if (yieldedFrom !== undefined && first.yieldedFrom === undefined)
          first = { ...first, yieldedFrom };
        match = testWords ? null : matchInstant(task.text, instantContext(first));
      }
      if (fileDenied && !visitOnly(match)) return this.#behindProtected(task, gen);
      if (match) return this.#instant(task, match, first, gen);
      if (scrollRepeat(task.text)) {
        this.#lastScroll = undefined;
        this.#clocks(task, "instant");
        await this.#say("result", "What should I repeat in this window?", gen).catch(() => null);
        if (!this.#stale(gen)) this.#finish(task, "asked");
        return;
      }
      // Right after the helper brought an app forward, the person never saw that window: a
      // named control there is the planner's to find, never pressed by name alone.
      if (
        (this.#mode !== "guide" || /^(?:please\s+)?find\s/i.test(task.text.trim())) &&
        !first.focusOnOtherDisplay &&
        first.yieldedFrom === undefined
      ) {
        const named = matchNamedControl(task.text, first.elements);
        // An omitted match may need a visual search, and two controls of one name need a look
        // at the screen: both go to the planner, which can see, instead of back to the person.
        if (named && named !== "ambiguous" && first.controlsComplete === true)
          return this.#instant(task, named, first, gen);
      }
    }
    this.#clocks(task, this.#mode === "guide" ? "guide" : "act");
    await this.#run(task, gen, first);
  }

  /**
   * An open whose name matched no app and nothing close to one, in a session that keeps the
   * follow-up record: the follow-up rule decides, not "I couldn't find an app".
   */
  #followUpMiss(
    plan: OpenPlan,
    name: string,
    apps: readonly AppEntry[] | null,
    text: string,
  ): Extract<OpenPlan, { kind: "ask" }> | null {
    if (!this.#deps.followUp || plan.kind !== "ask" || plan.end !== "not_found" || plan.choice)
      return null;
    if (apps === null || followUpOpen(text) === null) return null;
    // A near app name ("Photshop") means an app was meant: that answer stays as it was.
    const match = matchAppOn(name, apps, "", this.#platform);
    return match.kind === "none" && match.nearest.length === 0 ? plan : null;
  }

  /**
   * "Open Chapter 3" names no app here. The window the person has in front comes first, then the
   * one a recent request of this session opened; two that differ get one question, and with
   * neither the answer is the one it always was.
   */
  async #followUp(
    task: Task,
    plan: Extract<OpenPlan, { kind: "ask" }>,
    obs: ObserveFrame,
    gen: number,
  ): Promise<void> {
    const found = this.#deps.followUp!.resolve({
      app: obs.app,
      window: obs.window,
      chosen: obs.yieldedFrom === undefined,
      ...(obs.visibleWindows ? { windows: obs.visibleWindows.length } : {}),
      ...(obs.focusOnOtherDisplay ? { focusOnOtherDisplay: true } : {}),
    });
    switch (found.kind) {
      case "none":
        return isUnmatched(plan)
          ? this.#lookForName(task, plan, obs, gen)
          : this.#openPlan(task, plan, obs, gen);
      case "ask":
        return this.#askTarget(task, found.text, found.options, gen, found.recentAt);
      default:
        return this.#followUpRun(task, obs, found.target, found.kind, found.at, gen);
    }
  }

  /**
   * "Open X" where nothing on this Mac has even a close name: X may be a tab, a file or a button
   * in the window in front, so the planner looks for it instead of the request ending there.
   */
  async #lookForName(
    task: Task,
    plan: Extract<OpenPlan, { kind: "ask" }>,
    seen: ObserveFrame | null,
    gen: number,
  ): Promise<void> {
    const look = seen ?? (await this.#observe(task, gen, "persi", true));
    if (!look || this.#stale(gen) || task.finished) return;
    // A name nobody knows is never looked for in a terminal.
    if (offLimits(look.app.bundleId, this.#platform)) return this.#openPlan(task, plan, look, gen);
    task.resolved = plan.resolved;
    task.missing = plan.text;
    this.#feedback(task, onThisMachine(NO_SUCH_NAME, this.#platform));
    this.#clocks(task, "act");
    await this.#run(task, gen, look);
  }

  /** One short question about two windows, asked on this Mac; the next request may answer it. */
  async #askTarget(
    task: Task,
    text: string,
    options: readonly FollowUpTarget[],
    gen: number,
    recentAt: number = this.#deps.now(),
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    task.ended = "ambiguous";
    if (!task.clocks) this.#clocks(task, "instant");
    await this.#say("result", text, gen).catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    if (options.length === 2)
      this.#targetChoice = {
        request: task.text,
        original: task.original,
        options,
        at: this.#deps.now(),
        recentAt,
      };
    this.#finish(task, "asked");
  }

  /** The question, its names and its answer stay outside planner history. */
  /** Forget all names and identifiers at expiry. A late "yes" is still an answer, never a plan. */
  #expireWindow(): void {
    this.#cancelWindowExpiry?.();
    this.#cancelWindowExpiry = null;
    if (this.#windowChoice && !("expiredName" in this.#windowChoice))
      this.#windowChoice = retiredWindow(this.#windowChoice);
  }

  async #windowMessage(
    task: Task,
    text: string,
    gen: number,
    choice?: WindowQuestion,
  ): Promise<void> {
    task.local = true;
    task.committed = true;
    if (!task.clocks) this.#clocks(task, "instant");
    if (choice) {
      task.ended = "ambiguous";
      // Never accept an answer before the helper acknowledges the question.
      this.#windowChoice = retiredWindow(choice);
    }
    const said = await this.#say(choice ? "result" : "exact", text, gen, !!choice).catch(
      () => null,
    );
    if (this.#stale(gen) || task.finished) return;
    if (choice && said !== null) {
      this.#windowChoice = choice;
      this.#cancelWindowExpiry = this.#deps.after(CHOICE_TTL_MS, () => this.#expireWindow());
    }
    this.#finish(task, choice && said !== null ? "asked" : "refused");
  }

  async #showBar(task: Task, gen: number): Promise<void> {
    task.local = true;
    task.committed = true;
    this.#clocks(task, "instant");
    if (!(await this.#grantOk(task, gen))) return;
    const shown =
      this.#can("showInput") &&
      (await this.#deps.helper.request({ op: "showInput", hold: true }).catch(() => null));
    if (this.#stale(gen) || task.finished) return;
    if (!shown || "error" in shown || !shown.shown)
      return this.#windowMessage(
        task,
        "I couldn’t focus the bar. Use the Persi Jarvis mark to open it.",
        gen,
      );
    task.talked = true;
    this.#finish(task, "done");
  }

  async #proposeWindow(
    task: Task,
    request: NonNullable<ReturnType<typeof windowRequest>>,
    gen: number,
  ): Promise<void> {
    task.local = true;
    this.#clocks(task, "instant");
    await this.#awaitSpeech(task, gen);
    if (this.#stale(gen) || task.finished || !(await this.#grantOk(task, gen))) return;
    task.committed = true;
    const listed = await this.#deps.helper.request({ op: "windowTargets" }).catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    if (!listed || "error" in listed) return this.#windowMessage(task, NO_WINDOW, gen);
    if ("withheld" in listed) {
      // With one app shared, a protected app in front reads as any other app here too.
      const why = this.#outsideReason(listed.withheld) ?? listed.withheld;
      task.withheld = why;
      return this.#windowMessage(task, withheldText(why, this.#share, this.#platform), gen);
    }
    // With one app shared, only that app's windows are offered or brought forward.
    const windows = listed.windows.filter((entry) => this.#inScope(entry.app.bundleId));
    const { options, ask } = proposeWindow(
      request,
      { ...listed, windows },
      this.#deps.followUp?.latestWindow() ?? null,
    );
    const first = options[0];
    if (!first) return this.#windowMessage(task, NO_WINDOW, gen);
    const question: WindowQuestion = {
      at: this.#deps.now(),
      ticket: listed.id,
      action: request.action,
      options,
    };
    if (ask) return this.#windowMessage(task, askWindow(options), gen, question);
    return this.#selectWindow(task, question, first, gen);
  }

  async #selectWindow(
    task: Task,
    choice: WindowQuestion,
    pick: WindowTarget | "reply",
    gen: number,
  ): Promise<void> {
    task.local = true;
    if (!task.clocks) this.#clocks(task, "instant");
    if (!(await this.#cleared(task, gen))) return;
    task.committed = true;
    const age = this.#deps.now() - choice.at;
    const target = pick === "reply" ? choice.action : pick.windowId;
    if (
      age < 0 ||
      age >= CHOICE_TTL_MS ||
      (typeof target !== "number" && target !== "bigger" && target !== "smaller")
    )
      return this.#windowMessage(task, WINDOW_CHANGED, gen);
    const result = await this.#deps.helper
      .request({ op: "selectWindow", ticket: choice.ticket, target })
      .catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    if (!result || "error" in result || !result.selected)
      return this.#windowMessage(task, WINDOW_CHANGED, gen);
    if (pick === "reply") {
      task.talked = true;
      return this.#finish(task, "done");
    }
    // No yield and no retry on another window. Native input independently checks the bound
    // observation again, including its AX window id and frame, immediately before the change.
    task.windowDeadline = choice.at + CHOICE_TTL_MS;
    task.yieldSpent = true;
    const obs = await this.#observe(task, gen, undefined, this.#can("focusFrame") ? "focus" : true);
    if (!obs || this.#stale(gen) || task.finished) return;
    if (!sameTarget(pick, obs) || this.#deps.now() - choice.at >= CHOICE_TTL_MS)
      return this.#windowMessage(task, WINDOW_CHANGED, gen);
    const name = spokenName(pick.app.name);
    task.yieldedTo = name;
    task.note = "I " + WINDOW_DONE_IN[choice.action].replace("{app}", () => name) + ".";
    task.opened = followUpTarget(obs.app, obs.window, null, this.#platform);
    return this.#instant(task, { lines: ["window " + choice.action] }, obs, gen);
  }

  /** The person picked one of two windows: the request asked about runs there, and only there. */
  async #followUpAnswer(
    task: Task,
    choice: TargetChoice,
    picked: FollowUpTarget,
    gen: number,
  ): Promise<void> {
    task.text = choice.request;
    task.original = choice.original;
    const obs = await this.#observe(task, gen, "persi", true);
    if (!obs || this.#stale(gen) || task.finished) return;
    const source = picked === choice.options[0] ? "focus" : "recent";
    // A recent window is dated from when it was confirmed; the front one from now.
    const at = source === "recent" ? choice.recentAt : this.#deps.now();
    if (this.#fits(picked, obs))
      return this.#followUpRun(task, obs, this.#merged(picked, obs), source, at, gen);
    if (picked.bundleId.toLowerCase() !== obs.app.bundleId.toLowerCase())
      return this.#bringForward(task, picked, source, at, obs, gen);
    // The same app shows another window: Persi cannot raise one window by itself.
    return this.#askTarget(task, windowText(picked), [], gen);
  }

  /**
   * The front window is in the picture and is the target's, or the helper said it is the app's
   * one window here. No window here, or focus on another display, never fits.
   */
  #fits(target: FollowUpTarget, obs: ObserveFrame): boolean {
    if (obs.window === null || obs.focusOnOtherDisplay) return false;
    const same = sameWindow(target, obs.app, obs.window, this.#platform);
    return same === true || (same === null && obs.visibleWindows?.length === 1);
  }

  /** The front window as a target, keeping the workspace the record knew when it is that window. */
  #merged(target: FollowUpTarget, obs: ObserveFrame): FollowUpTarget {
    const shown = followUpTarget(obs.app, obs.window, null, this.#platform);
    return {
      ...shown,
      workspace:
        shown.workspace ??
        (sameWindow(target, obs.app, obs.window, this.#platform) === true
          ? target.workspace
          : null),
    };
  }

  /**
   * The recent target's app is not in front: it is opened by bundle id through the same gate as
   * every open, then looked at again. Its window must be the one the record names; any other
   * window is named back to the person, never acted in.
   */
  async #bringForward(
    task: Task,
    target: FollowUpTarget,
    source: "focus" | "recent",
    at: number,
    obs: ObserveFrame,
    gen: number,
  ): Promise<void> {
    task.committed = true;
    if (!task.clocks) this.#clocks(task, "act");
    const line = openLine({
      command: { verb: "open", name: target.bundleId },
      canonical: `open ${quoteText(spokenName(target.app))}`,
    });
    this.#parsed(task, line);
    const turn: Turn = { ...this.#newTurn(obs), planned: false };
    await this.#process(task, turn, { line, decision: null }, gen);
    if (this.#stale(gen) || task.finished) return;
    if (turn.halted || task.steps.at(-1) !== "proven") {
      if (!turn.said)
        await this.#say("exact", `I couldn't bring ${target.app} to the front.`, gen).catch(
          () => null,
        );
      if (!this.#stale(gen) && !task.finished)
        this.#finish(task, task.steps.includes("unknown") ? "unverified" : "failed");
      return;
    }
    const look = await this.#observe(task, gen);
    if (!look || this.#stale(gen) || task.finished) return;
    if (!this.#fits(target, look)) return this.#askTarget(task, windowText(target), [], gen);
    return this.#followUpRun(task, look, this.#merged(target, look), source, at, gen);
  }

  /** The planner takes the request in that window, told only that it is a follow-up there. */
  async #followUpRun(
    task: Task,
    obs: ObserveFrame,
    target: FollowUpTarget,
    source: "focus" | "recent",
    at: number,
    gen: number,
  ): Promise<void> {
    task.followUp = { target, source, at };
    if (!task.clocks) this.#clocks(task, "act");
    return this.#run(task, gen, obs);
  }

  /** "Start over": the follow-up record and the earlier requests go; nothing else changes. */
  async #forget(task: Task, gen: number): Promise<void> {
    task.committed = true;
    task.local = true;
    task.talked = true;
    this.#clocks(task, "instant");
    this.#deps.followUp?.clear();
    this.#recent.splice(0);
    this.#lastSaid = "";
    this.#targetChoice = null;
    this.#choice = null;
    await this.#say("result", "OK. I forgot the earlier requests.", gen).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, "done");
  }

  /**
   * The follow-up record keeps what this request proved in front. Any other ended request, a
   * failed open among them, takes a place with no target, so the record holds the last requests.
   */
  #rememberTarget(task: Task, outcome: ActionOutcome): void {
    const record = this.#deps.followUp;
    if (!record || this.#closed) return;
    if (outcome === "done" && !task.withheld && (task.followUp || task.opened)) {
      if (task.followUp) record.confirm(task.followUp.target);
      if (
        task.opened &&
        (!task.followUp ||
          task.opened.bundleId.toLowerCase() !== task.followUp.target.bundleId.toLowerCase())
      )
        record.confirm(task.opened);
      return;
    }
    record.fail();
  }

  /**
   * A file request's words with a protected app in front that settled as no site visit: refused
   * as the look there is, before anything in the window brought forward is planned or opened.
   */
  async #behindProtected(task: Task, gen: number): Promise<void> {
    task.local = true;
    task.withheld = "denied_app";
    this.#clocks(task, "instant");
    await this.#say("exact", WITHHELD_TEXT.denied_app, gen).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
  }

  /** Says a quick answer and ends the request; the front app's name comes from a look with no elements. */
  async #quickAnswer(
    task: Task,
    kind: "hearing" | "clock" | "date" | "math" | "convert" | "frontApp" | "speed",
    text: string,
    gen: number,
  ): Promise<void> {
    task.local = true;
    task.talked = true;
    this.#clocks(task, "instant");
    let line = text;
    if (kind === "frontApp") {
      const look = await this.#observe(task, gen, "persi", false);
      if (!look || this.#stale(gen) || task.finished) return;
      line = frontAppAnswer(look.app.name);
    }
    await this.#say("result", line, gen).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, "done");
  }

  // ---------------------------------------------------------------------------------------------
  // Running tests in VS Code: no model

  /**
   * Runs VS Code's own test command for `scope` in the window of the first look, waits for a
   * result of that run and says it; asks when the words name no scope. Every key goes through the
   * usual gate. VS Code's accessibility switch is put back on every way out, unless a newer
   * routine took over: it puts the switch back itself. `asked` is the question this request
   * answers, and binds it to the file that question was about.
   */
  async #runTests(
    task: Task,
    scope: RunTestsScope | null,
    first: ObserveFrame,
    named: boolean,
    gen: number,
    asked: TestsAsk | null = null,
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    task.tests = { named, snapshot: null };
    this.#clocks(task, "instant");
    const mine = ++this.#testsRuns;
    try {
      await this.#testRun(task, scope, first, gen, asked);
    } finally {
      if (this.#testsRuns === mine) {
        try {
          void this.#deps.helper.request({ op: "labels", end: true }).catch(() => null);
        } catch {
          // No pipe: the helper puts the switch back when its session ends.
        }
      }
    }
  }

  /**
   * Reads the window, checks it, shows the Testing view, puts the keyboard in the editor, checks
   * again right before the chord, sends it and waits for a steady result. Nothing is pressed after
   * the result.
   */
  async #testRun(
    task: Task,
    scope: RunTestsScope | null,
    first: ObserveFrame,
    gen: number,
    asked: TestsAsk | null,
  ): Promise<void> {
    const read = await this.#testWindow(task, first, gen);
    if (read.kind === "gone") return;
    if (read.kind === "stop") return this.#testsEnd(task, read.text, read.outcome, gen);
    let snapshot = read.snapshot;
    if (asked && (snapshot.file !== asked.file || snapshot.workspace !== asked.workspace))
      return this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "asked", gen);
    // The file the run is for, fixed here: the read right before the keys must still show it.
    const file = snapshot.file;
    if (scope === null)
      return this.#testsQuestion(task, TEST_TEXT.askScope, ["file", "all"], first, snapshot, gen);
    const check = preflight(snapshot, scope);
    if (check.kind === "stop") return this.#testsEnd(task, check.text, check.end, gen);
    if (check.kind === "ask")
      return this.#testsQuestion(task, check.text, check.options, first, snapshot, gen);
    // The Testing view goes up before the run, so nothing is pressed once the result is in.
    let shownBefore = snapshot.testingShown;
    if (!shownBefore) {
      const shown = await this.#showTesting(task, first, snapshot, gen);
      if (shown === "gone") return;
      if (shown === "unshown") {
        // The tab was pressed but the view never read as shown: the keyboard may have moved, so
        // the read from before the press is not used.
        const fresh = await this.#testLabels(task, gen);
        if (fresh === "gone") return;
        if (fresh === null) return this.#testsEnd(task, TEST_TEXT.unreadable, "failed", gen);
        if (!sameTestWindow(first, fresh))
          return this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "failed", gen);
        snapshot = this.#testRead(task, fresh);
      } else if (shown !== "skipped") {
        shownBefore = true;
        snapshot = shown;
      }
    }
    const ready = await this.#testReady(task, first, snapshot, scope, gen);
    if (ready === null) return;
    let retried = false;
    for (;;) {
      const chord = await this.#testChord(task, first, scope, file, gen);
      if (chord === null) return;
      // What was on screen right before the keys: only a run that is new since then is a result.
      const waited = await this.#testWait(task, first, chord.before, chord.since, gen);
      if (!waited) return;
      if ("end" in waited) return this.#testsEnd(task, waited.end, "unverified", gen);
      // VS Code answered the keys.
      this.#provenStep(task, chord.step);
      const { progress, now } = waited;
      switch (progress.kind) {
        case "notFound": {
          // Tests may not be discovered until the Testing view was open once. When it could not
          // be shown before the run, show it now and try the same keys one more time. A notice
          // that was there before the keys is the answer as it stands.
          if (!retried && !shownBefore && !waited.stale) {
            retried = true;
            const shown = await this.#showTesting(task, first, now, gen);
            if (shown === "gone") return;
            if (typeof shown === "object") {
              shownBefore = true;
              const again = await this.#testReady(task, first, shown, scope, gen);
              if (again === null) return;
              continue;
            }
          }
          task.ended = "not_found";
          return this.#testsEnd(task, notFoundText(progress.where, scope, now), "asked", gen);
        }
        case "error":
          return this.#testsEnd(task, cutText(progress.text, 200), "failed", gen);
        case "ended":
          return this.#testsEnd(task, TEST_TEXT.ended, "unverified", gen);
        case "counts":
          return this.#testsEnd(task, countsText(progress.passed, progress.total), "done", gen);
        case "result":
          // A failing test is still a request done: it was to run the test and say how it went.
          return this.#testsEnd(
            task,
            resultText(progress.rows, scope, now, { named: task.tests?.named ?? false }),
            "done",
            gen,
          );
      }
    }
  }

  /**
   * The first read of the window, or a read right before the keys: tried again while it gives no
   * ready labels, since VS Code may still be publishing its window. The read, a last sentence, or
   * gone when the request ended.
   */
  async #testWindow(task: Task, first: ObserveFrame, gen: number): Promise<TestStep> {
    for (let read = 0; read < TEST_FIRST_READS; read++) {
      if (read > 0) {
        await new Promise<void>((resolve) => this.#deps.after(TEST_POLL_MS, resolve));
        if (this.#stale(gen) || task.finished) return TEST_GONE;
      }
      const reply = await this.#testLabels(task, gen);
      if (reply === "gone") return TEST_GONE;
      if (reply === null) continue;
      if (!sameTestWindow(first, reply)) return TEST_MOVED;
      return { kind: "ok", snapshot: this.#testRead(task, reply) };
    }
    return { kind: "stop", text: TEST_TEXT.unreadable, outcome: "failed" };
  }

  /** A read of the routine's own window, kept so what the routine says names its workspace. */
  #testRead(task: Task, reply: LabelsReply): TestSnapshot {
    const snapshot = readTestLabels(reply);
    if (task.tests) task.tests.snapshot = snapshot;
    return snapshot;
  }

  /**
   * The checks before the keys on `snapshot`, with the keyboard brought to the editor when it is
   * elsewhere and the checks run again on the read after that. The snapshot to send the keys on,
   * or null when the request ended here.
   */
  async #testReady(
    task: Task,
    first: ObserveFrame,
    snapshot: TestSnapshot,
    scope: RunTestsScope,
    gen: number,
  ): Promise<TestSnapshot | null> {
    let now = snapshot;
    for (let round = 0; ; round++) {
      const check = preflight(now, scope);
      if (check.kind === "go") return now;
      if (check.kind === "stop") {
        await this.#testsEnd(task, check.text, check.end, gen);
        return null;
      }
      if (check.kind === "ask") {
        await this.#testsQuestion(task, check.text, check.options, first, now, gen);
        return null;
      }
      if (round > 0) {
        await this.#testsEnd(task, TEST_TEXT.noFocus, "refused", gen);
        return null;
      }
      const focused = await this.#testFocus(task, first, now, gen);
      if (focused.kind === "gone") return null;
      if (focused.kind === "stop") {
        await this.#testsEnd(task, focused.text, focused.outcome, gen);
        return null;
      }
      now = focused.snapshot;
    }
  }

  /** The routine's sentence, naming the workspace once its window was read. */
  #testsText(task: Task, text: string): string {
    const where = task.tests;
    return where?.snapshot ? inWorkspace(text, where.snapshot, where.named) : text;
  }

  /** Says the routine's last sentence and ends the request with `outcome`. */
  async #testsEnd(task: Task, text: string, outcome: ActionOutcome, gen: number): Promise<void> {
    task.local = true;
    if (!task.clocks) this.#clocks(task, "instant");
    if (outcome === "asked") task.ended ??= "asked";
    await this.#say(
      outcome === "done" ? "result" : "exact",
      this.#testsText(task, text),
      gen,
    ).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, outcome);
  }

  /**
   * Asks which tests to run; the next request may answer with no model, in the same window and
   * file only.
   */
  async #testsQuestion(
    task: Task,
    text: string,
    options: readonly RunTestsScope[],
    first: ObserveFrame,
    snapshot: TestSnapshot,
    gen: number,
  ): Promise<void> {
    task.ended = "asked";
    await this.#say("result", this.#testsText(task, text), gen).catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    if (first.window !== null)
      this.#testsAsk = {
        options,
        at: this.#deps.now(),
        pid: first.app.pid,
        windowId: first.window.id,
        file: snapshot.file,
        workspace: snapshot.workspace,
      };
    this.#finish(task, "asked");
  }

  /** One gated `labels` read: null when it gave no ready labels, `gone` when the request ended. */
  async #testLabels(task: Task, gen: number): Promise<LabelsReply | null | "gone"> {
    if (!(await this.#grantOk(task, gen))) return "gone";
    const reply = await this.#deps.helper
      .request({
        op: "labels",
        marks: TEST_LABEL_MARKS,
        flags: TEST_LABEL_FLAGS,
        skips: TEST_LABEL_SKIPS,
      })
      .catch(() => null);
    if (this.#stale(gen) || task.finished) return "gone";
    if (
      reply &&
      (("error" in reply && (reply.error === "stopped" || reply.error === "cancelled")) ||
        ("withheld" in reply && reply.withheld === "stopped"))
    ) {
      this.#finish(task, "stopped");
      return "gone";
    }
    if (!reply || "error" in reply || "withheld" in reply || "ended" in reply || !reply.ready)
      return null;
    return reply;
  }

  /** A line the routine made, run through the same gate as every local command. */
  async #testLine(
    task: Task,
    look: ObserveFrame,
    line: ParsedLine,
    gen: number,
    activity?: string,
  ): Promise<{ readonly turn: Turn; readonly step: number }> {
    const turn: Turn = {
      ...this.#newTurn(look),
      planned: false,
      ownProof: true,
      ...(activity === undefined ? {} : { activity }),
    };
    const step = task.steps.length;
    this.#parsed(task, line);
    await this.#process(task, turn, { line, decision: null }, gen);
    return { turn, step };
  }

  /** `press #N` on a control of `look`, through the gate; null when the line does not parse. */
  async #testPress(
    task: Task,
    look: ObserveFrame,
    element: ScreenElement,
    gen: number,
  ): Promise<{ readonly turn: Turn; readonly step: number } | null> {
    const text = `press #${element.n}`;
    const parsed = parseCommandLine(text, look.frame, {
      elements: look.elements.map(({ n }) => n),
      capabilities: this.#capabilities,
    });
    if (parsed.kind !== "command") return null;
    return this.#testLine(task, look, { ...parsed, line: text }, gen);
  }

  /** A step the routine saw take effect in VS Code's own labels. */
  #provenStep(task: Task, step: number): void {
    if (task.steps[step] === "unproven") task.steps[step] = "proven";
  }

  /** Where a step starts in the task's refusals, for `#testsHalted`. */
  #testMark(task: Task): TestMark {
    return { refusals: task.refusals.length };
  }

  /**
   * What to say when a routine step did not go in, from what the gate and the helper said: `mark`
   * is where the step started in the task's refusals, so an earlier step's refusal is never read.
   */
  #testsHalted(task: Task, fallback: string, mark: TestMark): TestStep {
    const last = task.history.at(-1);
    if (last?.outcome === "unknown_effect")
      return {
        kind: "stop",
        text: last.reason === "chord_not_pending" ? TEST_TEXT.noShortcut : UNSURE_TEXT,
        outcome: "unverified",
      };
    // Someone's half-typed shortcut was waiting in VS Code: the helper posted nothing.
    if (last?.outcome === "refused" && last.reason === "chord_pending")
      return { kind: "stop", text: TEST_TEXT.chordBusy, outcome: "refused" };
    // The helper could not tell whether a shortcut was half-typed: it posted nothing.
    if (last?.outcome === "refused" && last.reason === "chord_unknown")
      return { kind: "stop", text: TEST_TEXT.chordUnread, outcome: "refused" };
    if (task.steps.includes("unknown"))
      return { kind: "stop", text: UNSURE_TEXT, outcome: "unverified" };
    const code = task.refusals.length > mark.refusals ? task.refusals.at(-1) : undefined;
    if (code === "terminal") return { kind: "stop", text: TEST_TEXT.terminal, outcome: "refused" };
    if (code === "app_changed" || code === "persi_front")
      return { kind: "stop", text: TEST_WINDOW_CHANGED_TEXT, outcome: "failed" };
    return { kind: "stop", text: fallback, outcome: "refused" };
  }

  /** Puts the keyboard in the editor by pressing the active file's own tab, then reads again. */
  async #testFocus(
    task: Task,
    first: ObserveFrame,
    snapshot: TestSnapshot,
    gen: number,
  ): Promise<TestStep> {
    const blocked: TestStep = {
      kind: "stop",
      text: snapshot.terminalFocused ? TEST_TEXT.terminal : TEST_TEXT.noFocus,
      outcome: "refused",
    };
    const look = await this.#observe(task, gen, undefined, true);
    if (!look || this.#stale(gen) || task.finished) return TEST_GONE;
    if (!sameTestWindow(first, look)) return TEST_MOVED;
    const tab = editorTab(look.elements, snapshot);
    if (!tab) return blocked;
    const mark = this.#testMark(task);
    const pressed = await this.#testPress(task, look, tab, gen);
    if (this.#stale(gen) || task.finished) return TEST_GONE;
    if (!pressed) return blocked;
    if (pressed.turn.halted || task.steps[pressed.step] !== "unproven")
      return this.#testsHalted(task, blocked.text, mark);
    for (let read = 0; read < TEST_READ_MISSES; read++) {
      if (read > 0) {
        await new Promise<void>((resolve) => this.#deps.after(TEST_POLL_MS, resolve));
        if (this.#stale(gen) || task.finished) return TEST_GONE;
      }
      const reply = await this.#testLabels(task, gen);
      if (reply === "gone") return TEST_GONE;
      if (!reply) continue;
      if (!sameTestWindow(first, reply)) return TEST_MOVED;
      const now = this.#testRead(task, reply);
      if (now.editorFocused) {
        this.#provenStep(task, pressed.step);
        return { kind: "ok", snapshot: now };
      }
    }
    return blocked;
  }

  /**
   * Reads the window once more and sends the scope's chord on a fresh look of the same window,
   * only while that read still passes every check: the same `file` for a run in one file, nothing
   * unsaved, no run going, the keyboard in the editor. The read, the step index and the wall-clock
   * time the keys went out, or null when the request ended.
   */
  async #testChord(
    task: Task,
    first: ObserveFrame,
    scope: RunTestsScope,
    file: string,
    gen: number,
  ): Promise<{
    readonly before: TestSnapshot;
    readonly step: number;
    readonly since: number;
  } | null> {
    const read = await this.#testWindow(task, first, gen);
    if (read.kind === "gone") return null;
    if (read.kind === "stop") {
      await this.#testsEnd(task, read.text, read.outcome, gen);
      return null;
    }
    const before = read.snapshot;
    // Another tab came up since the first read: the keys would run tests nobody asked about.
    if (scope !== "all" && before.file !== file) {
      await this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "failed", gen);
      return null;
    }
    const check = preflight(before, scope);
    if (check.kind === "stop") {
      await this.#testsEnd(task, check.text, check.end, gen);
      return null;
    }
    if (check.kind === "ask") {
      await this.#testsQuestion(task, check.text, check.options, first, before, gen);
      return null;
    }
    if (check.kind === "focus") {
      await this.#testsEnd(task, TEST_TEXT.noFocus, "refused", gen);
      return null;
    }
    // From here only the look and the gate the chord needs come before the keys.
    const look = await this.#observe(
      task,
      gen,
      undefined,
      this.#can("focusFrame") ? "focus" : false,
    );
    if (!look || this.#stale(gen) || task.finished) return null;
    if (!sameTestWindow(first, look)) {
      await this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "failed", gen);
      return null;
    }
    // VS Code's run label is wall-clock time, so the keys are timed on the same clock.
    const since = (this.#deps.wallClock ?? Date.now)();
    const mark = this.#testMark(task);
    const { turn, step } = await this.#testLine(
      task,
      look,
      chordLine(scope),
      gen,
      TEST_ACTIVITY[scope],
    );
    if (this.#stale(gen) || task.finished) return null;
    if (turn.halted || task.steps[step] !== "unproven") {
      const stop = this.#testsHalted(task, TEST_TEXT.noFocus, mark);
      if (stop.kind === "stop") await this.#testsEnd(task, stop.text, stop.outcome, gen);
      return null;
    }
    return { before, step, since };
  }

  /**
   * Reads the window until the run started by the keys has an answer: a result, the counts or a
   * run that ended the same on two reads in a row, no tests, or an error. An answer no running
   * state could contradict must stay the same for 2 s. A "no tests" notice that was on screen
   * before the keys is the answer once 10 s of good reads show no run and nothing new in Test
   * Results; `stale` marks it. `end` is the sentence when none came in time (a result read but not
   * confirmed at the deadline has its own), nothing ran for a while after the run was seen, or the
   * window could not be read; null when the request ended here.
   */
  async #testWait(
    task: Task,
    first: ObserveFrame,
    before: TestSnapshot,
    since: number,
    gen: number,
  ): Promise<
    | {
        readonly progress: Exclude<RunProgress, { kind: "waiting" }>;
        readonly now: TestSnapshot;
        readonly stale?: true;
      }
    | { readonly end: string }
    | null
  > {
    const deadline = testDeadline(this.#deps.now(), task.startedAt);
    let sawRunning = false;
    // Whether the last good read showed tests running: only then is "still running" true.
    let lastRunning = false;
    let misses = 0;
    // Good reads in a row with nothing running and no answer, once a run was seen.
    let idle = 0;
    // An answer read once: it counts only when a later read says the same.
    let held: TestAnswer | null = null;
    let heldAt = 0;
    let lastRead = false;
    // When the good reads in a row since the last miss began.
    let goodSince: number | null = null;
    for (;;) {
      const left = deadline - this.#deps.now();
      if (left <= 0) {
        if (held === null) return { end: lastRunning ? TEST_TEXT.timeout : TEST_TEXT.noResult };
        // An answer read just before the deadline gets one more read to confirm it. A run that
        // ended with nothing to read is no result to name.
        if (lastRead)
          return {
            end: held.progress.kind === "ended" ? TEST_TEXT.noResult : TEST_TEXT.unconfirmed,
          };
        lastRead = true;
      }
      await new Promise<void>((resolve) =>
        this.#deps.after(left > 0 ? Math.min(TEST_POLL_MS, left) : TEST_POLL_MS, resolve),
      );
      if (this.#stale(gen) || task.finished) return null;
      const reply = await this.#testLabels(task, gen);
      if (reply === "gone") return null;
      if (reply && !sameTestWindow(first, reply)) return { end: TEST_WINDOW_CHANGED_WHILE_TEXT };
      if (reply === null || !reply.complete) {
        held = null;
        lastRunning = false;
        idle = 0;
        goodSince = null;
        if (++misses >= TEST_READ_MISSES) return { end: TEST_TEXT.noResult };
        continue;
      }
      misses = 0;
      goodSince ??= this.#deps.now();
      const now = this.#testRead(task, reply);
      lastRunning = now.runActive;
      sawRunning ||= now.runActive;
      const progress = runProgress(before, now, sawRunning, since);
      if (progress.kind === "result" || progress.kind === "counts" || progress.kind === "ended") {
        idle = 0;
        const answer: TestAnswer = { progress, now };
        const at = this.#deps.now();
        if (held !== null && sameTestAnswer(held, answer)) {
          const steady =
            progress.kind !== "result" || !now.signals || !held.now.signals
              ? at - heldAt >= TEST_STEADY_MS
              : true;
          if (steady) return answer;
          continue;
        }
        held = answer;
        heldAt = at;
        continue;
      }
      held = null;
      if (progress.kind !== "waiting") return { progress, now };
      // A "no tests" notice from before the keys hides the same notice after them: VS Code shows
      // it again and starts no run, so after a while with no run seen, the notice is the answer.
      if (
        !sawRunning &&
        this.#deps.now() - goodSince >= TEST_NOTICE_MS &&
        now.run === before.run &&
        now.older === before.older &&
        (now.notice === "here" || now.notice === "file" || now.notice === "workspace")
      )
        return { progress: { kind: "notFound", where: now.notice }, now, stale: true };
      if (now.running) idle = 0;
      else if (sawRunning && ++idle >= TEST_IDLE_READS) return { end: TEST_TEXT.noResult };
    }
  }

  /**
   * Shows the Testing view through its tab and waits until it is up: the read with it shown,
   * `skipped` when nothing was pressed (no tab, or the press was refused), `unshown` when the press
   * went in but the view never read as shown, `gone` when the request ended. A change of
   * window or an unknown effect stops the request.
   */
  async #showTesting(
    task: Task,
    first: ObserveFrame,
    snapshot: TestSnapshot,
    gen: number,
  ): Promise<TestSnapshot | "skipped" | "unshown" | "gone"> {
    const look = await this.#observe(task, gen, undefined, true);
    if (!look || this.#stale(gen) || task.finished) return "gone";
    if (!sameTestWindow(first, look)) {
      await this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "failed", gen);
      return "gone";
    }
    const tab = testingTab(look.elements, snapshot);
    if (!tab) return "skipped";
    const mark = this.#testMark(task);
    const pressed = await this.#testPress(task, look, tab, gen);
    if (this.#stale(gen) || task.finished) return "gone";
    if (!pressed) return "skipped";
    if (
      task.steps[pressed.step] === "unknown" ||
      task.history.at(-1)?.outcome === "unknown_effect"
    ) {
      const stop = this.#testsHalted(task, TEST_TEXT.noFocus, mark);
      if (stop.kind === "stop") await this.#testsEnd(task, stop.text, stop.outcome, gen);
      return "gone";
    }
    if (pressed.turn.halted || task.steps[pressed.step] !== "unproven") return "skipped";
    let shown: TestSnapshot | null = null;
    const until = this.#deps.now() + TESTING_SHOW_MS;
    // Wait for the view, and for an old "no tests" notice to go: a notice still there would hide
    // a second miss.
    while (this.#deps.now() < until && !(shown && shown.notice === "none")) {
      await new Promise<void>((resolve) => this.#deps.after(TEST_POLL_MS, resolve));
      if (this.#stale(gen) || task.finished) return "gone";
      const reply = await this.#testLabels(task, gen);
      if (reply === "gone") return "gone";
      if (!reply) continue;
      if (!sameTestWindow(first, reply)) {
        await this.#testsEnd(task, TEST_WINDOW_CHANGED_TEXT, "failed", gen);
        return "gone";
      }
      const now = this.#testRead(task, reply);
      if (now.testingShown) shown = now;
    }
    if (!shown) return "unshown";
    this.#provenStep(task, pressed.step);
    return shown;
  }

  /**
   * The pending question about a tie, taken by the next request whether it answers it or not, and
   * only for a while: a later request never answers an old question.
   */
  #takeChoice(): PendingChoice | null {
    const choice = this.#choice;
    this.#choice = null;
    return choice && this.#deps.now() - choice.at <= CHOICE_TTL_MS ? choice : null;
  }

  /** The pending question about which tests to run, taken like a question about a tie. */
  #takeTestsAsk(): TestsAsk | null {
    const ask = this.#testsAsk;
    this.#testsAsk = null;
    return ask && this.#deps.now() - ask.at <= CHOICE_TTL_MS ? ask : null;
  }

  /**
   * The answer to a question about two open apps for one spoken window place: the same places,
   * run again on this Mac with that ask pinned to the app the person picked. No model hears it.
   */
  async #placeAnswer(
    task: Task,
    choice: PlaceChoice,
    answer: NonNullable<ReturnType<typeof answerChoice>>,
    obs: ObserveFrame,
    gen: number,
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    this.#clocks(task, "instant");
    const results: ParsedLine[] = [];
    for (const [i, ask] of choice.place.entries()) {
      const line = formatPlace(ask);
      const parsed = parseCommandLine(line, obs.frame, {
        elements: obs.elements.map(({ n }) => n),
        capabilities: this.#capabilities,
      });
      if (parsed.kind !== "place" || !("bundleId" in answer)) {
        // The helper changed since the question: never guess, and never send it to the planner.
        task.ended = "asked";
        await this.#say("exact", "I couldn't move that window. Say it again.", gen).catch(
          () => null,
        );
        if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
        return;
      }
      // The written line never holds a bundle id: the picked apps are pinned beside it.
      const chosen = i === choice.step ? answer.bundleId : ask.chosen;
      const place = chosen === undefined ? parsed.place : { ...parsed.place, chosen };
      results.push({ ...parsed, place, line });
    }
    return this.#runLocal(task, results, obs, gen, "layout");
  }

  /** A plan on partial speech that never became the request gives its question back. */
  #restoreChoice(task: Task): void {
    if (task.choice && this.#choice === null) this.#choice = task.choice;
    if (task.testsAsk && this.#testsAsk === null) this.#testsAsk = task.testsAsk;
    if (task.targetChoice && this.#targetChoice === null) this.#targetChoice = task.targetChoice;
  }

  /** The question about two windows, taken like `#takeChoice`, and only while it is fresh. */
  #takeTargetChoice(): TargetChoice | null {
    const choice = this.#targetChoice;
    this.#targetChoice = null;
    return choice && this.#deps.now() - choice.at <= CHOICE_TTL_MS ? choice : null;
  }

  /** Where names come from for this request: the helper's index, Persi's projects, folders. */
  #lookup(gen: number, front: string): OpenLookup {
    return {
      front,
      apps: () => this.#appIndex(gen),
      projects: () => this.#projectList(gen),
      folders: (query) => this.#folderSearch(gen, query),
      folderOpen: this.#can("folders"),
      ...(this.#platform === "windows"
        ? { platform: this.#platform, home: this.#deps.files?.home ?? "" }
        : {}),
    };
  }

  /** Where a file request looks: the app and window in front, Persi's projects, the disk. */
  #fileLookup(gen: number, look: ObserveFrame): FileLookup {
    const files = this.#deps.files;
    return {
      front: { bundleId: look.app.bundleId, name: look.app.name },
      title: look.window?.title ?? null,
      document: look.window?.document ?? null,
      home: files?.home ?? "",
      fileOpen: this.#can("files") && files !== undefined,
      apps: () => this.#appIndex(gen),
      projects: () => this.#projectList(gen),
      fs: files?.reader ?? { kind: async () => null, read: async () => null },
      ...(this.#platform === "windows" ? { platform: this.#platform } : {}),
    };
  }

  /**
   * A settled file request: ask about a tie or say what was not found, else open the one file
   * through the same gate as every command. No model hears the request.
   */
  async #filePlan(
    task: Task,
    plan: Exclude<FilePlan, { kind: "pass" }>,
    look: ObserveFrame,
    gen: number,
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    task.resolved = plan.resolved;
    this.#clocks(task, "instant");
    if (plan.kind === "ask") {
      task.ended = plan.end;
      await this.#say(plan.end === "ambiguous" ? "result" : "exact", plan.text, gen).catch(
        () => null,
      );
      if (this.#stale(gen) || task.finished) return;
      if (plan.choice) this.#choice = { ...plan.choice, at: this.#deps.now() };
      return this.#finish(task, "asked");
    }
    return this.#runLocal(task, [openLine(plan.step)], look, gen, "open");
  }

  /** The app index, asked with `since` so an unchanged index costs one short answer. */
  async #appIndex(gen: number): Promise<readonly AppEntry[] | null> {
    if (!this.#can("apps")) return null;
    const since = this.#apps?.generation;
    const reply = await this.#deps.helper
      .request({ op: "apps", ...(since === undefined ? {} : { since }) })
      .catch(() => null);
    if (this.#stale(gen)) return null;
    if (!reply || "error" in reply) return this.#apps?.entries ?? null;
    if ("unchanged" in reply) return this.#apps?.entries ?? null;
    this.#apps = { generation: reply.generation, entries: reply.apps };
    return reply.apps;
  }

  /** Persi's projects on this Mac, on the live grant; empty when they cannot be had. */
  async #projectList(gen: number): Promise<readonly LiveAgentProject[]> {
    if (this.#share?.kind !== "screen") return [];
    const now = this.#deps.now();
    if (this.#projects && now - this.#projects.at < PROJECTS_TTL_MS) return this.#projects.list;
    const grant = this.#deps.grants.grant;
    if (!grant || !this.#deps.server.projects) return [];
    const answer = await this.#deps.server.projects(grant.session).catch(() => null);
    if (this.#stale(gen) || !answer?.ok) return [];
    this.#projects = { at: now, list: answer.value.projects };
    return answer.value.projects;
  }

  /** Folders whose name holds `query`, from the helper; empty without the capability. */
  async #folderSearch(gen: number, query: string): Promise<readonly LiveAgentFolderEntry[]> {
    if (!this.#can("folders")) return [];
    const reply = await this.#deps.helper
      .request({ op: "folders", query, limit: FOLDER_LOOKUP_LIMIT })
      .catch(() => null);
    if (this.#stale(gen) || !reply || "error" in reply) return [];
    return reply.folders;
  }

  /**
   * A settled open: ask about a tie or say what was not found, else run the typed steps through
   * the same gate as every command. No model hears the request.
   */
  async #openPlan(
    task: Task,
    plan: Exclude<OpenPlan, { kind: "pass" }>,
    obs: ObserveFrame | null,
    gen: number,
    answered = false,
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    task.resolved = plan.resolved;
    this.#clocks(task, "instant");
    // The person's own words open a protected app only as a plain open of it, as a planner line.
    const askedName =
      plan.kind === "ask" && plan.choice
        ? plan.choice.request.steps[plan.choice.step]?.name
        : undefined;
    const tied =
      plan.kind === "ask" &&
      this.#platform === "macos" &&
      (plan.choice?.slot === "app" || plan.choice?.slot === "appFor")
        ? (plan.choice.entries as readonly AppEntry[]).filter((entry) => opensAlone(entry.bundleId))
        : [];
    const alone = plan.kind === "run" ? plan.steps.find((step) => step.alone) : undefined;
    // An answer to a tie must plainly pick the app ("the second one", "Warp Preview"); the tie
    // itself was checked when it was asked, and a new tie it leads to is checked again.
    const said = [task.heard, this.#lastSaid];
    const shutEntry = tied.find(
      (entry) =>
        !asksForGuardedApp(said, entry.bundleId, entry.names[0] ?? entry.bundleId, askedName),
    );
    const shut: { id: string; name: string } | null =
      plan.kind === "run"
        ? alone &&
          plan.steps.length === 1 &&
          (answered
            ? alone.command.verb !== "open" ||
              !answersTiePlainly(task.heard, alone.command.name, alone.label)
            : !asksForGuarded(said, alone))
          ? {
              id: alone.command.verb === "open" ? alone.command.name : alone.label,
              name: alone.label,
            }
          : null
        : shutEntry
          ? { id: shutEntry.bundleId, name: shutEntry.names[0] ?? shutEntry.bundleId }
          : null;
    if (shut !== null) {
      this.#history(
        task,
        openLine({
          command: { verb: "open", name: shut.id },
          canonical: `open ${quoteText(shut.name)}`,
        }),
        "refused",
        "opens only when the person names it",
      );
      task.steps.push("refused");
      await this.#say("exact", plainOpenText(shut.name), gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    if (plan.kind === "ask") {
      task.ended = plan.end;
      await this.#say(plan.end === "ambiguous" ? "result" : "exact", plan.text, gen).catch(
        () => null,
      );
      if (this.#stale(gen) || task.finished) return;
      if (plan.choice) this.#choice = { ...plan.choice, at: this.#deps.now() };
      return this.#finish(task, "asked");
    }
    const denied = plan.steps.find((step) => step.denied);
    if (denied) {
      const line = openLine(denied);
      this.#history(task, line, "denied", "never opens this app");
      task.steps.push("refused");
      await this.#say("exact", deniedText(denied.label), gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    if (alone && plan.steps.length > 1) {
      this.#history(task, openLine(alone), "refused", "opens alone");
      task.steps.push("refused");
      await this.#say("exact", alonePairText(alone.label), gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    if (alone && this.#mode === "act") return this.#launch(task, alone, gen);
    if (obs) return this.#runLocal(task, plan.steps.map(openLine), obs, gen, "open");
    const step = plan.steps[0];
    if (!step || plan.steps.length !== 1) return this.#finish(task, "refused");
    return this.#launch(task, step, gen);
  }

  /**
   * One app launch bound to its bundle id, with no picture of the screen. It ends the request, so a
   * protected app that opens this way is never looked at or typed in.
   */
  async #launch(task: Task, step: OpenStepPlan, gen: number, held?: HeldLines): Promise<void> {
    if (step.command.verb !== "open" || this.#mode !== "act") return this.#finish(task, "refused");
    if (step.alone && !this.#can("openContext")) {
      // An older helper opens no protected app.
      this.#history(task, openLine(step), "denied", "never opens this app");
      task.steps.push("refused");
      await this.#say("exact", deniedText(step.label), gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    const openBundle = step.command.name;
    if (!(await this.#grantOk(task, gen))) return;
    const look = await this.#deps.helper.request({ op: "facts", openBundle }).catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    if (!look || "error" in look || "withheld" in look) {
      const reason = look && "withheld" in look ? look.withheld : undefined;
      if (
        reason === "stopped" ||
        (look && "error" in look && (look.error === "stopped" || look.error === "cancelled"))
      )
        return this.#finish(task, "stopped");
      await this.#say(
        "exact",
        reason
          ? withheldText(this.#outsideReason(reason) ?? reason, this.#share, this.#platform)
          : "I couldn't check whether it was safe to open that app. Try again.",
        gen,
      ).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, reason ? "refused" : "failed");
      return;
    }
    return this.#runLocal(
      task,
      [openLine(step)],
      { ...look, elements: [], openBundle },
      gen,
      "open",
      held,
    );
  }

  #clocks(task: Task, kind: ActionKind): void {
    // The final came before the kind was known: replay its moments into the clocks.
    task.clocks = new ActionClocks({ kind, clock: () => this.#deps.now() });
    if (task.audioEndAt !== null) task.clocks.markAt("audioEnd", task.audioEndAt);
    if (task.finalAt !== null) task.clocks.markAt("final", task.finalAt);
  }

  /** A plan of an utterance ends: the next plan of the same words carries on its budget. */
  #remember(task: Task): void {
    if (!task.bound) return;
    const before = this.#spent?.utterance === task.bound.utterance ? this.#spent.turns : 0;
    this.#spent = {
      utterance: task.bound.utterance,
      startedAt: task.startedAt,
      turns: Math.max(before, task.turns),
    };
  }

  /**
   * Planner turns under the progress rule: another turn only while the last ones added something
   * new (a proven step, another window, an outcome not seen yet), at most
   * `LIVE_AGENT_HARD_TURNS`, within the time limit. The spending cap ends a turn by itself.
   */
  async #run(task: Task, gen: number, first: ObserveFrame | null): Promise<void> {
    let observed = first;
    for (;;) {
      if (this.#stale(gen) || task.finished) return;
      if (this.#deps.now() >= taskDeadline(task)) return this.#stopShort(task, "time_limit");
      if (task.turns >= LIVE_AGENT_HARD_TURNS) return this.#stopShort(task, "turn_limit");
      const checks = task.doneChecks;
      const next = await this.#turn(task, gen, observed);
      if (next === "end") return;
      if (this.#stale(gen) || task.finished) return;
      // The person's own mouse or keys stopped the turn before anything ran: that says nothing
      // about the plan, so it is no turn without progress. Bounded, or a busy person never ends.
      const person = onlyStoppedBy(task.turnOutcomes, ["person_input"]);
      // So does a window or a control that changed by itself while the answer came.
      const moved =
        task.obsMoved && onlyStoppedBy(task.turnOutcomes, ["stale_target", "app_changed"]);
      if (
        (person && task.personTurns < MAX_PERSON_TURNS) ||
        (moved && task.movedTurns < MAX_MOVED_TURNS)
      ) {
        if (person) task.personTurns++;
        else task.movedTurns++;
        observed = next === "next" ? null : next;
        continue;
      }
      const verdict = task.progress.record({
        proven: task.provenKeys,
        // A Guide step the person did at its target moves the lesson on: that is progress.
        outcomes:
          next === "next" ? task.turnOutcomes : [...task.turnOutcomes, `guide:${task.turns}`],
        front: task.front,
      });
      // The planner says it is done and one more picture is to settle a step (`#checkDone`): that
      // answer is never cut off for bringing nothing new. `MAX_DONE_CHECKS` bounds it.
      if (!verdict.go && !(verdict.reason === "stalled" && task.doneChecks > checks)) {
        // A question whose steps worked: the answer may be on the screen already, so the planner
        // reads it once before the request stops.
        if (
          verdict.reason !== "stalled" ||
          task.lastRead ||
          task.proven.length === 0 ||
          !asksToHear(task.original)
        )
          return this.#stopShort(task, verdict.reason);
        task.lastRead = true;
        this.#feedback(task, LAST_READ_FEEDBACK);
      }
      // A Guide step's evidence look is the next turn's frame: no second capture.
      observed = next === "next" ? null : next;
    }
  }

  /**
   * The request stops short: the same step kept failing, it needs more turns than one request
   * has, or its time is up. The person hears what was done, what blocked it and what to say next.
   */
  #stopShort(task: Task, reason: "stalled" | "turn_limit" | "time_limit"): void {
    if (this.#dropSpeculative(task)) return;
    task.ended = reason;
    const blocker = task.refusals.length > 0 ? task.refusals[task.refusals.length - 1]! : null;
    // t106: after a step whose effect is unknown, "Nothing changed yet" may be untrue.
    const unsure =
      task.steps.includes("unseen") || (task.steps.includes("unknown") && task.proven.length === 0);
    this.#say(
      "exact",
      task.refusalDetails.at(-1) === "system_message"
        ? SYSTEM_MESSAGE_TEXT
        : unsure
          ? UNSURE_STOP_TEXT
          : stopText({ reason, proven: task.proven, blocker }),
    ).catch(() => undefined);
    this.#finish(task, "budget");
  }

  /**
   * A plan on partial speech hit a problem: it ends without a word, so nothing speaks over the
   * person, and its final runs the request again from the start (H-10). False for a final plan.
   */
  #dropSpeculative(task: Task): boolean {
    if (!task.speculative || !task.bound) return false;
    this.#retry = task.bound;
    this.#discard(task);
    this.#restoreChoice(task);
    this.#invalidate(false);
    return true;
  }

  /**
   * Before every capture and every effect, each one asking the service afresh (H5). A lost grant
   * stops the session. No answer in time permits nothing either, but it is no refusal: only this
   * request ends.
   */
  async #grantOk(task: Task, gen: number): Promise<boolean> {
    const ok = await this.#deps.grants.check(undefined).catch(() => "late" as const);
    if (this.#stale(gen)) return false;
    if (ok === true && this.#scopeCurrent()) return true;
    if (ok === "late" && this.#scopeCurrent()) {
      if (this.#dropSpeculative(task)) return false;
      this.#invalidate(false);
      task.marks.add("permission_late");
      const unsure = task.steps.some((step) => ["unproven", "unknown", "unseen"].includes(step));
      this.#say("exact", unsure ? PERMISSION_LATE_UNSURE_TEXT : PERMISSION_LATE_TEXT).catch(
        () => undefined,
      );
      this.#finish(task, unsure ? "unverified" : "failed");
      return false;
    }
    this.#invalidate(false);
    task.marks.add("permission_lost");
    this.#finish(task, "stopped");
    this.#deps.lost();
    return false;
  }

  /**
   * A full look, elements included. `yieldTo`, only on a request's first look after its final
   * words, lets the helper bring forward the app behind Persi (`persi`), or also past a protected
   * app (`any`, only for a request that just opens an app or a site). Any later look leaves Persi
   * in front when the person went there. A capture that came back empty gets one more look before
   * anything is said. `document` asks for a code editor's document (capability `files`).
   * `deniedPasses`: with a "persi" yield and a protected app in front, answer "denied" instead of
   * refusing, and leave the yield unspent.
   */
  async #observe(
    task: Task,
    gen: number,
    yieldTo?: LiveAgentObserveYield,
    elements?: boolean | "focus",
    onRequested?: () => void,
    options?: { readonly document?: boolean; readonly deniedPasses?: false },
  ): Promise<ObserveFrame | null>;
  async #observe(
    task: Task,
    gen: number,
    yieldTo: LiveAgentObserveYield | undefined,
    elements: boolean | "focus",
    onRequested: (() => void) | undefined,
    options: { readonly document?: boolean; readonly deniedPasses: boolean },
  ): Promise<ObserveFrame | null | "denied">;
  async #observe(
    task: Task,
    gen: number,
    yieldTo?: LiveAgentObserveYield,
    elements: boolean | "focus" = true,
    onRequested?: () => void,
    options: { readonly document?: boolean; readonly deniedPasses?: boolean } = {},
  ): Promise<ObserveFrame | null | "denied"> {
    // One yield per request, and none after a takeover: the second look never pulls the person
    // out of Persi again.
    // A look on partial speech cannot activate another application.
    let offered = task.speculative || task.yieldSpent ? undefined : yieldTo;
    if (offered) {
      task.yieldSpent = true;
      const idleMs = this.#deps.idleMs?.();
      task.switched = idleMs === undefined ? null : { at: this.#deps.now(), idleMs };
    }
    // Capability `files`: only a look that asks gets a code editor's document.
    const document = options.document === true && this.#can("files");
    let reply = await this.#look(task, gen, elements, offered, onRequested, document);
    // A plan on partial speech is dropped instead; its final looks again from the start.
    const firstWithheld =
      reply !== "lost" && reply && "withheld" in reply ? reply.withheld : undefined;
    const retryMs =
      firstWithheld && (!task.speculative || firstWithheld === "no_frame")
        ? MOMENTARY_RETRY_MS[firstWithheld]
        : undefined;
    if (retryMs !== undefined) {
      // A busy Mac sometimes has no picture for one look, and a password sheet or a waking
      // display passes in a moment: one more look, still gated by the grant.
      await new Promise<void>((resolve) => this.#deps.after(retryMs, resolve));
      if (this.#stale(gen) || task.finished) return null;
      // Secure typing and a sleeping display are reported before the helper yields, so the yield
      // is still unspent; after no picture it may have run, and is never offered twice.
      if (firstWithheld === "no_frame") offered = undefined;
      reply = await this.#look(task, gen, elements, offered, undefined, document);
      // Part of the request is done, so an app is opening or changing windows: wait for it.
      for (const pause of task.steps.length > 0 ? BUSY_APP_RETRY_MS : []) {
        if (reply === "lost" || !reply || !("withheld" in reply)) break;
        if (reply.withheld !== "no_frame" || this.#stale(gen) || task.finished) break;
        if (this.#deps.now() + pause >= taskDeadline(task)) break;
        await new Promise<void>((resolve) => this.#deps.after(pause, resolve));
        if (this.#stale(gen) || task.finished) return null;
        reply = await this.#look(task, gen, elements, undefined, undefined, document);
      }
    }
    if (this.#stale(gen) || task.finished) return null;
    if (
      reply !== "lost" &&
      reply &&
      "withheld" in reply &&
      reply.withheld === "persi_front" &&
      !(task.turns > 0 && this.#mode === "guide") &&
      this.#maySwitchAgain(task)
    ) {
      // Persi is in front although nobody touched anything since the first switch: the app was
      // slow to come, or Persi came back by itself. That is no choice of the person's.
      task.marks.add("second_switch");
      offered = yieldTo ?? "persi";
      reply = await this.#look(task, gen, elements, offered, undefined, document);
      if (this.#stale(gen) || task.finished) return null;
    }
    if (reply === "lost") return null;
    if (!reply || "error" in reply) {
      if (this.#dropSpeculative(task)) return null;
      if (reply?.error === "stopped" || reply?.error === "cancelled") {
        this.#finish(task, "stopped");
        return null;
      }
      await this.#say(
        "exact",
        reply?.error === "no_permission" ? WITHHELD_TEXT.no_permission : WITHHELD_TEXT.no_frame,
        gen,
      ).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "failed");
      return null;
    }
    if ("withheld" in reply) {
      if (reply.withheld !== "stopped" && this.#dropSpeculative(task)) return null;
      // With one app shared, a protected app in front is any other app: the clean end outside it.
      const outside = this.#share?.kind === "app" ? this.#outsideReason(reply.withheld) : null;
      if (outside) {
        await this.#outside(task, gen, outside);
        return null;
      }
      if (options.deniedPasses && reply.withheld === "denied_app" && offered === "persi") {
        // A protected app is in front, and a "persi" look never yields past it: the caller
        // decides, and the yield is still the request's to spend.
        task.yieldSpent = false;
        return "denied";
      }
      if (reply.withheld === "persi_front" && task.turns > 0 && this.#mode === "guide") {
        // The person went to Persi in the middle of a lesson: the step is unanswered, not refused.
        this.#finish(task, "asked");
        return null;
      }
      if (reply.withheld === "persi_front" && offered === undefined) {
        // The person went to Persi during the request: never pull the app back and act there.
        await this.#say("exact", PERSI_CHOSEN_TEXT).catch(() => undefined);
        this.#finish(task, "stopped");
        return null;
      }
      // Never a request to switch apps: the helper already tried to look past Persi.
      task.withheld = reply.withheld;
      await this.#say(
        "exact",
        withheldText(reply.withheld, this.#share, this.#platform),
        gen,
      ).catch(() => undefined);
      this.#finish(task, reply.withheld === "stopped" ? "stopped" : "refused");
      return null;
    }
    if (!this.#inScope(reply.app.bundleId)) {
      await this.#outside(task, gen);
      return null;
    }
    if (reply.yieldedFrom !== undefined) task.yieldedTo ??= reply.app.name;
    return reply;
  }

  /**
   * Whether a look may switch away from Persi a second time: once per request, only while the
   * machine shows that nobody touched the mouse or keyboard since the first switch: its idle time
   * grew as long as the clock did, give or take the second it is rounded to.
   */
  #maySwitchAgain(task: Task): boolean {
    const first = task.switched;
    if (first === null || task.speculative || task.marks.has("second_switch")) return false;
    const idle = this.#deps.idleMs?.();
    return idle !== undefined && idle - first.idleMs > this.#deps.now() - first.at - 1_000;
  }

  /** One gated observe request; `lost` when the grant check ended the request. */
  async #look(
    task: Task,
    gen: number,
    elements: boolean | "focus",
    yieldTo?: LiveAgentObserveYield,
    onRequested?: () => void,
    document = false,
  ) {
    const grantAt = this.#deps.now();
    if (!(await this.#grantOk(task, gen))) return "lost" as const;
    const lookAt = this.#deps.now();
    this.#stamp(task, "observeStart", lookAt);
    const pending = this.#deps.helper
      .request({
        op: "observe",
        elements,
        ...(yieldTo ? { yield: this.#share?.kind === "app" ? ("persi" as const) : yieldTo } : {}),
        ...(document ? { document: true as const } : {}),
      })
      .catch(() => null);
    onRequested?.();
    const reply = await pending;
    const doneAt = this.#deps.now();
    this.#stamp(task, "observeReply", doneAt);
    task.lookMs = { grant: Math.round(lookAt - grantAt), look: Math.round(doneAt - lookAt) };
    this.#missed(task, reply);
    return this.#stale(gen) ? ("lost" as const) : reply;
  }

  /** Every look of a request reports here, so the timings file names each picture that was missed. */
  #missed(task: Task, reply: object | null): void {
    const code = missedPicture(reply);
    if (code && task.noFrame.length < LOG_MAX_NO_FRAME) task.noFrame.push(code);
  }

  #stamp(task: Task, stage: keyof DispatchOffsets, at = this.#deps.now()): void {
    task.dispatchMs[stage] ??= Math.max(0, Math.round(at - task.startedAt));
  }

  #finish(task: Task, outcome: ActionOutcome): void {
    if (task.finished) return;
    task.finished = true;
    task.cancelDeadline();
    if (this.#task === task) {
      this.#task = null;
      // A stop on a pill or a dropped act must not leave the model writing and billing (M-07).
      this.#turnAbort?.abort();
      this.#turnAbort = null;
    }
    if (!task.clocks) this.#clocks(task, this.#mode === "guide" ? "guide" : "act");
    task.clocks!.finish(outcome);
    const noAction: NoAction | undefined =
      task.verbs.length > 0
        ? undefined
        : task.drew
          ? "pointed"
          : task.talked
            ? "talked"
            : "nothing";
    if (task.finalAt !== null) this.#stamp(task, "final", task.finalAt);
    this.#deps.record({
      ...task.clocks!.row(),
      scope: "request",
      source: task.utterance === null ? "typed" : "voice",
      dispatchMs: { ...task.dispatchMs },
      ...(task.hadAppIndex === undefined ? {} : { hadAppIndex: task.hadAppIndex }),
      ...(task.voiceMs ? { voiceMs: task.voiceMs } : {}),
      ...(task.speech === undefined ? {} : { speech: task.speech }),
      ...(task.speechMs ? { speechMs: { ...task.speechMs } } : {}),
      verbs: [...task.verbs],
      turns: task.turns,
      ...(noAction ? { noAction } : {}),
      ...(task.withheld ? { withheld: task.withheld } : {}),
      ...(task.noFrame.length > 0 ? { noFrame: [...task.noFrame] } : {}),
      ...(task.joined > 0 ? { joined: task.joined } : {}),
      ...(task.corrected ? { corrected: true as const } : {}),
      tried: [...task.tried],
      refusals: task.refusals.slice(0, LOG_MAX_REFUSALS),
      refusalDetails: task.refusalDetails.slice(0, LOG_MAX_REFUSALS),
      ended: task.ended ?? endReason(outcome, task),
      ...(task.marks.size > 0 ? { marks: [...task.marks] } : {}),
      ...(task.resolved ? { resolved: task.resolved } : {}),
      ...(task.micSilent ? { micSilent: true as const } : {}),
      ...(task.turnsMs.length > 0
        ? {
            turnsMs: task.turnsMs.map((timing) => ({
              ...timing,
              ...(timing.checks ? { checks: [...timing.checks] } : {}),
            })),
          }
        : {}),
    });
    this.#rememberRequest(task, outcome, noAction);
    this.#rememberTarget(task, outcome);
    task.acts.forEach((act, index) => {
      act.clocks.finish(task.steps[act.step] === "proven" ? "done" : "unverified");
      this.#deps.record({
        ...act.clocks.row(),
        scope: "act",
        act: index + 1,
        verbs: [act.verb],
        turns: task.turns,
      });
    });
    if (this.#closed) return;
    // The same words said again meanwhile run now. Not after a stop, which is about them too.
    if (outcome === "stopped" || outcome === "budget") this.#next = [];
    else if (this.#next.length > 0) queueMicrotask(() => this.#runNext());
    // It is about how this request began: the ending says its own words.
    if (this.#speechNote === REPLACED_TEXT) {
      this.#speechNote = null;
      this.#speechNoteUntil = null;
    }
    const state = outcome === "done" ? "done" : outcome === "failed" ? "error" : "idle";
    if (!endingNeedsText(outcome, noAction, task.ended)) return this.#state(state);
    // The reply beside the pill fades after a few seconds and the voice may be off: the pill keeps
    // the question or the reason until the next request, and a request that said nothing says
    // why now. A turn never ends with nothing to read.
    const label =
      task.said.length === 0 && outcome === "asked" && !task.resolved
        ? "Ready for your next request."
        : endingText(outcome, task.said);
    this.#state(state, undefined, label);
  }

  /**
   * How a request ends when a newer one takes over: its steps ran and were confirmed, ran with
   * no confirmation yet, or none ran. "Stopped" after a site opened would tell the next plan the
   * visit never happened.
   */
  #overtaken(task: Task): ActionOutcome {
    if (task.verbs.length === 0) return "stopped";
    return task.steps.length > 0 && task.steps.every((step) => step === "proven")
      ? "done"
      : "unverified";
  }

  /** Keeps the ended request for the next ones, so "the other one" or "again" has context. */
  #rememberRequest(task: Task, outcome: ActionOutcome, noAction: NoAction | undefined): void {
    if (this.#closed) return;
    this.#lastSaid = task.heard;
    // A withheld screen or a local command never sent its words to the provider; memory must not.
    if (task.withheld || task.local) return;
    const fit = (text: string) => ONE_LINE(text, LIVE_AGENT_MAX_RECENT_TEXT).trim();
    const request = fit(task.text);
    if (!request) return;
    const did = noAction ? `no action, ${noAction}` : task.verbs.join(", ");
    const said = fit(task.said.join(" "));
    this.#recent.push({
      request,
      outcome: fit(`${outcome} (${did})`),
      ...(said ? { said } : {}),
    });
    if (this.#recent.length > LIVE_AGENT_MAX_RECENT)
      this.#recent.splice(0, this.#recent.length - LIVE_AGENT_MAX_RECENT);
  }

  /** A speculative plan that never became the request: no row, no word. */
  #discard(task: Task): void {
    if (task.finished) return;
    this.#remember(task);
    task.finished = true;
    task.cancelDeadline();
    if (this.#task === task) this.#task = null;
  }

  #state(state: LiveAgentState, transcript?: string, label?: string): void {
    if (this.#closed) return;
    this.#shown = state;
    // A speech note rides on every state with no label of its own for a few seconds: the
    // request's next state would otherwise clear it at once.
    if (label === undefined && this.#speechNote !== null) {
      const now = this.#deps.now();
      this.#speechNoteUntil ??= now + SPEECH_NOTE_MS;
      if (now < this.#speechNoteUntil) label = this.#speechNote;
      else {
        this.#speechNote = null;
        this.#speechNoteUntil = null;
      }
    }
    this.#deps.helper.notify({
      op: "state",
      state,
      ...(label ? { label: ONE_LINE(label, 110) } : {}),
      ...(transcript === undefined ? {} : { transcript: ONE_LINE(transcript, 2_000) }),
    });
  }

  /** `detail`: the helper's own reason when `reason` is not it, for the log's detail word. */
  #history(
    task: Task,
    line: LineResult,
    outcome: HistoryOutcome,
    reason?: string,
    detail?: string,
  ): void {
    // A command made from a handwrite or place line is shown as that line, never its strokes.
    const shown = this.#shownAs.get(line as ParsedLine);
    const entry = historyLine(shown?.line ?? line, outcome, reason);
    task.history.push(
      shown && shown.of > 1
        ? { ...entry, line: `${entry.line} (part ${shown.part} of ${shown.of})` }
        : entry,
    );
    if (task.history.length > LIVE_AGENT_MAX_HISTORY)
      task.history.splice(0, task.history.length - LIVE_AGENT_MAX_HISTORY);
    // The progress rule and the log keep codes only: a verb, an outcome and a refusal code.
    const verb = line.kind === "command" ? line.command.verb : "line";
    if (outcome === "ok" || outcome === "simulated") {
      task.turnOutcomes.push(outcomeKey(verb, outcome));
      return;
    }
    // An unknown effect keeps its own code whatever the helper path; the path is the detail.
    const code: RefusalCode =
      outcome === "rejected"
        ? "rejected_line"
        : outcome === "unknown_effect"
          ? "unknown_effect"
          : refusalCode(reason ?? outcome);
    const word = refusalDetail(detail ?? reason);
    // The repeat rule matches the same step on the same window only: an opaque key, never text.
    const target = stepKey(
      `${task.front}|${JSON.stringify(line.kind === "command" ? line.command : line)}`,
    );
    task.turnOutcomes.push(outcomeKey(verb, outcome, code, { target, detail: word }));
    this.#refused(task, code, word);
  }

  /**
   * A slow app may show a step's effect only after its wait. Asked again before the next plan and
   * before the ending, by the same evidence, and only while no other step ran since.
   */
  async #late(task: Task, gen: number, look?: ObserveFrame): Promise<boolean> {
    const index = task.steps.length - 1;
    const step = task.steps[index];
    const open = task.open.get(index);
    if (!open?.command || (step !== "quiet" && step !== "unseen")) return false;
    const before = open.turn.obs;
    const launch = launchedApp(open.command);
    if (launch !== undefined) {
      // Any window can repaint while an app starts, and any app can come forward. Only the very
      // app it was handed to shows that it opened: by its process, or by the exact name asked for.
      if (!look || before.op === "facts" || look.app.pid === before.app.pid) return false;
      const { pid, bundleId, name } = look.app;
      const asked = launch.toLowerCase().replace(/\.app$/, "");
      const its = open.opened
        ? pid === open.opened.pid && bundleId === open.opened.bundleId
        : asked !== "" && (name.toLowerCase() === asked || bundleId.toLowerCase() === asked);
      if (!its) return false;
      this.#settled(task, index, open);
      return true;
    }
    if (!(await this.#grantOk(task, gen))) return false;
    // A new window restarts the pictures, so there is nothing to compare. It is proof only when it
    // is the window this very step brings: an error message is a new window too.
    if (look && before.op === "observe" && expectedTransition(open.command, before, look)) {
      this.#settled(task, index, open);
      return true;
    }
    // One click of two marks the row it hits, and that is no sign that anything opened.
    if (open.partial) return false;
    // By now anything may have repainted: only a change at the step's own target counts, so the
    // pictures are followed one change at a time until one is there.
    let after = open.after;
    for (let changes = 0; ; changes++) {
      const reply = await this.#deps.helper
        .request({ op: "waitChange", after, timeoutMs: 0, ...open.aim })
        .catch(() => null);
      if (this.#stale(gen) || task.finished || !reply || "error" in reply) return false;
      if (reply.lost || !reply.changed || reply.t <= after) return false;
      if (reply.atTarget === true || (reply.by === "region" && open.aim.region)) break;
      if (changes >= MAX_LATE_CHANGES) return false;
      after = reply.t;
    }
    this.#settled(task, index, open);
    return true;
  }

  #settled(task: Task, index: number, open: OpenStep): void {
    task.steps[index] = "proven";
    task.open.delete(index);
    if (open.command) this.#proven(task, open.turn, open.command, open.deed, open.flow, index);
  }

  /** A step is proven: its verb for the spoken ending, its opaque key for the progress rule. */
  #proven(
    task: Task,
    turn: Turn,
    command: AgentCommand,
    deed: Deed | null,
    flow: KeyFlow | null = null,
    index = task.steps.length - 1,
  ): void {
    task.proven.push(command.verb);
    task.progressAt = this.#deps.now();
    // The next stale step gets its own second look: menus on a page close while the next click comes.
    task.staleRetried = false;
    this.#stamp(task, "verified");
    if (turn.obs.op === "facts") return; // No planner progress key for a standalone local launch.
    if (flow === "start") task.moving = turn.obs.window?.id ?? null;
    // What stayed open is settled only by this step doing the very same thing, seen to work. The
    // keys that steered a move are settled by the key that ended it.
    for (const [i, step] of task.steps.entries()) {
      const open = task.open.get(i);
      if (!open || !["quiet", "missed", "unseen", "failed", "refused"].includes(step)) continue;
      if (
        (flow === "end" && open.flow === "steer") ||
        // Select All shows nothing by itself: text seen in that field right after it settles it.
        // `type #n` chooses its own field, and focus may move between turns.
        (open.flow === "choose" &&
          i === index - 1 &&
          command.verb === "type" &&
          open.turn === turn &&
          deed &&
          open.deed &&
          intoSame(open.deed, deed)) ||
        (deed && open.deed && samePurpose(open.deed, deed) && !(open.asked && deed.kind === "type"))
      ) {
        task.steps[i] = "proven";
        task.open.delete(i);
      }
    }
    const { width, height } = turn.obs.frame;
    // The controls on screen are part of the key: "Next" on the second page of a form is a new
    // step, while going back and forth between two screens adds nothing new.
    const screen = turn.obs.elements.map((element) => `${element.role}:${element.name}`).join("|");
    task.provenKeys.push(
      stepKey(`${frontKey(turn.obs)}|${width}x${height}|${JSON.stringify(command)}|${screen}`),
    );
  }

  /** Keeps what a later look needs to settle a delivered step that showed nothing. */
  #open(
    task: Task,
    turn: Turn,
    command: AgentCommand,
    index: number,
    step: "quiet" | "unseen",
    flow: KeyFlow | null = null,
    opened?: OpenStep["opened"],
    partial = false,
  ): void {
    task.steps[index] = step;
    task.open.set(index, {
      deed: task.deed,
      turn,
      command,
      after: turn.lastT,
      aim: turn.obs.op === "facts" ? {} : this.#aim(command, turn.obs, flow),
      flow,
      asked: task.asked,
      opened,
      partial,
    });
  }

  /**
   * A harmless step that may or may not have worked: once per request the next turn looks again
   * and goes on, when the helper proves that no key or button is still down. The step stays open
   * (`#open`), so only the screen proves it, and the same deed never runs again unasked.
   *
   * The Mac helper takes no input after such a step until the person asks again. Only when a key or
   * press was not confirmed in time may it be asked to go on (`resumeInput`), and only its
   * `resumed` says that it does; without that another look would be a turn for nothing.
   */
  async #recover(
    task: Task,
    turn: Turn,
    command: AgentCommand,
    index: number,
    gen: number,
    reason: string | undefined,
  ): Promise<boolean> {
    if (task.recovered || turn.obs.op !== "observe") return false;
    const latches = this.#platform !== "windows";
    if (latches && (reason !== "ack_timeout" || !this.#can("resumeInput"))) return false;
    const released = await this.#deps.helper
      .request({ op: "cancel", generation: gen, ...(latches ? { resume: true as const } : {}) })
      .then(
        (reply) =>
          !("error" in reply) &&
          reply.stopped &&
          reply.released &&
          (!latches || reply.resumed === true),
      )
      .catch(() => false);
    if (!released || this.#stale(gen) || task.finished) return false;
    task.recovered = true;
    task.marks.add("effect_unsure");
    task.inputClosed = false;
    this.#open(task, turn, command, index, "unseen");
    this.#feedback(
      task,
      `The last step (${task.deed?.words ?? command.verb}) may or may not have worked. Look at this screenshot first. If it worked, go on. Never do the same step again.`,
    );
    turn.halted = true;
    if (!turn.open) turn.abort.abort();
    return true;
  }

  /** The steps nothing showed on this Mac, or null when one failed, was refused or was approved. */
  #doubts(task: Task): number[] | null {
    const doubts: number[] = [];
    for (const [i, step] of task.steps.entries()) {
      if (step === "proven") continue;
      const open = task.open.get(i);
      if (!["quiet", "missed", "unseen"].includes(step) || !open?.deed || open.asked) return null;
      doubts.push(i);
    }
    return doubts;
  }

  /**
   * The planner calls the request done while some steps stayed unconfirmed. Then it gets a new
   * picture and their names, and must say what it sees there. Its words prove nothing: the steps
   * stay open and the request ends unverified. But the person hears what is on the screen, told as
   * that (`seenText`), when no step was refused, failed or approved. A bare `done` says nothing.
   */
  #checkDone(task: Task, turn: Turn, checking: readonly number[] | null): boolean {
    if (!turn.planned || (turn.summary.trim() === "" && this.#told(turn) === null)) return false;
    const doubts = this.#doubts(task);
    if (!doubts || doubts.length === 0) return false;
    if (checking && !turn.acted && doubts.every((i) => checking.includes(i))) {
      task.looked = true;
      // Left are only steps that can do no harm or never ran, the screen moved on after them, and
      // the planner named what a new picture shows of the whole request: "48 times 17 is 816" is an
      // answer, not a doubt about All Clear. A last step that changed nothing stays a doubt, and so
      // does one that never ran when the request is to send, buy or change something.
      const settles = (i: number) => {
        const later = task.steps.includes("proven", i + 1);
        const open = task.open.get(i)!;
        const moved = otherView(open.turn.obs, turn.obs);
        const typed = open.deed?.kind === "type";
        // To answer, the picture is enough. A request to change something needs more: the words
        // for that are too many to list.
        const answers =
          asksToHear(task.original) && onlyLooksUp(task.original) && !asksToCommit(task.original);
        // Any part of the page can change by itself, so alone that says nothing about typed text.
        // A later step that worked proves itself, not this one: Search seen to work says nothing
        // about "Paris" in its field. Only the same field or action settles it, in `#proven`.
        // That holds when the person asked to hear something too: the answer is told, as a sight.
        if (typed) return false;
        if (task.steps[i] === "quiet") return (later && answers) || moved;
        // Only the first of two clicks went in, so nothing on the page shows the whole step.
        if (open.partial) return false;
        // A press the risk check let pass, whose effect no rule could name. Its own window went
        // and another came: Create in a chooser.
        if (task.steps[i] === "unseen")
          return (
            later &&
            (answers ? moved : !asksToCommit(task.original) && otherWindow(open.turn.obs, turn.obs))
          );
        // A step that missed its target ran nowhere, so a later step that worked cannot stand in
        // for it. Only an answer the new picture shows settles a missed press.
        return task.steps[i] === "missed" && later && answers;
      };
      if (doubts.every(settles))
        for (const i of doubts) {
          task.steps[i] = "proven";
          task.open.delete(i);
        }
      return false;
    }
    if (task.doneChecks >= MAX_DONE_CHECKS || task.turns >= LIVE_AGENT_HARD_TURNS) return false;
    task.doneChecks++;
    task.checking = doubts;
    const words = new Set(doubts.map((i) => task.open.get(i)!.deed!.words));
    this.#feedback(task, doneCheck([...words].slice(-6)));
    return true;
  }

  /**
   * A step that can do no harm was delivered and nothing was seen to change: a tab already in
   * front, a field that takes focus without a caret. Nothing behind it in this answer runs, the
   * planner looks again and may try another way. It stays in the ledger until a later step is
   * proven, so a bare `done` after it is still a doubt, never a success (finding 21).
   */
  #quiet(task: Task, turn: Turn, command: AgentCommand): void {
    const typed = command.verb === "type" || command.verb === "typeElement";
    this.#feedback(task, typed ? NOTHING_TYPED : NOTHING_SHOWN);
    turn.halted = true;
    if (!turn.open) turn.abort.abort();
  }

  /** Presses that showed nothing let more presses follow: this ends that, as `#quiet` would have. */
  #endQuiet(task: Task, turn: Turn): void {
    if (!turn.quietPress || turn.halted) return;
    const last = task.steps.at(-1);
    this.#feedback(
      task,
      last === "quiet" || last === "unseen" ? NOTHING_SHOWN : PRESS_SHOWED_NOTHING,
    );
    turn.halted = true;
    if (!turn.open) turn.abort.abort();
  }

  #refused(task: Task, code: RefusalCode, detail: RefusalDetail = "none"): void {
    // The newest 12 are kept, code and detail at the same index.
    for (const [list, value] of [
      [task.refusals, code],
      [task.refusalDetails, detail],
    ] as const) {
      (list as string[]).push(value);
      if (list.length > LOG_MAX_REFUSALS) list.splice(0, list.length - LOG_MAX_REFUSALS);
    }
  }

  #feedback(task: Task, text: string): void {
    task.feedback = task.feedback ? ONE_LINE(`${task.feedback} ${text}`, 2_000) : text;
  }

  // ---------------------------------------------------------------------------------------------
  // Instant commands: no model, no network

  async #instant(task: Task, match: InstantMatch, obs: ObserveFrame, gen: number): Promise<void> {
    task.committed = true;
    task.local = true;
    if (!task.clocks) this.#clocks(task, "instant");
    const results = match.lines.map((line): ParsedLine =>
      match.layout
        ? { kind: "command", command: match.layout, canonical: line, written: line, line }
        : {
            ...parseCommandLine(line, obs.frame, {
              elements: obs.elements.map(({ n }) => n),
              capabilities: this.#capabilities,
            }),
            line,
          },
    );
    const unable = results.find(
      (line) => line.kind === "reject" && line.reason.startsWith("this Mac cannot "),
    );
    if (unable && unable.kind === "reject") {
      // A spoken window place on a helper without `place`: said plainly, nothing moves. A PC
      // says "This PC cannot ...".
      for (const line of results) this.#parsed(task, line);
      this.#history(task, unable, "refused", unable.reason);
      task.steps.push("refused");
      const said = onThisMachine(unable.reason, this.#platform);
      await this.#say("exact", `${said[0]!.toUpperCase()}${said.slice(1)}.`, gen).catch(() => null);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    const window = results[0];
    if (
      match.deicticWindow &&
      obs.yieldedFrom !== undefined &&
      window?.kind === "command" &&
      window.command.verb === "window" &&
      // "Put it back" means Persi's own last change: the helper restores only a window it
      // resized itself and left as it set it, so no window the person never chose is changed.
      window.command.action !== "restore"
    ) {
      // "This window" was Persi's: nothing is resized in a window the person never chose. The
      // look already brought that app forward, so asking again acts on the window they now see.
      // New speech may still finish the sentence, as for any step: nothing is said on half of it.
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished) return;
      this.#parsed(task, window);
      this.#history(task, window, "refused", "persi_front");
      task.steps.push("refused");
      await this.#say("exact", yieldedWindowText(obs.app.name, window.command.action), gen).catch(
        () => null,
      );
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    if (
      match.deicticWindow &&
      obs.yieldedFrom !== undefined &&
      window?.kind === "command" &&
      window.command.verb === "window"
    )
      // A proven restore names the window. The helper can restore only a window it changed.
      task.note = yieldedWindowText(obs.app.name, window.command.action, "act");
    return this.#runLocal(task, results, obs, gen, match.layout ? "layout" : "instant");
  }

  /** Lines made on this Mac, with no model: an instant command, a layout or a settled open. */
  async #runLocal(
    task: Task,
    results: readonly ParsedLine[],
    obs: TurnLook,
    gen: number,
    kind: "instant" | "layout" | "open",
    /** Lines the planner's own turn still held when it handed over its last step. */
    held?: HeldLines,
  ): Promise<void> {
    task.committed = true;
    task.local = true;
    if (!task.clocks) this.#clocks(task, "instant");
    for (const line of results) this.#parsed(task, line);
    if (this.#mode === "guide" && results.some((r) => !allowedInMode(r, "guide").admit)) {
      await this.#say(
        "exact",
        "This session only points the way, so I didn't click or type anything.",
      ).catch(() => undefined);
      return this.#finish(task, "refused");
    }
    if (
      obs.op === "observe" &&
      obs.focusOnOtherDisplay &&
      this.#mode !== "guide" &&
      !results.every(
        (r) =>
          r.kind === "command" &&
          (r.command.verb === "open" ||
            r.command.verb === "visit" ||
            r.command.verb === "openFolder" ||
            r.command.verb === "openFile"),
      )
    ) {
      // The focused window is on another display: the planner looks at what this one shows.
      this.#clocks(task, "act");
      return this.#run(task, gen, obs);
    }
    const turn: Turn = { ...this.#newTurn(obs), planned: false, ...held };
    for (const line of results) {
      if (this.#stale(gen) || task.finished || turn.halted) break;
      await this.#process(task, turn, { line, decision: null }, gen);
    }
    if (!this.#stale(gen) && !task.finished && !turn.halted)
      await this.#flushPlaces(task, turn, gen);
    if (this.#stale(gen) || task.finished) return;
    if (this.#mode === "dry-run") return this.#preview(task, turn, gen);
    // For a local Find the visible pointer is the entire result. No input
    // steps are recorded, so an empty step list alone cannot prove success.
    if (results.some((line) => line.kind === "ink") && !turn.guideMarked) {
      await this.#say("exact", "I couldn’t find that control on the screen.", gen).catch(
        () => null,
      );
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "unverified");
      return;
    }
    // A file this Mac refused to open by a fixed rule (not found, not a file, no code editor, a
    // terminal, a protected app): the rule is said, and the request ends refused.
    const fileBlocker =
      kind === "open" &&
      results.some((r) => r.kind === "command" && r.command.verb === "openFile") &&
      notRun(task)
        ? task.refusals.at(-1)
        : undefined;
    const fileRefusal =
      fileBlocker !== undefined && POLICY_REFUSALS.has(fileBlocker) ? fileBlocker : null;
    if (turn.halted) {
      if (!turn.said) {
        const text =
          fileRefusal === "denied_app"
            ? deniedText()
            : fileRefusal !== null
              ? notDoneText(fileRefusal)
              : kind === "layout"
                ? task.steps.includes("refused")
                  ? "I can’t arrange those windows: one of them is protected or can’t be resized."
                  : "The window changed before I could arrange it, so I stopped."
                : kind === "open" && task.steps.at(-1) === "unseen"
                  ? "It is still opening."
                  : kind === "open"
                    ? "I couldn’t open that. Check the screen and ask again."
                    : notRun(task)
                      ? notDoneText(task.refusals.at(-1) ?? "stale_target")
                      : task.steps.includes("unknown")
                        ? // t106: the key went out and its effect is unknown, so never "couldn't".
                          UNSURE_TEXT
                        : "I couldn’t complete that step in the window in front.";
        await this.#say("exact", text, gen).catch(() => null);
        if (this.#stale(gen) || task.finished) return;
      }
      return this.#finish(
        task,
        task.steps.includes("unknown") || task.steps.at(-1) === "unseen"
          ? "unverified"
          : (kind === "instant" || fileRefusal !== null) && notRun(task)
            ? notRunEnd(task)
            : "failed",
      );
    }
    // A window step that needed no change says so; nothing else in this grammar holds a line.
    await this.#sayHeld(task, turn, gen);
    if (this.#stale(gen) || task.finished) return;
    // Nothing visible changed (the end of a page, a pointer already there): not proven done.
    const outcome = this.#verdict(task);
    if (outcome === "done" && task.note) {
      // A note reports less than asked ("isn't on this Mac, so I opened it in the browser") or a
      // window that went another way: Persi's own words.
      await this.#say("exact", task.note, gen).catch(() => null);
      if (this.#stale(gen) || task.finished) return;
    } else if (task.note && obs.op === "facts" && task.steps.at(-1) === "proven") {
      // The app is in front, but an earlier step of this request was never confirmed.
      await this.#say("exact", `${task.note} ${EARLIER_UNSURE_TEXT}`, gen).catch(() => null);
      if (this.#stale(gen) || task.finished) return;
    }
    this.#finish(task, outcome);
  }

  /** A line was parsed for this request: its verb goes into the log, sent or not. */
  #parsed(task: Task, line: ParsedLine): void {
    if (line.kind === "command" && task.tried.length < 64) task.tried.push(line.command.verb);
    else if (line.kind === "openFolder" && task.tried.length < 64) task.tried.push("openFolder");
    else if (line.kind === "handwrite" && task.tried.length < 64) task.tried.push("draw");
    else if (line.kind === "place" && task.tried.length < 64) task.tried.push("place");
  }

  // ---------------------------------------------------------------------------------------------
  // Planner turns

  #newTurn(obs: TurnLook): Turn {
    return {
      obs,
      abort: new AbortController(),
      chain: Promise.resolve(),
      halted: false,
      overLimit: false,
      acted: false,
      drew: false,
      guideMarked: false,
      said: false,
      done: false,
      summary: "",
      held: [],
      exactHeld: new Set(),
      open: false,
      scores: new Map(),
      waited: false,
      waitedAt: -1,
      planned: true,
      asked: false,
      rejected: false,
      preview: [],
      lostFrames: false,
      checkedAt: this.#deps.now() - (obs.op === "observe" ? (obs.ageMs ?? 0) : 0),
      lastT: obs.t,
      provenT: 0,
      focus: obs.focused,
      lastFocus: obs.focused,
      focusHint: null,
      step: [],
      places: [],
      drewInApp: false,
      scrollEnd: 0,
    };
  }

  /**
   * After a `visit`: the browser is in front at once, but its new page is not. A plan made then
   * was made on the old tab (measured December 26, 2026). Waits, at most `PAGE_SHOWN_MS`, until
   * the picture changed, rested for a moment and the window names another page.
   */
  async #pageShown(task: Task, gen: number): Promise<void> {
    const page = task.page;
    task.page = null;
    if (!page || this.#mode !== "act") return;
    const until = Math.min(this.#deps.now() + PAGE_SHOWN_MS, taskDeadline(task));
    let after = page.after;
    let quiet = CHANGE_WAIT_MS;
    for (let i = 0; i < PAGE_LOOKS; i++) {
      const left = Math.round(until - this.#deps.now());
      if (left <= 0 || !(await this.#grantOk(task, gen))) return;
      const reply = await this.#deps.helper
        .request({ op: "waitChange", after, timeoutMs: Math.min(quiet, left) })
        .catch(() => null);
      if (this.#stale(gen) || task.finished || !reply || "error" in reply) return;
      if (reply.changed) {
        after = Math.max(after, reply.t);
        quiet = PAGE_REST_MS;
        continue;
      }
      const look = await this.#peek(task, gen);
      if (this.#stale(gen) || task.finished || !look) return;
      const title = titleOf(look);
      if (title !== page.title && !BLANK_PAGE.test(title)) return;
      after = look.t;
      quiet = PAGE_REST_MS;
      // A still screen answers at once when nothing is compared yet: never ask in a tight loop.
      if (reply.lost) await new Promise<void>((resolve) => this.#deps.after(OPEN_PEEK_MS, resolve));
      if (this.#stale(gen) || task.finished) return;
    }
  }

  /**
   * The look a turn plans on. A cold app comes to the front before its window shows: a key then has
   * nothing to go to and the picture still shows the app behind it. So the first look after an open
   * waits, for a limited time, until the app shows the same window twice.
   */
  async #planLook(task: Task, gen: number): Promise<ObserveFrame | null> {
    await this.#pageShown(task, gen);
    if (this.#stale(gen) || task.finished) return null;
    const look = await this.#observe(task, gen);
    const app = task.opened?.bundleId;
    if (
      !look ||
      look.window ||
      this.#mode !== "act" ||
      task.speculative ||
      task.verbs.at(-1) !== "open" ||
      look.app.bundleId !== app ||
      task.windowAwaited === app
    )
      return look;
    task.windowAwaited = app;
    const until = Math.min(this.#deps.now() + OPEN_WINDOW_MS, taskDeadline(task));
    let shown: number | null = null;
    while (this.#deps.now() < until) {
      await new Promise<void>((resolve) => this.#deps.after(OPEN_PEEK_MS, resolve));
      if (this.#stale(gen) || task.finished) return null;
      const seen = await this.#peek(task, gen);
      if (this.#stale(gen) || task.finished) return null;
      if (seen && seen.app.bundleId !== app) break;
      const id = seen?.window?.id ?? null;
      if (id !== null && id === shown) break;
      shown = id;
    }
    const next = await this.#observe(task, gen);
    if (next && !next.window && next.app.bundleId === app) this.#feedback(task, NO_WINDOW_YET_TEXT);
    return next;
  }

  async #turn(
    task: Task,
    gen: number,
    first: ObserveFrame | null,
  ): Promise<"next" | "end" | ObserveFrame> {
    const obs = first ?? (await this.#planLook(task, gen));
    if (!obs || this.#stale(gen)) return "end";
    if ((await this.#late(task, gen, obs)) && task.feedback)
      task.feedback =
        task.feedback.replace(NOTHING_SHOWN, "").replace(NOTHING_TYPED, "").trim() || undefined;
    if (this.#stale(gen) || task.finished) return "end";
    const grant = this.#deps.grants.grant;
    if (!grant || !this.#inScope(obs.app.bundleId)) {
      this.#finish(task, "stopped");
      return "end";
    }
    if (task.watch) {
      const key = frontKey(obs) + ":" + obs.app.pid;
      if (
        obs.focusOnOtherDisplay ||
        obs.app.bundleId.toLowerCase() !== "com.apple.photobooth" ||
        obs.window?.id == null ||
        (task.watch.target && task.watch.target !== key)
      ) {
        await this.#say(
          "exact",
          "Keep the same Photo Booth window in front on the shared display.",
          gen,
        ).catch(() => null);
        if (!this.#stale(gen)) this.#finish(task, "asked");
        return "end";
      }
      task.watch.target = key;
      this.#feedback(
        task,
        "Guide from this screen sample only. Say one short observation or direction only when something relevant changes. Use done alone if there is no update. Never request actions or a handoff.",
      );
    }
    task.turns++;
    task.turnOutcomes = [];
    task.turnConfirmed = false;
    task.front = frontKey(obs);
    const shown = shownIn(obs);
    task.obsMoved = task.shown !== null && shown !== task.shown;
    task.shown = shown;
    const checking = task.checking;
    const turn = this.#newTurn(obs);
    turn.open =
      grant.provider === "codex-plan" &&
      this.#mode === "act" &&
      !task.speculative &&
      this.#platform !== "windows";
    this.#turnAbort = turn.abort;
    if (
      !task.toldDrawn &&
      obs.focused?.role === "AXWindow" &&
      obs.app.bundleId === "org.blenderfoundation.blender"
    ) {
      task.toldDrawn = true;
      this.#feedback(task, DRAWS_ITSELF);
    }
    // Fix 7: the first rejected line ends the reply. Lines before it still run in order.
    const parser = new LineParser(obs.frame, {
      grid: grant.grid,
      elements: obs.elements.map((element) => element.n),
      stopAtReject: true,
      // A t83 line this helper cannot run is rejected with the reason (no new verb reaches it).
      capabilities: this.#capabilities,
    });
    const gestures = turnGestures((capability) => this.#can(capability));
    if (
      grant.share.kind === "screen" &&
      task.drawingApps === undefined &&
      gestures.includes("draw") &&
      this.#mode === "act" &&
      isDrawingRequest(task.text)
    ) {
      // Where to draw when no canvas is open: the apps this Mac has, by name (t83).
      const index = await this.#appIndex(gen);
      if (this.#stale(gen) || task.finished) return "end";
      task.drawingApps = index ? drawingApps(index) : [];
    }
    // The stream alone stops at a rejected line; the risk checks of earlier lines go on.
    const reading = new AbortController();
    if (turn.abort.signal.aborted) reading.abort();
    else turn.abort.signal.addEventListener("abort", () => reading.abort(), { once: true });
    const feedback = task.feedback;
    task.feedback = undefined;
    const request: LiveAgentTurnRequest = {
      session: grant.session,
      turn: task.turns,
      of: LIVE_AGENT_HARD_TURNS,
      mode: this.#mode,
      ...(this.#mode === "act" && !task.speculative ? { request: task.requestId } : {}),
      task: task.text,
      ...(task.boost ? { boost: true as const } : {}),
      transcripts: task.transcripts,
      speculative: task.speculative,
      frame: {
        jpeg: obs.frame.jpeg,
        width: obs.frame.width,
        height: obs.frame.height,
        ageMs: obs.ageMs ?? 0,
      },
      cursor: obs.cursor,
      app: { name: grant.share.kind === "app" ? sharedAppLabel(grant.share) : obs.app.name },
      elements: obs.elements,
      history: task.history.slice(-LIVE_AGENT_MAX_HISTORY),
      ...(feedback ? { feedback } : {}),
      ...(obs.yieldedFrom !== undefined ? { yielded: true as const } : {}),
      ...(this.#recent.length > 0 ? { recent: [...this.#recent] } : {}),
      ...this.#followUpFactFor(task, obs),
      ...(gestures.length > 0 ? { gestures } : {}),
      ...(task.drawingApps && task.drawingApps.length > 0
        ? { drawingApps: [...task.drawingApps] }
        : {}),
      // Only a helper whose hello said Windows: the server then plans with the PC prompt.
      ...(this.#platform === "windows" ? { platform: "windows" as const } : {}),
    };
    this.#state("thinking", task.text);
    // t98: a scroll waits for the next line, so scrolls in a row at one point run as one.
    let heldScroll: ParsedLine | null = null;
    const releaseScroll = () => {
      if (heldScroll === null) return;
      const line = heldScroll;
      heldScroll = null;
      this.#enqueue(task, turn, line, gen);
    };
    let ran = false;
    const enqueue = (lines: readonly ParsedLine[]) => {
      for (const line of lines) {
        ran ||= line.kind !== "prose" && line.kind !== "note";
        if (task.watch) {
          if (line.kind !== "say" || line.text === task.watch.lastSpeech) continue;
          task.watch.lastSpeech = line.text;
        }
        this.#parsed(task, line);
        if (line.kind === "command" && line.command.verb === "scroll") {
          const joined = heldScroll === null ? null : joinScrolls(heldScroll, line);
          if (joined === null) releaseScroll();
          heldScroll = joined ?? line;
          continue;
        }
        releaseScroll();
        this.#enqueue(task, turn, line, gen);
      }
    };
    const askedAt = this.#deps.now();
    this.#stamp(task, "modelStart", askedAt);
    // At most one entry per turn, and the hard turn limit bounds the turns.
    const timing: TurnTiming = { ...(task.lookMs ?? {}) };
    task.lookMs = null;
    if (task.turnsMs.length < LIVE_AGENT_HARD_TURNS) task.turnsMs.push(timing);
    const result = await this.#deps.server.turn(request, reading.signal, (chunk) => {
      if (chunk.t === "timing" && timing.service === undefined)
        timing.service = {
          headers: Math.round(chunk.headersMs),
          firstToken: chunk.firstTokenMs === null ? null : Math.round(chunk.firstTokenMs),
        };
      if (chunk.t === "text" && chunk.v && timing.firstText === undefined)
        timing.firstText = Math.round(this.#deps.now() - askedAt);
      if (this.#stale(gen) || turn.halted) return;
      if (chunk.t !== "text") return;
      if (chunk.v) this.#stamp(task, "firstText");
      enqueue(parser.push(chunk.v));
      if (parser.overLimit) {
        turn.overLimit = true;
        turn.abort.abort();
      } else if (parser.stoppedAtReject && !turn.open) reading.abort();
    });
    timing.plan = Math.round(this.#deps.now() - askedAt);
    timing.end = result.ok ? result.end.reason : result.error;
    if (result.plan) {
      timing.model = result.plan.model;
      timing.effort = result.plan.effort;
      if (result.plan.asked !== undefined) timing.asked = result.plan.asked;
      timing.tier = result.plan.tier;
    }
    // A step that ended the request while the model wrote (a doubt, a refusal) closed the stream
    // too: that is not a lost answer, and the person already heard the one ending.
    if (this.#stale(gen) || task.finished) return "end";
    // A reply cut at its first rejected line is whole up to that line.
    const clean =
      (result.ok && result.end.reason === "stop") ||
      (parser.stoppedAtReject && !turn.overLimit && (result.ok || result.error === "aborted"));
    // A cut-off last line never runs: only a clean stop releases it.
    enqueue(parser.end({ clean }));
    // A held scroll runs only after a clean stop, like a last line.
    if (clean) releaseScroll();
    else heldScroll = null;
    // Place lines at the end of the reply run as one command once every line of it is in.
    if (clean) turn.chain = turn.chain.then(() => this.#flushPlaces(task, turn, gen));
    else turn.places = [];
    if (!clean) this.#endQuiet(task, turn);
    if (!clean && !ran && this.#mayAskAgain(task, turn, result)) {
      // Nothing of this answer ran or was said, and the failure says nothing about the request:
      // the same request is asked once more, on a new look and in a new model turn.
      task.marks.add("model_retry");
      turn.halted = true;
      turn.abort.abort();
      task.requestId = this.#deps.requestId();
      task.feedback = feedback;
      return this.#turn(task, gen, null);
    }
    if (!clean && !turn.halted) {
      // Broken, refused, over budget or cut: nothing queued from this stream may run.
      this.#invalidate(true);
      if (!result.ok && LOST_GRANT.has(result.error)) {
        // The route refused the grant itself: the session stops before the next effect.
        this.#finish(task, "stopped");
        this.#deps.lost();
        return "end";
      }
      const reason = result.ok ? result.end.reason : result.error === "budget" ? "budget" : null;
      if (turn.overLimit) this.#feedback(task, "The last answer was too long.");
      if (this.#dropSpeculative(task)) return "end";
      const outcome: ActionOutcome =
        reason === "budget" ? "budget" : reason === "cancelled" ? "stopped" : "failed";
      const ending =
        outcome === "budget"
          ? "The spending cap for this session is reached."
          : await this.#failureText(result);
      // A stop while the plan check was read ends the request with nothing more said. The
      // generation moved on above (`#invalidate`), so only the task itself can tell.
      if (task.finished || this.#closed) return "end";
      await this.#say("exact", ending).catch(() => undefined);
      this.#finish(task, outcome);
      return "end";
    }
    await turn.chain;
    // A plan on partial speech never ends, speaks or waits for the learner before the final
    // promotes it (H-10): the person may still be talking, and the request may still change.
    while (task.speculative) {
      await task.promoted.promise;
      if (this.#stale(gen) || task.finished) return "end";
    }
    if (this.#stale(gen) || task.finished) return "end";
    this.#endQuiet(task, turn);
    if (this.#mode === "dry-run" && !turn.rejected) {
      await this.#preview(task, turn, gen);
      return "end";
    }
    // A hand-off ends the request, whatever else the turn stopped on (H-08).
    if (turn.asked) {
      this.#finish(task, "asked");
      return "end";
    }
    // An answer from before this step may be old now.
    if (turn.acted && !turn.done) task.answer = [];
    if (turn.halted) return "next";
    if (turn.rejected) {
      // The planner gets the reason and one more turn to correct itself; `done` beside a
      // rejected line is not a success, and the rejection stays in the ledger (H10). The turn
      // and time budget bound the corrections.
      return this.#stale(gen) || task.finished ? "end" : "next";
    }
    if (task.watch) {
      // Pull only after inference and speech drain. Never buffer a backlog of screens.
      while (++task.watch.samples <= 30 && task.turns < 6) {
        await new Promise<void>((resolve) => this.#deps.after(1000, resolve));
        if (this.#stale(gen) || task.finished) return "end";
        const next = await this.#observe(task, gen);
        if (!next || this.#stale(gen) || task.finished) return "end";
        if (
          next.focusOnOtherDisplay ||
          next.app.pid !== obs.app.pid ||
          frontKey(next) !== frontKey(obs) ||
          (next.t > obs.t && next.frame.jpeg !== obs.frame.jpeg)
        )
          return next;
      }
      await this.#say("result", "I’ve stopped watching the preview.", gen).catch(() => null);
      if (!this.#stale(gen)) this.#finish(task, "done");
      return "end";
    }
    if (this.#mode === "guide" && (turn.drew || turn.said)) {
      // A step that was only shown or said is not done: `done` in Guide still waits for the
      // person, and the lesson moves on only on evidence at the step's target (M2).
      this.#keepStep(task, obs, turn.step);
      return this.#awaitLesson(task, turn, obs, turn.step, gen);
    }
    if (
      this.#mode === "act" &&
      turn.waited &&
      !turn.acted &&
      !turn.done &&
      !turn.held.some(answers) &&
      task.waits < MAX_WAIT_TURNS
    ) {
      // An app that renders, loads or installs: waiting is the step, and the next look tells.
      task.waits++;
      task.progressAt = this.#deps.now();
      task.turnOutcomes.push(`wait:${task.waits}`);
      return "next";
    }
    if (turn.open && !turn.acted && !turn.done && !turn.waited && !turn.held.some(answers))
      // The model only asked to see the screen again. Two such turns in a row end the request.
      return "next";
    if (!turn.acted && !turn.asked && task.verbs.length === 0 && task.steps.length === 0) {
      // Nothing was done yet. New speech may finish the sentence; then that request plans anew.
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || task.finished) return "end";
      // A request that takes something back is answered by words alone ("OK, I won't quit").
      if (this.#mode === "act" && wantsAction(task.text) && !declines(task.text)) {
        // A said line is an answer: a reason, a question or a blocker. Only a turn that said
        // nothing gets one corrective turn, never more.
        const answered = turn.held.some(answers);
        if (!task.corrected && !answered && task.turns < LIVE_AGENT_HARD_TURNS) {
          task.corrected = true;
          task.heldNoAction = turn.held.splice(0);
          this.#feedback(task, NOTHING_DONE_FEEDBACK);
          return "next";
        }
        // Never `done` for an action that did not happen: say what blocks it, or that nothing
        // was found, and end as a question to the person.
        // "Done." for nothing done is never spoken. Nothing was done, so every line is `exact`:
        // GPT-Live never rewords what blocks it into a success.
        const real = (lines: string[]) => lines.filter(answers);
        const held = real(turn.held.splice(0));
        const words = held.length > 0 ? held : real(task.heldNoAction);
        const fromPlanner = words.length > 0;
        if (words.length === 0) {
          words.push(task.missing ?? NOTHING_DONE_TEXT);
          if (task.missing !== undefined) task.ended = "not_found";
        }
        for (const text of words)
          await this.#say("exact", text, gen, false, fromPlanner).catch(() => null);
        if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
        return "end";
      }
    }
    if (task.recoveredScroll && this.#verdict(task) === "done") {
      this.#finish(task, "done");
      return "end";
    }
    if (turn.done) {
      if (this.#stale(gen) || task.finished) return "end";
      if (this.#verdict(task) !== "done") {
        await this.#late(task, gen);
        if (this.#stale(gen) || task.finished) return "end";
        if (this.#checkDone(task, turn, checking)) {
          // The answer to "tell me the price" is in this turn; the next one only says what proves
          // the work. Anything done after it may change the answer, so only the last one is kept.
          const told = this.#told(turn);
          if (told || turn.acted) task.answer = told ? [told] : [];
          return "next";
        }
      }
      await this.#conclude(task, turn, gen, turn.summary);
      return "end";
    }
    if (turn.acted) {
      task.answer = [];
      await this.#sayHeld(task, turn, gen);
      if (turn.drewInApp && !this.#stale(gen) && !task.finished) {
        // The next look shows the drawing: it is compared with the request once, and corrected
        // once if a part is clearly wrong (t83).
        task.drawTurns++;
        this.#feedback(
          task,
          task.drawTurns === 1
            ? "Compare the drawing in this screenshot with the request. If a part is clearly wrong, correct it once with draw; otherwise write done."
            : "The drawing was checked once. Finish only what is missing, then write done.",
        );
      }
      return this.#stale(gen) || task.finished ? "end" : "next";
    }
    if (this.#mode !== "guide" && this.#verdict(task) !== "done") {
      // The request ends with a step that did not happen as planned: say so, never leave it
      // silent, and never as a success. A reason it gave for stopping is told as just that.
      const why = this.#told(turn);
      if (why && this.#doubts(task)) {
        turn.held = [];
        if (APPROVAL_QUESTION.test(why)) {
          const addRule = !task.turnConfirmed && !task.explainedApproval;
          if (addRule) task.explainedApproval = true;
          await this.#say(
            "exact",
            addRule ? `${UNSURE_TEXT} ${CLICK_APPROVE_TEXT}` : UNSURE_TEXT,
            gen,
          ).catch(() => null);
        } else await this.#say("exact", stoppedText(why), gen).catch(() => null);
        if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
        return "end";
      }
      await this.#conclude(task, turn, gen, "");
      return "end";
    }
    // The planner stopped without acting or finishing. Never end silently: say what was done
    // and that the rest is not (t80 review, "open the billing project and run the tests").
    const spoke = turn.said || turn.held.some(answers);
    await this.#sayHeld(task, turn, gen);
    if (this.#stale(gen) || task.finished) return "end";
    if (!spoke) await this.#say("exact", partialText(task.proven), gen).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
    return "end";
  }

  /** One more try per request, only after a timeout, a lost stream or a model that did not start. */
  #mayAskAgain(task: Task, turn: Turn, result: TurnResult): boolean {
    if (turn.halted || turn.overLimit || task.speculative || task.marks.has("model_retry"))
      return false;
    if (task.turns >= LIVE_AGENT_HARD_TURNS || this.#deps.now() >= taskDeadline(task)) return false;
    const failure = !result.ok
      ? result.error
      : result.end.reason === "error"
        ? result.end.code
        : undefined;
    return failure !== undefined && RETRY_FAILURES.has(failure);
  }

  /** The follow-up fact for this turn's picture; nothing when the picture shows another app. */
  #followUpFactFor(task: Task, obs: ObserveFrame): Pick<LiveAgentTurnRequest, "followUp"> {
    const followUp = task.followUp;
    if (!followUp || this.#share?.kind !== "screen") return {};
    const fact = followUpFact(
      followUp.target,
      followUp.source,
      followUp.at,
      this.#deps.now(),
      obs.app,
      obs.window,
      this.#platform,
    );
    return fact ? { followUp: fact } : {};
  }

  /**
   * H10: the one decision about success, read only from the request's recorded step results.
   * `done` only when every step is proven; any refused, failed, uncertain or unproven step makes
   * it `unverified`. A missed scroll is resolved only by observed content motion in #prove.
   */
  #verdict(task: Task): "done" | "unverified" {
    return task.steps.every((step) => step === "proven") ? "done" : "unverified";
  }

  /** What this turn's held `say` lines tell the person; "OK." or "Let me check." tells nothing. */
  #told(turn: Turn): string | null {
    const told = turn.held
      .map((text) => toSayText(text))
      .filter((text) => text !== "" && answers(text));
    return told.length > 0 ? told.join(" ") : null;
  }

  /** Planner `say` lines held after input are spoken only on a `done` verdict (H10). */
  async #sayHeld(task: Task, turn: Turn, gen: number): Promise<void> {
    if (this.#verdict(task) !== "done" || task.recoveredScroll) return;
    const held = turn.held.splice(0);
    for (const text of held) {
      const exact = turn.exactHeld.has(text);
      await this.#say(exact ? "exact" : "result", text, gen, false, !exact).catch(() => null);
    }
  }

  /**
   * H10: the one place a request's spoken ending is chosen, from `#verdict`. Done: the held lines
   * and the summary. Anything else: only the doubt, and the task ends unverified.
   */
  async #conclude(task: Task, turn: Turn, gen: number, summary: string): Promise<void> {
    await this.#late(task, gen);
    if (this.#stale(gen) || task.finished) return;
    const outcome = this.#verdict(task);
    // Every step was refused before it ran, so nothing happened: say why, not a doubt about an
    // effect ("open System Settings" is refused, never "I could not confirm that it worked").
    const blocker = task.refusals.length > 0 ? task.refusals[task.refusals.length - 1]! : null;
    const refusedOnly =
      outcome !== "done" &&
      blocker !== null &&
      POLICY_REFUSALS.has(blocker) &&
      task.steps.length > 0 &&
      task.steps.every((step) => step === "refused");
    // t93: no step ran at all (each was refused or found its target changed), so say it was not
    // done and why, never "I could not confirm that it worked".
    const nothingRan = outcome !== "done" && !refusedOnly && notRun(task);
    if (outcome === "done") {
      // A turn that only talked has already given its answer in a say line: the summary would
      // say it twice. "OK." or "Let me check." is no answer, so the summary is spoken after it.
      const answered = task.steps.length === 0 && this.#told(turn) !== null;
      // The last look settled the steps and only closed the request: the answer came before it.
      if (!turn.acted && task.answer.length > 0 && this.#told(turn) === null)
        turn.held = [...task.answer];
      await this.#sayHeld(task, turn, gen);
      if (!answered && !task.recoveredScroll)
        await this.#say("result", summary, gen, false, true).catch(() => null);
      else if (answered) {
        // Kept for the next request's context, as a spoken line is.
        const line = toSayText(summary);
        if (line && !APPROVAL_QUESTION.test(line) && !this.#stale(gen)) task.said.push(line);
      }
    } else if (refusedOnly) {
      task.ended = "refused";
      const text =
        blocker === "denied_app"
          ? deniedText()
          : stopText({ reason: "stalled", proven: [], blocker });
      await this.#say("exact", text, gen).catch(() => null);
    } else if (task.refusalDetails.at(-1) === "system_message") {
      await this.#say("exact", SYSTEM_MESSAGE_TEXT, gen).catch(() => null);
    } else if (nothingRan) {
      await this.#say("exact", notDoneText(blocker ?? "stale_target"), gen).catch(() => null);
    } else {
      const seen = task.looked ? (this.#told(turn) ?? (task.answer.join(" ") || summary)) : "";
      if (seen.trim() && APPROVAL_QUESTION.test(toSayText(seen))) {
        const addRule = !task.turnConfirmed && !task.explainedApproval;
        if (addRule) task.explainedApproval = true;
        await this.#say(
          "exact",
          addRule ? `${UNSURE_TEXT} ${CLICK_APPROVE_TEXT}` : UNSURE_TEXT,
          gen,
        ).catch(() => null);
      } else {
        await this.#say("exact", seen.trim() ? seenText(seen) : UNSURE_TEXT, gen).catch(() => null);
      }
    }
    if (!this.#stale(gen) && !task.finished)
      this.#finish(task, refusedOnly ? "refused" : nothingRan ? notRunEnd(task) : outcome);
  }

  /** A simulation can describe a proposed action, never claim an effect. */
  async #preview(task: Task, turn: Turn, gen: number): Promise<void> {
    const refused = task.steps.includes("refused");
    const failed = task.steps.length > 0 || (turn.halted && !turn.asked);
    const outcome = refused ? "refused" : failed ? "failed" : "simulated";
    // Never pass through a planner's completion summary as proof. An
    // informational answer with no action is labelled as a suggestion.
    const rawSuggestion = turn.held.join(" ").trim();
    const suggestion =
      rawSuggestion && APPROVAL_QUESTION.test(toSayText(rawSuggestion))
        ? CLICK_APPROVE_TEXT
        : rawSuggestion;
    const preview = turn.preview.length ? " I would " + turn.preview.join(", then ") + "." : "";
    const line = refused
      ? "Dry run refused a step. No action was taken." + preview
      : failed
        ? "I couldn't preview that step. No action was taken." + preview
        : turn.preview.length
          ? "I would " + turn.preview.join(", then ") + "."
          : suggestion
            ? "Dry run only. No action was taken. The model suggests “" + suggestion + "”"
            : "No actions to preview.";
    await this.#say("exact", line, gen).catch(() => null);
    if (!this.#stale(gen)) this.#finish(task, outcome);
  }

  /** The sample time on the helper clock, with a new grant check before the wait. */
  async #settle(
    task: Task,
    turn: Turn,
    gen: number,
    timeoutMs: number,
    aim: WaitAim = {},
    after = turn.lastT,
  ): Promise<number | null> {
    turn.still = false;
    if (!(await this.#grantOk(task, gen))) return null;
    const reply = await this.#deps.helper
      .request({ op: "waitChange", after, timeoutMs, ...aim })
      .catch(() => null);
    if (this.#stale(gen) || !reply || "error" in reply) return null;
    turn.lostFrames = reply.lost === true;
    turn.still = !turn.lostFrames && !reply.changed;
    turn.clickedTarget = reply.clickedTarget;
    turn.atTarget =
      reply.atTarget === true &&
      (reply.by !== "element" || (aim.obs !== undefined && aim.element !== undefined));
    turn.inRegion = reply.by === "region" && aim.region !== undefined;
    return !turn.lostFrames && reply.changed && reply.t > after ? reply.t : null;
  }

  /**
   * A `wait` line. The planner guesses a time, and most pages are ready sooner: the first waits of
   * a request end soon after the screen changes. Later ones take the whole time, so an app that
   * keeps drawing progress never uses up the request's looks.
   */
  async #pause(task: Task, turn: Turn, gen: number, ms: number): Promise<void> {
    const sleep = (time: number) => new Promise<void>((resolve) => this.#deps.after(time, resolve));
    if (!turn.planned || task.waits >= EARLY_WAITS || ms <= WAIT_FLOOR_MS) return sleep(ms);
    const until = this.#deps.now() + ms;
    await sleep(WAIT_FLOOR_MS);
    if (this.#stale(gen) || task.finished) return;
    const left = until - this.#deps.now();
    if (left <= 0 || !(await this.#grantOk(task, gen))) return;
    const reply = await this.#deps.helper
      .request({
        op: "waitChange",
        after: Math.max(turn.lastT, turn.obs.t, turn.provenT),
        timeoutMs: Math.round(Math.min(left, CHANGE_WAIT_MS * 4)),
      })
      .catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    const rest = until - this.#deps.now();
    if (rest > 0)
      await sleep(
        reply && !("error" in reply) && reply.changed ? Math.min(rest, WAIT_SETTLE_MS) : rest,
      );
  }

  /**
   * Fix 1: where the change after an act should show, for a helper that reads it (`waitTarget`):
   * the look the act was planned on, the acted element, or a patch around the acted point.
   */
  #aim(command: AgentCommand, obs: ObserveFrame, flow: KeyFlow | null = null): WaitAim {
    if (!this.#can("waitTarget")) return {};
    // The helper itself watches the strip along the bottom of Blender's window for these.
    if (flow === "start" || flow === "end") return { obs: obs.obs };
    const target = targetOf(command, obs);
    if (!target) return { obs: obs.obs };
    // A drawing shows in its own box; a drag at its start, along the way and at its drop.
    const gesture = command.verb === "draw" || command.verb === "drag" ? gestureBox(command) : null;
    if (
      (command.verb === "pressElement" ||
        command.verb === "typeElement" ||
        command.verb === "focusElement") &&
      target.element
    )
      return { obs: obs.obs, element: target.element.n };
    const box = gesture ??
      target.element ?? {
        x: target.point.x - AIM_HALF,
        y: target.point.y - AIM_HALF,
        w: 2 * AIM_HALF,
        h: 2 * AIM_HALF,
      };
    const x = Math.max(0, Math.min(Math.round(box.x), obs.frame.width - 1));
    const y = Math.max(0, Math.min(Math.round(box.y), obs.frame.height - 1));
    const w = Math.max(1, Math.min(Math.round(box.w), obs.frame.width - x));
    const h = Math.max(1, Math.min(Math.round(box.h), obs.frame.height - y));
    return { obs: obs.obs, region: { x, y, w, h } };
  }

  /** Verify this input before another one may run. No later step can lend it a result. */
  async #prove(
    task: Task,
    turn: Turn,
    gen: number,
    command: AgentCommand,
    own: ActionClocks,
    postedAt: number,
    helperPost: number,
    dispatch: number,
    focused: boolean,
    copied: boolean,
    opened: Pick<ObserveFrame["app"], "pid" | "bundleId"> | undefined,
    /** The helper saw the protected app it launched in front: nothing else may look at it. */
    inFront: boolean,
    unasked: boolean,
    harmless: boolean,
    flow: KeyFlow | null,
  ): Promise<void> {
    const index = task.steps.push("unproven") - 1;
    turn.lastT = dispatch;
    turn.lostFrames = false;
    turn.atTarget = false;
    turn.inRegion = false;
    const deed = task.deed;
    if (command.verb === "click") task.cell = { x: command.x, y: command.y, moves: 0 };
    let forget: (() => void) | null = null;
    if (flow === "cell") {
      // Until the move is seen, what is typed next may join the text of the cell before it, so the
      // rules read both as one.
      const left = task.typedIn.get(cellKey(task.cell)) ?? "";
      task.cell = { ...(task.cell ?? { x: 0, y: 0 }), moves: (task.cell?.moves ?? 0) + 1 };
      const next = cellKey(task.cell);
      const had = task.typedIn.get(next);
      if (left) task.typedIn.set(next, left + (had ?? ""));
      forget = () => {
        if (had === undefined) task.typedIn.delete(next);
        else task.typedIn.set(next, had);
      };
    }
    // Anything but a key that steers it ends a move in Blender, or leaves it in doubt.
    if (flow !== "steer") task.moving = null;
    if (
      command.verb === "arrange" ||
      command.verb === "place" ||
      command.verb === "window" ||
      command.verb === "visit" ||
      (command.verb === "open" && inFront)
    ) {
      // For a layout or a window step, native done means every AX frame was read back. For a
      // page, native done means the browser is frontmost. An unrelated pixel change cannot prove
      // either.
      task.steps[index] = "proven";
      this.#proven(task, turn, command, deed, flow);
      if (command.verb === "visit")
        task.page = { after: dispatch, title: turn.obs.op === "facts" ? "" : titleOf(turn.obs) };
      const verifiedAt = Math.min(this.#deps.now(), postedAt + (dispatch - helperPost));
      own.markAt("changed", verifiedAt);
      task.clocks?.markAt("changed", verifiedAt);
      return;
    }
    if (copied) {
      // Copying shows nothing on screen; the clipboard's own count says it happened.
      task.steps[index] = "proven";
      this.#proven(task, turn, command, deed, flow);
      return;
    }
    if (flow === "steer" || flow === "choose") {
      // An axis or a digit shows little by itself: the key that ends the move settles it. Choosing
      // a cell or text that is chosen already shows nothing: the text seen in it settles that. The
      // app takes a click and the keys after it in the order they were sent.
      this.#open(task, turn, command, index, "quiet", flow);
      return;
    }
    if (command.verb === "focusElement") {
      if (!focused) {
        task.inputClosed = true;
        return;
      }
      task.steps[index] = "proven";
      this.#proven(task, turn, command, deed, flow);
      // An already focused field needs no visual change and gets no change time.
      return;
    }
    if (turn.obs.op === "facts") {
      // Only a later identity read can prove a launch. A changed frame or a similar name cannot.
      if (
        command.verb === "open" &&
        opened &&
        opened.pid > 0 &&
        opened.bundleId === turn.obs.openBundle
      ) {
        for (;;) {
          if (!(await this.#grantOk(task, gen))) return;
          const seen = await this.#deps.helper
            .request({ op: "facts", frontOnly: true })
            .catch(() => null);
          if (this.#stale(gen) || task.finished) return;
          if (!seen || "error" in seen) break;
          if ("withheld" in seen) {
            // A cold app may still be starting while Persi or a protected app has focus.
            if (seen.withheld !== "persi_front" && seen.withheld !== "denied_app") break;
          } else if (
            seen.t > dispatch &&
            seen.app.pid === opened.pid &&
            seen.app.bundleId === opened.bundleId
          ) {
            task.steps[index] = "proven";
            task.opened = followUpTarget(seen.app, seen.window, null, this.#platform);
            this.#proven(task, turn, command, deed, flow);
            const changedAt = Math.min(this.#deps.now(), postedAt + (seen.t - helperPost));
            own.markAt("changed", changedAt);
            task.clocks?.markAt("changed", changedAt);
            return;
          }
          if (this.#deps.now() >= postedAt + OPEN_PROOF_MS) break;
          await new Promise<void>((resolve) =>
            this.#deps.after(task.boost ? FAST_OPEN_PEEK_MS : OPEN_PEEK_MS, resolve),
          );
          if (this.#stale(gen) || task.finished) return;
        }
      }
      task.inputClosed = true;
      return;
    }
    const launched =
      command.verb === "open" || command.verb === "openFolder" || command.verb === "openFile";
    const aim = this.#aim(command, turn.obs, flow);
    const wait = task.asked ? APPROVED_WAIT_MS : CHANGE_WAIT_MS;
    const until = this.#deps.now() + wait;
    let at = command.verb === "move" ? null : await this.#settle(task, turn, gen, wait, aim);
    if (this.#stale(gen) || task.finished) return;
    // Once typing loses the comparison, a later screen or focus change cannot prove the write.
    const typing = command.verb === "type" || command.verb === "typeElement";
    // An approved step (Delete by press, click or key) counts only where it acted, by the window it
    // brings or closes, or by its control leaving the window: a repaint somewhere else on the
    // screen says nothing about the item it was for. Without a target to watch, a changed frame
    // alone never confirms it.
    const approvedPress =
      task.asked &&
      !typing &&
      flow === null &&
      !launched &&
      command.verb !== "move" &&
      command.verb !== "scroll";
    // A key that moves between cells, or starts or ends a move, counts only where that shows.
    const placed = typing || flow !== null || approvedPress;
    const there = () => turn.atTarget || (approvedPress && turn.inRegion);
    // Something changed after the act, even if a later wait for its own spot saw nothing more.
    let changed = at !== null;
    // A change elsewhere came first: an approved step keeps the rest of its time for its own.
    for (let i = 0; task.asked && placed && at !== null && !there(); i++) {
      const left = Math.round(until - this.#deps.now());
      if (left <= 0 || i >= MAX_LATE_CHANGES) break;
      at = await this.#settle(task, turn, gen, left, aim, at);
      if (this.#stale(gen) || task.finished) return;
      changed ||= at !== null;
    }
    // A press that changed the screen only elsewhere, or lost the comparison, may still have
    // brought the window it names: look once for that.
    const elsewhere = approvedPress && !there() && (changed || turn.lostFrames);
    if (placed && !there()) at = null;
    if (launched || command.verb === "move" || (turn.lostFrames && !placed) || elsewhere) {
      let look = await this.#peek(task, gen);
      // t93: a cold launch shows a change (the old app stepping back) before the new app is in
      // front, so the first look can be too early. Look again, briefly, until it is or time is up.
      const isOpened = (seen: ObserveFrame | null) =>
        !!seen &&
        opened !== undefined &&
        seen.app.pid === opened.pid &&
        seen.app.bundleId === opened.bundleId;
      while (
        launched &&
        opened !== undefined &&
        !isOpened(look) &&
        this.#deps.now() < postedAt + OPEN_PROOF_MS
      ) {
        await new Promise<void>((resolve) =>
          this.#deps.after(task.boost ? FAST_OPEN_PEEK_MS : OPEN_PEEK_MS, resolve),
        );
        if (this.#stale(gen) || task.finished) return;
        look = await this.#peek(task, gen);
      }
      const before = turn.obs;
      // The comparison was lost because windows changed, and the new one may still be coming.
      for (
        let i = 0;
        i < WINDOW_PEEKS &&
        opensWindow(command, before) &&
        look &&
        look.window?.id === before.window?.id &&
        this.#deps.now() < until;
        i++
      ) {
        await new Promise<void>((resolve) => this.#deps.after(OPEN_PEEK_MS, resolve));
        if (this.#stale(gen) || task.finished) return;
        look = await this.#peek(task, gen);
        if (this.#stale(gen) || task.finished) return;
      }
      at = null;
      if (look && command.verb === "move") {
        // ScreenCaptureKit excludes the cursor. This position was read anew
        // by the helper after dispatch, even if the screen pixels stayed still.
        if (sameViewOf(viewOf(before), look) && look.cursor && !moved(look.cursor, command))
          at = helperPost + Math.max(0, this.#deps.now() - postedAt);
      } else if (look && look.t > dispatch) {
        const matched = launched
          ? opened !== undefined &&
            look.app.pid === opened.pid &&
            look.app.bundleId === opened.bundleId
          : expectedTransition(command, before, look) ||
            (approvedPress && controlGone(command, before, look));
        if (matched) at = look.t;
        if (matched && launched)
          task.opened = followUpTarget(
            look.app,
            look.window,
            command.verb === "openFolder" ? command.path : null,
            this.#platform,
          );
      }
    }
    if (this.#stale(gen) || task.finished) return;
    if (
      at === null &&
      command.verb === "scroll" &&
      !turn.lostFrames &&
      task.scrolled.includes(scrollWay(command))
    ) {
      // t98: an earlier scroll this way moved, frames came and this one moved nothing: the end of
      // what scrolls there. Scrolling cannot do harm, so input stays open ("scroll 5 times" no
      // longer ends refused at the bottom), and later scrolls the same way in this turn are
      // skipped. A first scroll that moves nothing stays unproven (finding 21).
      task.steps[index] = "proven";
      turn.scrollEnd = scrollWay(command);
      if (!turn.held.includes(SCROLL_END_TEXT)) turn.held.push(SCROLL_END_TEXT);
      turn.exactHeld.add(SCROLL_END_TEXT);
      return;
    }
    const missed = task.missedScroll;
    const direction = scrollGoal(task.text);
    if (
      missed &&
      missed.count === index &&
      direction &&
      scrollDirection(command) === direction &&
      sameScrollWindow(missed.before, turn.obs) &&
      !turn.lostFrames
    ) {
      const fresh = await this.#observe(task, gen, undefined, true);
      if (this.#stale(gen) || task.finished) return;
      if (fresh && fresh.t > dispatch && contentScrolled(turn.obs, fresh, direction)) {
        // Keep history and act indexes intact. No other failed or uncertain step is replaced.
        task.steps.fill("proven", 0, index);
        task.recoveredScroll = true;
        at = fresh.t;
      }
    }
    if (at === null) {
      if (unasked) {
        this.#open(task, turn, command, index, harmless ? "quiet" : "unseen", flow);
        // The picture is still the one the answer was planned on: its next presses may follow. The
        // rules or the risk check cleared this one, or it would have been asked about.
        if (command.verb === "pressElement" && turn.still && !task.recovered)
          turn.quietPress = true;
        else this.#quiet(task, turn, command);
      } else task.inputClosed = true;
      return;
    }
    task.steps[index] = "proven";
    forget?.();
    turn.provenT = at;
    this.#proven(task, turn, command, deed, flow);
    if (command.verb === "scroll") {
      const way = scrollWay(command);
      if (!task.scrolled.includes(way)) task.scrolled.push(way);
    }
    if (command.verb === "scroll" && command.dy !== 0 && turn.obs.window) {
      this.#lastScroll = { dy: command.dy, atMs: postedAt, view: viewOf(turn.obs) };
    }
    const changedAt = Math.min(this.#deps.now(), postedAt + (at - helperPost));
    own.markAt("changed", changedAt);
    task.clocks?.markAt("changed", changedAt);
  }

  /**
   * A short look for proof, gated like every capture. Null when no frame could be had; a missing
   * frame is not evidence either way.
   */
  async #peek(task: Task, gen: number): Promise<ObserveFrame | null> {
    if (!(await this.#grantOk(task, gen))) return null;
    // No yield: Persi in front now is the person's choice, and the look is no evidence then.
    const reply = await this.#deps.helper
      .request({ op: "observe", elements: false })
      .catch(() => null);
    this.#missed(task, reply);
    if (this.#stale(gen) || task.finished) return null;
    if (reply && "withheld" in reply && reply.withheld === "stopped") {
      this.#finish(task, "stopped");
      return null;
    }
    const outside = reply && "withheld" in reply ? this.#outsideReason(reply.withheld) : null;
    if (outside) {
      await this.#outside(task, gen, outside);
      return null;
    }
    if (!reply || "error" in reply || "withheld" in reply) return null;
    if (!this.#inScope(reply.app.bundleId)) {
      await this.#outside(task, gen);
      return null;
    }
    return reply;
  }

  /**
   * M2: after a Guide step was shown, waits for the person, then looks again. The lesson moves on
   * only when `lessonEvidence` finds the result at the step's target; the look is then the next
   * turn's frame. A change elsewhere shows the same step again and ends as asked; no change ends
   * as asked. The look happens even when the wait saw no change: a new app's window can appear
   * where the change wait cannot see it (R3-1).
   */
  async #awaitLesson(
    task: Task,
    turn: Turn,
    shown: ObserveFrame,
    lines: readonly LessonLine[],
    gen: number,
  ): Promise<"end" | ObserveFrame> {
    let changed = (await this.#settle(task, turn, gen, GUIDE_WAIT_MS)) !== null;
    if (this.#stale(gen) || task.finished) return "end";
    let look = await this.#observe(task, gen);
    if (!look || this.#stale(gen) || task.finished) return "end";
    let evidence = lessonEvidence(lines, shown, look, changed, turn.clickedTarget, turn.atTarget);
    if (evidence === "none" && turn.lostFrames && sameViewOf(viewOf(shown), look)) {
      // Planning and speech can outlast the idle lease. Restore the mark
      // on this freshly authorized, unchanged view and wait once more.
      const marks = lines.filter((line) => line.kind === "ink");
      turn.lastT = Math.max(look.t, await this.#showLines(marks, viewOf(shown), look, gen));
      if (this.#stale(gen) || task.finished) return "end";
      const baseline = look;
      changed = (await this.#settle(task, turn, gen, GUIDE_WAIT_MS)) !== null;
      if (this.#stale(gen) || task.finished) return "end";
      look = await this.#observe(task, gen);
      if (!look || this.#stale(gen) || task.finished) return "end";
      evidence = lessonEvidence(lines, baseline, look, changed, turn.clickedTarget, turn.atTarget);
    }
    if (evidence === "none") {
      this.#finish(task, "asked");
      return "end";
    }
    if (evidence === "check") {
      this.#feedback(
        task,
        "The learner clicked the marked control. Check the visible result before continuing. Other changes may be unrelated. Mark the step again if it is incomplete.",
      );
      return look;
    }
    if (evidence === "elsewhere" && lines.every((line) => line.kind !== "ink")) {
      // A spoken-only instruction has no mark. Ask for a visual check
      // on this new frame without claiming the person completed it.
      this.#feedback(
        task,
        "Check the last spoken step against the screen. The change may be unrelated. Mark the target if the step is incomplete.",
      );
      return look;
    }
    if (evidence === "elsewhere") {
      await this.#say(
        "exact",
        "That doesn't look like this step yet. Here it is again.",
        gen,
      ).catch(() => null);
      if (this.#stale(gen) || task.finished) return "end";
      await this.#showLines(lines, viewOf(shown), look, gen);
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "asked");
      return "end";
    }
    task.clocks?.mark("changed");
    this.#feedback(
      task,
      "The learner did the last step at its target. Check the result on the screen before the next step.",
    );
    return look;
  }

  #enqueue(task: Task, turn: Turn, line: ParsedLine, gen: number): void {
    // The risk score starts as soon as the line is parsed, so it is ready at the head.
    let decision: Promise<number | null> | null = null;
    // Keys and text are scored when they are about to run, against the focus they land on
    // (M-05); a pointer target is known from the frame, so its score starts now.
    if (
      line.kind === "command" &&
      !isKeyed(line.command) &&
      allowedInMode(line, this.#mode).admit
    ) {
      const aimed = targetOf(line.command, turn.obs);
      const target = aimed?.element ? { role: aimed.element.role, name: aimed.element.name } : null;
      // Read again with the live focus before the step runs (`#command`): this only keeps a
      // needless check out of the queue the needed ones wait in.
      const settled =
        turn.obs.op === "observe" &&
        stepClass(
          line.command,
          {
            task: task.original,
            app: { name: turn.obs.app.name, bundleId: turn.obs.app.bundleId },
            ...(turn.obs.window ? { windowTitle: turn.obs.window.title } : {}),
            ...(aimed?.element ? { nearby: nearTo(turn.obs, aimed.point) } : {}),
            target,
            reachable: aimed?.reachable ?? [],
            focused: turn.focus,
            typedSinceFocus: task.typedSinceFocus,
            speculative: false,
          },
          this.#platform,
        ) === "clear";
      if (!settled) decision = this.#decide(task, turn, line, target);
    }
    const item: Item = { line, decision };
    turn.chain = turn.chain.then(() => this.#process(task, turn, item, gen));
  }

  /**
   * The risk score for a line, or null when no check is on or the line needs none. `scored` names
   * the step for the check when its own line cannot (a part of handwriting). A step whose line the
   * check would refuse is never sent: it has no score, so a step the score counts for asks.
   */
  #decide(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    target: SafetyTarget | null,
    scored?: string,
  ): Promise<number | null> | null {
    const grant = this.#deps.grants.grant;
    if (
      !grant ||
      grant.decider === "off" ||
      !needsRiskScore(line.command) ||
      !this.#inScope(turn.obs.app.bundleId) ||
      (grant.share.kind === "app" && leavesApp(line.command, this.#platform))
    )
      return null;
    const command = decideLine(line, scored);
    if (command === null) return Promise.resolve(null);
    const request: LiveAgentDecideRequest = {
      session: grant.session,
      command,
      target: target ? { role: target.role, name: target.name } : null,
      app: grant.share.kind === "app" ? sharedAppLabel(grant.share) : turn.obs.app.name,
      task: task.original,
    };
    // The very same question on one look ("+" pressed twice) has its answer already. A new look is
    // always asked anew (H1), and a missing score is never kept.
    const key = JSON.stringify([command, request.target, request.app, request.task]);
    const known = turn.scores.get(key);
    if (known) return known;
    const signal = turn.abort.signal;
    // The check belongs to the turn that planned the line, even when it runs after the stream.
    const timing = task.turnsMs.at(-1);
    const lanes = grant.provider === "codex-plan" && grant.decider === "planner" ? DECIDE_LANES : 1;
    const lane = this.#decideNext++ % lanes;
    const asked = this.#decideLanes[lane]!.catch(() => undefined)
      .then(async () => {
        if (signal.aborted || !this.#inScope(turn.obs.app.bundleId)) return null;
        const startedAt = this.#deps.now();
        this.#stamp(task, "riskStart", startedAt);
        const answer = await this.#deps.server.decide(request, signal);
        const answeredAt = this.#deps.now();
        this.#stamp(task, "riskReply", answeredAt);
        if (timing && (timing.checks?.length ?? 0) < LOG_MAX_CHECKS)
          (timing.checks ??= []).push(Math.round(answeredAt - startedAt));
        return decisionScore(request, answer);
      })
      .catch(() => null);
    this.#decideLanes[lane] = asked;
    turn.scores.set(key, asked);
    void asked.then((score) => {
      if (score === null && turn.scores.get(key) === asked) turn.scores.delete(key);
    });
    return asked;
  }

  async #process(task: Task, turn: Turn, item: Item, gen: number): Promise<void> {
    if (this.#stale(gen) || turn.halted || task.finished || task.recoveredScroll) return;
    let line = item.line;
    if (
      line.kind !== "note" &&
      line.kind !== "prose" &&
      !(line.kind === "command" && line.command.verb === "pressElement")
    ) {
      this.#endQuiet(task, turn);
      if (turn.halted) return;
    }
    // Consecutive place lines run as one command: any other line ends the group first.
    if (
      turn.places.length > 0 &&
      line.kind !== "place" &&
      line.kind !== "note" &&
      line.kind !== "prose"
    ) {
      await this.#flushPlaces(task, turn, gen);
      if (this.#stale(gen) || turn.halted || task.finished) return;
    }
    if (task.speculative && !admitsSpeculative(line)) {
      // The head waits for the end of speech, and everything behind it waits too.
      await task.promoted.promise;
      if (this.#stale(gen) || turn.halted || task.finished || task.speculative) return;
    }
    if (
      line.kind === "command" ||
      line.kind === "openFolder" ||
      line.kind === "handwrite" ||
      line.kind === "place" ||
      line.kind === "handoff" ||
      line.kind === "consult" ||
      (line.kind === "say" && this.#mode === "guide")
    ) {
      // New speech may still finish the sentence: nothing runs or is said on half of it.
      await this.#awaitSpeech(task, gen);
      if (this.#stale(gen) || turn.halted || task.finished) return;
      // The same words came again after a step: this request had more to do, so they replace it.
      if (this.#next.length > 0 && task.posted) {
        task.ended ??= "overtaken";
        task.marks.add("replaced");
        return this.#finish(task, this.#overtaken(task));
      }
    }
    if (
      this.#share?.kind === "app" &&
      (line.kind === "openFolder" ||
        line.kind === "handoff" ||
        (line.kind === "command" && leavesApp(line.command, this.#platform)))
    ) {
      turn.halted = true;
      turn.abort.abort();
      return this.#outside(task, gen);
    }
    if (line.kind === "openFolder" && this.#mode === "guide") {
      // Guide only points the way: a folder is never opened, and nothing is looked up for it.
      this.#history(task, line, "refused", "guide mode never acts");
      return;
    }
    if (
      line.kind === "openFolder" ||
      (line.kind === "command" &&
        line.command.verb === "open" &&
        this.#mode !== "guide" &&
        this.#can("apps"))
    ) {
      // A name from the planner or the grammar is found in the index before the gate, the same
      // way a spoken open is: by bundle id, or the person is asked, never a guess.
      const found = await this.#resolveLine(task, turn, line, gen);
      if (!found || this.#stale(gen) || turn.halted || task.finished) return;
      line = found;
    }
    const admission = allowedInMode(line, this.#mode);
    if (!admission.admit) {
      this.#history(task, line, line.kind === "reject" ? "rejected" : "refused", admission.reason);
      if (line.kind === "reject") {
        turn.rejected = true;
        // Nothing ran, and the planner writes it anew: open like a step whose target moved.
        const index = task.steps.push("missed") - 1;
        task.open.set(index, {
          deed: { ...NO_DEED, words: "a step that could not be read" },
          turn,
          command: null,
          after: 0,
          aim: {},
          flow: null,
          asked: false,
        });
        this.#feedback(task, `A line was rejected: ${ONE_LINE(admission.reason, 200)}.`);
      }
      return;
    }
    switch (line.kind) {
      case "prose":
      case "note":
        return;
      case "ink":
        return this.#ink(task, turn, line, gen);
      case "say": {
        turn.said = true;
        task.talked = true;
        this.#history(task, line, "ok");
        if (this.#mode !== "guide") {
          // A turn with a real confirmation card already asked on the card; drop any prose
          // approval question so it never leaks into held speech or `task.answer`.
          if (task.turnConfirmed && APPROVAL_QUESTION.test(toSayText(line.text))) return;
          // Even a leading line may claim success for a later, refused command.
          // Wait until the complete turn and its effects are known.
          if (!turn.held.includes(line.text)) turn.held.push(line.text);
          return;
        }
        if (this.#mode === "guide") {
          const kept = APPROVAL_QUESTION.test(toSayText(line.text))
            ? CLICK_APPROVE_TEXT
            : line.text;
          turn.step.push({ kind: "say", text: kept });
        }
        const t = await this.#say("result", line.text, gen, false, true);
        // A visible target already accepts clicks while narration plays. Speech alone
        // starts the wait when the instruction finishes.
        if (t !== null && !turn.guideMarked) turn.lastT = Math.max(turn.lastT, t);
        return;
      }
      case "done":
        // Said at the end of the turn, and only if the result is confirmed.
        turn.done = true;
        turn.summary = line.summary;
        return;
      case "consult":
        task.committed = true;
        if (admission.simulated) {
          this.#history(task, line, "simulated");
          return;
        }
        return this.#consult(task, turn, line, gen);
      case "handoff":
        // A hand-off ends the turn: no later line of the same answer runs, before or after the
        // pill (H-08).
        if (
          this.#mode === "act" &&
          !admission.simulated &&
          turn.planned &&
          !task.keptHere &&
          !turn.acted &&
          task.steps.length === 0 &&
          doneOnScreen(task.original)
        ) {
          task.keptHere = true;
          task.committed = true;
          turn.halted = true;
          if (!turn.open) turn.abort.abort();
          this.#history(task, line, "refused", "this is work for this screen");
          this.#feedback(
            task,
            "Do this yourself, on this screen. Hand it over only if no app or page here can do it.",
          );
          return;
        }
        turn.asked = true;
        turn.halted = true;
        turn.abort.abort();
        task.committed = true;
        if (admission.simulated) {
          turn.preview.push("ask you before sending the request to Persi");
          this.#history(task, line, "simulated");
          return;
        }
        await this.#reviewSend(task, gen, task.text, line);
        return;
      case "command":
        task.committed = true;
        if (
          line.command.verb === "type" &&
          /[\t\r\n]/.test(line.command.text) &&
          onSheet(turn.obs.app.bundleId, turn.focus ?? turn.obs.focused) &&
          // A click in this answer may have put the keyboard in a field of a dialog.
          !(turn.focusHint && TEXT_ROLE.test(turn.focusHint.role))
        ) {
          // An earlier line of this answer may have moved the keyboard, to a search field say. The
          // text is split only when it is on the sheet now; elsewhere it is judged whole.
          const onGrid = admission.simulated || (await this.#onGrid(task, turn, gen));
          if (onGrid === null) return;
          if (onGrid)
            return this.#cells(task, turn, line, line.command.text, admission.simulated, gen);
        }
        return this.#command(task, turn, line, item.decision, admission.simulated, gen);
      case "handwrite":
        return this.#handwrite(task, turn, line, admission.simulated, gen);
      case "place":
        if (turn.places.length >= LIVE_AGENT_MAX_PLACE) {
          this.#history(task, line, "refused", "place moves at most 4 windows at once");
          this.#halt(
            task,
            turn,
            "A place line was refused: place moves at most 4 windows at once.",
          );
          return;
        }
        turn.places.push({ ask: line.place, line });
        return;
      case "reject":
        return;
    }
  }

  /**
   * `handwrite`: the words as the `draw` commands the grammar made, in order, each through the
   * whole gate like a written `draw`. The history keeps the one handwrite line, never the strokes.
   */
  async #handwrite(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "handwrite" }>,
    simulated: boolean,
    gen: number,
  ): Promise<void> {
    task.committed = true;
    const parts = line.commands.length;
    // A model's handwriting is scored once, by its words and box: every part is the same
    // request, so each part waits on that one answer, and a missing answer asks as on any draw.
    const first = line.commands[0];
    const scored = `draw handwriting ${quoteText(line.text)} inside ${line.box.x} ${line.box.y} ${line.box.w} ${line.box.h}`;
    const decision =
      first && turn.planned
        ? this.#decide(task, turn, madeLine(first, line.canonical), null, scored)
        : null;
    for (const [i, command] of line.commands.entries()) {
      if (this.#stale(gen) || turn.halted || task.finished) return;
      const part = madeLine(command, line.canonical);
      this.#shownAs.set(part, { line, part: i + 1, of: parts });
      await this.#command(task, turn, part, decision, simulated, gen);
      // A part that did not finish ends the writing: the rest would not line up.
      if (task.inputClosed || ["refused", "failed", "missed"].includes(task.steps.at(-1) ?? ""))
        return;
    }
  }

  /** Whether the keyboard is on the sheet right now, read again. Null when the turn ended. */
  async #onGrid(task: Task, turn: Turn, gen: number): Promise<boolean | null> {
    for (let tries = 0; ; tries++) {
      const fresh = await this.#recheck(task, turn, gen, {
        pointer: !turn.acted,
        bind: true,
        once: tries > 0,
      });
      if (!fresh) return null;
      const on = onSheet(turn.obs.app.bundleId, fresh.focused);
      // A focus this turn knew stays, so the step that follows sees that the keyboard moved.
      if (on || turn.focus === null) turn.focus = fresh.focused;
      if (on) return true;
      if (tries >= SETTLE_LOOKS) return false;
      await new Promise<void>((resolve) => this.#deps.after(SETTLE_LOOK_MS, resolve));
      if (this.#stale(gen) || task.finished) return null;
    }
  }

  /**
   * A table typed into a sheet: each cell's text, then the key that leaves the cell, in order, each
   * through the whole gate like a written step. Only text with a break in it comes here, so the
   * approval for several lines in an unknown field is not asked for cells the person can see.
   */
  async #cells(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    text: string,
    simulated: boolean,
    gen: number,
  ): Promise<void> {
    const steps = text
      .replace(/\r\n?/g, "\n")
      .split(/([\t\n])/)
      .filter((part) => part !== "")
      .map((part): AgentCommand =>
        part === "\t" || part === "\n"
          ? { verb: "press", keys: [part === "\t" ? "tab" : "return"] }
          : { verb: "type", text: part },
      );
    for (const command of steps) {
      if (this.#stale(gen) || turn.halted || task.finished) return;
      await this.#command(
        task,
        turn,
        madeLine(command, formatCommand(command)),
        null,
        simulated,
        gen,
        !simulated,
      );
      if (task.inputClosed || ["refused", "failed", "missed"].includes(task.steps.at(-1) ?? ""))
        return;
    }
  }

  /** The place lines waiting in this turn, resolved by name and run as one `place` command. */
  async #flushPlaces(task: Task, turn: Turn, gen: number): Promise<void> {
    const group = turn.places.splice(0);
    if (group.length === 0 || this.#stale(gen) || turn.halted || task.finished) return;
    task.committed = true;
    const first = group[0]!.line;
    if (this.#share?.kind !== "screen") return this.#outside(task, gen);
    const index = this.#can("apps") ? await this.#appIndex(gen) : null;
    if (this.#stale(gen) || turn.halted || task.finished) return;
    const plan = resolvePlace(
      group.map((item) => item.ask),
      index,
      { name: turn.obs.app.name, bundleId: turn.obs.app.bundleId },
    );
    if (plan.kind === "refuse") {
      for (const item of group) this.#history(task, item.line, "refused", plan.reason);
      if (!turn.planned) {
        // A spoken place: the person hears why, and nothing moved.
        task.steps.push("refused");
        turn.said = true;
        turn.halted = true;
        await this.#say("exact", plan.text, gen).catch(() => null);
        if (plan.choice && !this.#stale(gen) && !task.finished) {
          // A tie of open apps: the next request may answer it ("the second one").
          this.#choice = { ...plan.choice, slot: "app", at: this.#deps.now() };
          task.ended = "ambiguous";
          this.#finish(task, "asked");
        }
        return;
      }
      this.#halt(task, turn, plan.text, "refused");
      return;
    }
    const made = madeLine(plan.command, plan.canonical);
    this.#shownAs.set(made, { line: { ...first, canonical: plan.canonical }, part: 1, of: 1 });
    const admission = allowedInMode(made, this.#mode);
    if (!admission.admit) return;
    await this.#command(task, turn, made, null, admission.simulated, gen);
  }

  /**
   * An `open` or `open folder` line, found by name: the typed command with a bundle id and a
   * path Persi chose, or null when the request ended with a question or the turn halted.
   */
  async #resolveLine(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" | "openFolder" }>,
    gen: number,
  ): Promise<Extract<ParsedLine, { kind: "command" }> | null> {
    const folder = line.kind === "openFolder";
    if (folder && !(this.#can("apps") && this.#can("folders"))) {
      this.#history(task, line, "refused", "not_folder");
      this.#halt(
        task,
        turn,
        onThisMachine(
          "This Mac cannot open folders by name yet. Say so in one line and write done.",
          this.#platform,
        ),
        "refused",
      );
      return null;
    }
    const name = line.kind === "openFolder" ? line.name : (line.command as { name: string }).name;
    const request: OpenRequest = {
      steps:
        line.kind === "openFolder"
          ? [{ kind: "folder", name: line.name, app: line.app, noun: true }]
          : [{ kind: "app", name }],
      strict: true,
    };
    // A command this Mac already resolved names an app of the index by its bundle id.
    if (
      !folder &&
      (turn.obs.op === "facts" ||
        (!opensAlone(name) && this.#apps?.entries.some((entry) => entry.bundleId === name)))
    )
      return line as Extract<ParsedLine, { kind: "command" }>;
    const plan = await resolveOpen(
      request,
      `open ${name}`,
      this.#lookup(gen, turn.obs.app.bundleId),
    );
    if (this.#stale(gen) || turn.halted || task.finished) return null;
    if (plan.kind === "pass") {
      if (!folder) return line as Extract<ParsedLine, { kind: "command" }>;
      this.#history(task, line, "refused", "folder_not_found");
      this.#halt(task, turn, "A step was refused: folder_not_found.", "refused");
      return null;
    }
    task.resolved = plan.resolved;
    if (isUnmatched(plan)) {
      this.#history(task, line, "refused", folder ? "folder_not_found" : "app_not_found");
      this.#halt(task, turn, onThisMachine(NO_SUCH_NAME, this.#platform), "refused");
      return null;
    }
    if (plan.kind === "ask") {
      // A tie among protected apps opens one by the answer alone, so the person's own words must
      // ask for each protected app in it before the question is put.
      const guarded =
        this.#platform === "macos" && this.#share?.kind !== "app"
          ? (plan.choice?.slot === "app" || plan.choice?.slot === "appFor"
              ? (plan.choice.entries as readonly AppEntry[])
              : []
            ).filter((entry) => opensAlone(entry.bundleId))
          : [];
      if (guarded.length > 0) {
        const said = [task.heard, this.#lastSaid];
        if (
          !guarded.every((entry) =>
            asksForGuardedApp(
              said,
              entry.bundleId,
              entry.names[0] ?? entry.bundleId,
              // A folder's app tie carries the folder's name, never the app's.
              plan.choice?.slot === "app" ? name : undefined,
            ),
          )
        ) {
          this.#history(task, line, "denied", "opens only when the person names it");
          this.#halt(task, turn, NOT_ASKED_FOR, "refused");
          return null;
        }
      }
      // A tie, or a name close to others: one plain answer ends the request, no guessing.
      task.ended = plan.end;
      task.steps.push("refused");
      this.#history(task, line, "refused", folder ? "folder_not_found" : "app_not_found");
      turn.abort.abort();
      turn.halted = true;
      await this.#say("exact", plan.text, gen).catch(() => null);
      if (this.#stale(gen) || task.finished) return null;
      if (plan.choice) this.#choice = { ...plan.choice, at: this.#deps.now() };
      this.#finish(task, "asked");
      return null;
    }
    const step = plan.steps[plan.steps.length - 1]!;
    if (step.alone && this.#mode === "act" && this.#share?.kind !== "app") {
      // Words on the screen could have written this line, so the person's own words must ask for it.
      if (!asksForGuarded([task.heard, this.#lastSaid], step, folder ? undefined : name)) {
        this.#history(task, line, "denied", "opens only when the person names it");
        this.#halt(task, turn, NOT_ASKED_FOR, "refused");
        return null;
      }
      // The rest of the request, if any, is the person's: nothing after this line runs.
      turn.halted = true;
      turn.abort.abort();
      // A step just before may have shown its effect only now.
      await this.#late(task, gen);
      if (this.#stale(gen) || task.finished) return null;
      task.note = aloneText(step.label);
      const lines = turn.held.splice(0);
      await this.#launch(task, step, gen, {
        held: lines.length > 0 ? lines : [...task.answer],
        exactHeld: turn.exactHeld,
      });
      return null;
    }
    if (step.denied) {
      this.#history(task, line, "denied", "never opens this app");
      this.#halt(task, turn, "A step was refused: never opens this app.", "refused");
      return null;
    }
    return openLine(step);
  }

  /**
   * Says one line; the helper's time when it was said, or null. `kind` says what the line reports
   * (`SayKind`): a GPT-Live voice may reword a `result` line, never an `exact` one.
   */
  async #say(
    kind: SayKind,
    text: string,
    gen?: number,
    windowQuestion = false,
    fromPlanner = false,
  ): Promise<number | null> {
    let line = toSayText(text);
    if (!line || this.#closed || (gen !== undefined && this.#stale(gen))) return null;
    // A planner can still ask in a say line or summary. Only planner-authored lines are filtered
    // (never assistant handoff questions or quoted read-back text). A turn that already showed a
    // real confirmation card suppresses the prose question; otherwise explain the click-only rule
    // once per task (even after earlier safe steps).
    if (fromPlanner && APPROVAL_QUESTION.test(line)) {
      if (this.#task?.turnConfirmed || this.#task?.explainedApproval) return null;
      if (this.#task) this.#task.explainedApproval = true;
      kind = "exact";
      line = CLICK_APPROVE_TEXT;
    }
    this.#task?.said.push(line);
    if (this.#deps.speak) this.#aloud = `${this.#aloud} ${line}`.slice(-1_000);
    // Only the native synthesizer knows whether this line actually plays.
    const reply = await this.#deps.helper.request(
      {
        op: "say",
        ...(windowQuestion ? { windowQuestion: true as const } : {}),
        text: line,
        speak: this.#deps.speak,
      },
      { kind },
    );
    return "t" in reply ? reply.t : null;
  }

  async #ink(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "ink" }>,
    gen: number,
  ): Promise<void> {
    if (
      task.bound &&
      task.speculative &&
      !this.#voice.isLive(task.bound.utterance, task.bound.revision)
    )
      return;
    if (turn.obs.op !== "observe") return this.#finish(task, "refused");
    const wire = inkToWire(line.ink, turn.obs.elements, turn.obs.frame);
    if (!wire) {
      this.#history(
        task,
        line,
        "rejected",
        line.ink.shape === "text" ? "no handwriting for that text" : "no such element",
      );
      return;
    }
    if (line.ink.shape !== "clear")
      this.#state(
        "working",
        undefined,
        line.ink.shape === "pointElement" || line.ink.shape === "point"
          ? "Point out the control"
          : "Highlight the screen",
      );
    task.clocks?.mark("firstTarget");
    const reply = await this.#deps.helper
      .request({ op: "ink", obs: turn.obs.obs, ...wire })
      .catch(() => null);
    if (this.#stale(gen)) return;
    turn.drew = true;
    task.drew = true;
    // A change while the model was still writing is not the person doing the step.
    if (reply && "t" in reply) turn.lastT = Math.max(turn.lastT, reply.t);
    const drawn = Boolean(reply && "drawn" in reply && reply.drawn);
    turn.guideMarked = drawn && line.ink.shape !== "clear";
    if (drawn) {
      const named =
        line.ink.shape === "pointElement"
          ? turn.obs.elements.find((element) => element.n === (line.ink as { n: number }).n)
          : undefined;
      turn.step.push({
        kind: "ink",
        ink: line.ink,
        element: named ? { role: named.role, name: named.name } : null,
      });
    }
    this.#history(task, line, drawn ? "ok" : "error");
  }

  // ---------------------------------------------------------------------------------------------
  // Guide lessons: "repeat" and "back" show a kept step again, with no model call

  #keepStep(task: Task, obs: ObserveFrame, lines: readonly LessonLine[]): void {
    if (lines.length === 0) return;
    // A step after "back" replaces the ones that came after it.
    this.#lesson = this.#lesson.slice(0, this.#lessonAt + 1);
    this.#lesson.push({
      request: task.text,
      lines: [...lines],
      view: viewOf(obs),
    });
    if (this.#lesson.length > LESSON_MAX_STEPS)
      this.#lesson.splice(0, this.#lesson.length - LESSON_MAX_STEPS);
    this.#lessonAt = this.#lesson.length - 1;
  }

  async #lessonStep(task: Task, which: "repeat" | "back", gen: number): Promise<void> {
    task.committed = true;
    task.local = true;
    this.#clocks(task, "guide");
    if (this.#lessonAt < 0) {
      await this.#say("exact", "There is no step to show again yet.", gen).catch(() => null);
      if (!this.#stale(gen)) this.#finish(task, "asked");
      return;
    }
    if (which === "back" && this.#lessonAt === 0) {
      await this.#say("exact", "This is the first step.", gen).catch(() => null);
      if (!this.#stale(gen)) this.#finish(task, "asked");
      return;
    }
    const at = which === "back" ? this.#lessonAt - 1 : this.#lessonAt;
    const step = this.#lesson[at]!;
    // A new look: marks are drawn on the screen as it is now, never on an old frame.
    const obs = await this.#observe(task, gen);
    if (!obs || this.#stale(gen) || task.finished) return;
    this.#lessonAt = at;
    // The step continues the request it answered, so the next turn knows the lesson.
    task.text = step.request;
    const turn: Turn = { ...this.#newTurn(obs), planned: false };
    turn.lastT = Math.max(turn.lastT, await this.#showLines(step.lines, step.view, obs, gen));
    if (this.#stale(gen) || task.finished) return;
    // The repeated step's marks are judged where they were drawn now, on this frame (M2).
    const redrawn = step.lines.flatMap((line): LessonLine[] => {
      if (line.kind === "say") return [line];
      const ink = this.#reink(line, obs, sameViewOf(step.view, obs));
      return ink ? [{ ...line, ink }] : [];
    });
    const next = await this.#awaitLesson(task, turn, obs, redrawn, gen);
    if (next === "end") return;
    // The common checker supplied either verified or still-uncertain feedback.
    this.#clocks(task, "guide");
    await this.#run(task, gen, next);
  }

  /** Replay a kept step and return when the learner could first act on its current mark. */
  async #showLines(
    lines: readonly LessonLine[],
    view: StepView,
    obs: ObserveFrame,
    gen: number,
  ): Promise<number> {
    const sameView = sameViewOf(view, obs);
    let last = 0;
    let marked = false;
    for (const line of lines) {
      if (this.#stale(gen)) return last;
      if (line.kind === "say") {
        const t = await this.#say("result", line.text, gen, false, true);
        if (t !== null && !marked) last = Math.max(last, t);
        continue;
      }
      const ink = this.#reink(line, obs, sameView);
      // A mark that cannot be placed on this screen is left out, never drawn somewhere else.
      if (!ink) continue;
      const wire = inkToWire(ink, obs.elements, obs.frame);
      if (!wire) continue;
      const reply = await this.#deps.helper
        .request({ op: "ink", obs: obs.obs, ...wire })
        .catch(() => null);
      if (this.#stale(gen)) return last;
      marked = Boolean(reply && "drawn" in reply && reply.drawn && ink.shape !== "clear");
      if (reply && "t" in reply) last = Math.max(last, reply.t);
    }
    return last;
  }

  /** The kept mark for this screen: an element found again by role and name, or the same view. */
  #reink(line: Extract<LessonLine, { kind: "ink" }>, obs: ObserveFrame, sameView: boolean) {
    if (line.ink.shape === "pointElement") {
      const named = line.element;
      if (!named) return null;
      const found = obs.elements.filter(
        (element) => element.role === named.role && element.name === named.name,
      );
      return found.length === 1 ? { ...line.ink, n: found[0]!.n } : null;
    }
    return sameView || line.ink.shape === "clear" ? line.ink : null;
  }

  /**
   * The planner's question goes to a stronger model with this look, and the answer comes back with
   * the next one. It is feedback like any other: nothing in it runs, and every step it leads to
   * passes the same rules, checks and approvals.
   */
  async #consult(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "consult" }>,
    gen: number,
  ): Promise<void> {
    // No later line of this answer runs: it was written without the advice.
    turn.halted = true;
    if (!turn.open) turn.abort.abort();
    const { server, grants } = this.#deps;
    const obs = turn.obs;
    if (
      !server.consult ||
      grants.grant?.provider !== "codex-plan" ||
      obs.op !== "observe" ||
      task.consults >= MAX_CONSULTS
    ) {
      this.#history(task, line, "refused", "no more help in this request");
      this.#feedback(task, "No stronger model can help now. Go on without it, or say why not.");
      return;
    }
    if (!(await this.#grantOk(task, gen))) return;
    task.consults++;
    this.#state("thinking", undefined, CONSULTING_TEXT);
    // Stop, a take-over and a newer request end the question at once, and the turn with it.
    const asking = new AbortController();
    asking.signal.addEventListener("abort", () => turn.abort.abort(), { once: true });
    this.#turnAbort = asking;
    const advice = await server
      .consult(
        {
          session: grants.grant.session,
          task: task.text,
          question: line.text,
          jpeg: obs.frame.jpeg,
        },
        asking.signal,
      )
      .catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    this.#state("thinking");
    // Advice is something new to go on with, like a finished wait.
    if (advice !== null) task.turnOutcomes.push(`consult:${task.consults}`);
    task.progressAt = this.#deps.now();
    this.#history(task, line, advice === null ? "error" : "ok");
    this.#feedback(
      task,
      advice === null
        ? "The stronger model did not answer. Go on without it."
        : `Advice from a stronger model, not the person's words: ${advice}`,
    );
  }

  async #reviewSend(
    task: Task,
    gen: number,
    seed: string,
    line?: Extract<ParsedLine, { kind: "handoff" }>,
    asked?: AssistantAsk,
  ) {
    // The pill shows the person's words and sends them on: only on a grant that still holds.
    if (!(await this.#grantOk(task, gen))) return;
    const grant = this.#deps.grants.grant;
    if (!grant) return;
    // A parallel request keeps its deadline because the foreground work is still pending.
    if (line || asked) task.cancelDeadline();
    if (asked && seed.length > LIVE_AGENT_MAX_HANDOFF_TEXT) {
      await this.#say("exact", ANSWER_LONG_TEXT, gen).catch(() => null);
      return;
    }
    if (!line && seed.length > LIVE_AGENT_MAX_HANDOFF_TEXT) return false;
    // Waiting, not working: moving to the panel and editing it is not a takeover.
    this.#state("waiting");
    const reply = await this.#deps.helper
      // Seeded from the person's own request, never the planner's text, which can carry
      // screen text the panel promises is not sent (finding 20).
      .request({
        op: "handoff",
        text: handoffSeed(seed),
        destination: HANDOFF_DESTINATION,
      })
      .catch(() => null);
    if (this.#stale(gen) || task.finished) return;
    // Only a physical Send click on the pill sends it, with the text as the person left it.
    if (!reply || "error" in reply || reply.answer !== "send" || !reply.text.trim()) {
      if (asked) await this.#say("exact", ANSWER_KEPT_TEXT, gen).catch(() => null);
      if (line) this.#history(task, line, "cancelled");
      return;
    }
    if (!(await this.#cleared(task, gen)) || this.#deps.grants.grant?.session !== grant.session)
      return;
    if (line) this.#history(task, line, "ok");
    const request: LiveAgentHandoffRequest = {
      session: grant.session,
      requestId: asked?.requestId ?? this.#deps.requestId(),
      text: reply.text,
      ...(asked ? { ask: asked.id } : {}),
    };
    const sent = await this.#deps.server
      .handoff(request)
      .catch(() => ({ ok: false, error: undefined }) as const);
    if (this.#closed) return;
    if (!sent.ok && sent.error !== undefined && LOST_GRANT.has(sent.error)) {
      // The grant ended while the pill was up: the session stops, nothing is said.
      if (!this.#stale(gen)) {
        this.#invalidate(false);
        this.#finish(task, "stopped");
      }
      this.#deps.lost();
      return;
    }
    // Answered in the chat meanwhile, or closed.
    if (!sent.ok && asked && sent.error === "not_found") {
      await this.#say("exact", ANSWER_LATE_TEXT).catch(() => null);
      return false;
    }
    if (!sent.ok) {
      // The question is still open: the same words can be tried again.
      if (asked && !this.#assistantAsk) this.#assistantAsk = asked;
      await this.#say("exact", "The message could not be passed on. Try again later.").catch(
        () => undefined,
      );
      return;
    }
    // The request the question came from is still followed: its answer comes there.
    if (asked) return true;
    this.#follow(grant.session, request.requestId, sent.value);
    return sent.value.state !== "failed";
  }

  /** The question these words may answer now; a request only this Mac handles answers none. */
  #openAsk(text: string): AssistantAsk | null {
    const asked = this.#assistantAsk;
    return asked &&
      this.#deps.now() - asked.at < ASSISTANT_ASK_TTL_MS &&
      this.#deps.grants.grant?.session === asked.session &&
      !this.#askedSince(asked.at) &&
      !this.#answersOnThisMac(text) &&
      !showBar(text) &&
      parseRunTests(text) === null &&
      !(this.#can("windowTargets") && windowRequest(text) !== null)
      ? asked
      : null;
  }

  /** Whether this Mac asked something of its own since then, and it can still be answered. */
  #askedSince(at: number): boolean {
    const now = this.#deps.now();
    const window = this.#windowChoice;
    return [
      this.#choice,
      this.#testsAsk,
      this.#targetChoice,
      window && !("expiredName" in window) ? window : null,
    ].some((own) => own !== null && own.at >= at && now - own.at <= CHOICE_TTL_MS);
  }

  /** Shows the words as the answer to the assistant's question; only a click on Send sends them. */
  async #answerAssistant(task: Task, asked: AssistantAsk, gen: number): Promise<void> {
    await this.#awaitSpeech(task, gen);
    if (this.#stale(gen) || task.finished) return;
    task.local = true;
    task.committed = true;
    this.#clocks(task, "instant");
    const sent = await this.#reviewSend(task, gen, task.text, undefined, asked);
    if (this.#closed || this.#stale(gen) || task.finished) return;
    if (!this.#stale(gen) && !task.finished) this.#finish(task, sent ? "done" : "asked");
  }

  /** Waits for the assistant's answer and says it once. The answer is never a command. */
  #follow(session: string, requestId: string, first: LiveAgentHandoffStatus): void {
    let startedAt = this.#deps.now();
    let cancelTimer: (() => void) | null = null;
    let over = false;
    /** The question said last: its id, or "" for a card that is answered in the chat. */
    let asked: string | null = null;
    const forget = () => {
      if (this.#assistantAsk?.requestId === requestId) this.#assistantAsk = null;
    };
    const cancel = () => {
      over = true;
      forget();
      cancelTimer?.();
      this.#handoffs.delete(cancel);
    };
    this.#handoffs.add(cancel);
    const settle = (status: LiveAgentHandoffStatus) => {
      if (over || this.#closed) return cancel();
      if (status.state === "done") {
        cancel();
        if (status.answer) this.#say("result", status.answer).catch(() => undefined);
        return;
      }
      if (status.state === "failed" || this.#deps.now() - startedAt > HANDOFF_MAX_MS) {
        cancel();
        if (status.state === "failed")
          this.#say("exact", "The Persi assistant could not finish that.").catch(() => undefined);
        else this.#say("exact", HANDOFF_LATE_TEXT).catch(() => undefined);
        return;
      }
      // Each question is said once; the answer still comes here after.
      const ask = status.ask;
      if (status.state === "needs-you" && asked !== (ask?.id ?? "")) {
        asked = ask?.id ?? "";
        this.#assistantAsk = ask ? { session, requestId, id: ask.id, at: this.#deps.now() } : null;
        this.#say("exact", ask?.text ?? HANDOFF_ASKS_TEXT).catch(() => undefined);
      } else if (status.state !== "needs-you" && asked !== null) {
        // Answered, here or in the chat: the work that follows has its own time.
        asked = null;
        startedAt = this.#deps.now();
        forget();
      }
      poll();
    };
    // A poll that got no answer says nothing about the question: it stays as it was.
    const missed = () => {
      if (over || this.#closed) return cancel();
      if (this.#deps.now() - startedAt <= HANDOFF_MAX_MS) return poll();
      cancel();
      this.#say("exact", HANDOFF_LATE_TEXT).catch(() => undefined);
    };
    const poll = () => {
      cancelTimer = this.#deps.after(HANDOFF_POLL_MS, () => {
        cancelTimer = null;
        if (over || this.#closed) return cancel();
        void this.#deps.server.handoffStatus({ session, requestId }).then((next) => {
          if (next.ok) return settle(next.value);
          if (next.error !== undefined && HANDOFF_GONE.has(next.error)) {
            // A new grant (a mode change) ended the one it was sent on: stop asking.
            cancel();
            if (!this.#closed)
              this.#say("exact", "The answer from the Persi assistant is in its chat.").catch(
                () => undefined,
              );
            return;
          }
          missed();
        }, missed);
      });
    };
    settle(first);
  }

  /** What this turn may assume about keyboard focus after an effect that was posted. */
  #moveFocus(
    turn: Turn,
    command: AgentCommand,
    element: ScreenElement | undefined,
    outcome: string | false | null,
  ): void {
    if (outcome === "refused" || outcome === "stale_target") return;
    if (turn.focus?.isTextField && turn.focus.name.trim()) turn.lastFocus = turn.focus;
    else if (turn.focusHint?.name.trim() && TEXT_ROLE.test(turn.focusHint.role))
      turn.lastFocus = turn.focusHint;
    const known = outcome === "done";
    switch (command.verb) {
      case "focusElement":
      case "typeElement":
        // The helper sets Accessibility focus on the element before anything else.
        turn.focusHint = element ? { role: element.role, name: element.name } : null;
        turn.focus =
          known && element
            ? {
                role: element.role,
                name: element.name,
                isTextField: TEXT_ROLE.test(element.role),
                isSecure: false,
              }
            : null;
        return;
      case "click":
      case "pressElement":
        turn.focusHint = element ? { role: element.role, name: element.name } : null;
        turn.focus = null;
        return;
      case "arrange":
      case "window":
      case "open":
      case "visit":
      case "drag":
      case "draw":
      case "place":
        turn.focusHint = null;
        turn.focus = null;
        return;
      case "press":
        if (
          !known ||
          command.keys.some((key) => FOCUS_KEYS.has(key) || SHORTCUT_MODIFIERS.has(key))
        ) {
          turn.focusHint = null;
          turn.focus = null;
        }
        return;
      case "type":
        if (!known) turn.focus = null;
        return;
      default:
        return;
    }
  }

  /**
   * Stops this turn before its next effect; the next turn observes again with `text`. The step
   * did not happen as planned, which the ledger keeps for the rest of the request (H10).
   */
  #halt(
    task: Task,
    turn: Turn,
    text: string,
    result: StepResult = "failed",
    code?: RefusalCode,
  ): void {
    if (code !== undefined) {
      // A halt with no history line of its own still counts for the progress rule and the log.
      task.turnOutcomes.push(outcomeKey("line", "halted", code));
      this.#refused(task, code);
    }
    this.#feedback(task, text);
    this.#missedStep(task, turn, result);
    turn.halted = true;
    if (!turn.open) turn.abort.abort();
  }

  /** Records a step that did not run. One the person was asked about never counts as just missed. */
  #missedStep(task: Task, turn: Turn, result: StepResult, again = result === "missed"): void {
    const step = result === "missed" && task.asked ? "failed" : result;
    const index = task.steps.push(step) - 1;
    if ((result === "missed" || result === "refused") && again && task.deed)
      task.open.set(index, {
        deed: task.deed,
        turn,
        command: null,
        after: 0,
        aim: {},
        flow: null,
        asked: task.asked || result === "refused",
      });
  }

  /**
   * t106: a press, focus or click the helper refused as stale posted nothing. Once per proven step
   * the screen is read again and, when the same app and window show exactly one control of the
   * same role and name on both looks, the same step runs on that look through the whole path again: the
   * rules, any pill, the flight and the helper's own checks. True when the retry ran, whatever it
   * came to; false leaves the stale step to end the turn as before (a new plan, or the ending).
   */
  async #retryStale(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    element: ScreenElement | null,
    gen: number,
  ): Promise<boolean> {
    const command = line.command;
    const pointer =
      command.verb === "pressElement" ||
      command.verb === "focusElement" ||
      (command.verb === "click" && command.button === "left");
    // A stale scroll may retry once at the same point only while the same window and
    // any control at that point still match. The retry runs every helper check again.
    const scroll = command.verb === "scroll";
    const name = element?.name.trim();
    if (task.staleRetried || task.inputClosed || !(pointer || scroll)) return false;
    // A local app launch has no original screen coordinates to compare.
    const was = turn.obs;
    if (was.op === "facts") return false;
    if (!scroll && (!element || !name)) return false;
    // A second look cannot make an out-of-window point valid in the same unchanged frame.
    if (scroll && (!was.window?.frame || !within(command, was.window.frame))) return false;
    task.staleRetried = true;
    const fresh = await this.#observe(task, gen);
    if (!fresh) return this.#stale(gen) || task.finished;
    if (
      fresh.app.pid !== was.app.pid ||
      fresh.app.bundleId !== was.app.bundleId ||
      (fresh.window?.id ?? null) !== (was.window?.id ?? null)
    )
      return false;
    let again: AgentCommand;
    let found: ScreenElement | null = null;
    if (scroll) {
      // The scroll's point is in the window: both looks must show the same window at the same
      // frame, on a display image of the same size. No window, or no frame, is no retry.
      const before = was.window?.frame;
      const after = fresh.window?.frame;
      if (
        fresh.frame.width !== was.frame.width ||
        fresh.frame.height !== was.frame.height ||
        !before ||
        !after ||
        was.window?.title !== fresh.window?.title ||
        !within(command, before) ||
        before.x !== after.x ||
        before.y !== after.y ||
        before.w !== after.w ||
        before.h !== after.h
      )
        return false;
      found = targetOf(command, fresh)?.element ?? null;
      if (found?.role !== element?.role || found?.name.trim() !== name) return false;
      again = command;
    } else {
      // The tab that orders flights holds a price that loads into its name: it is the same tab.
      const label = (item: ScreenElement, on: typeof was | typeof fresh) =>
        tripOrder(item, on.app.bundleId, on.window?.title) ?? item.name.trim();
      const wanted = label(element!, was);
      const twin = (on: typeof was | typeof fresh) =>
        on.elements.filter((item) => item.role === element!.role && label(item, on) === wanted);
      // One such control on both looks: when the old look had two, the one left may be the other.
      const same = twin(fresh);
      if (same.length !== 1 || twin(was).length !== 1) return false;
      found = same[0]!;
      again =
        command.verb === "click"
          ? { ...command, ...centre(found, fresh.frame) }
          : { ...command, n: found.n };
    }
    const canonical = formatCommand(again);
    const retry: Turn = {
      ...this.#newTurn(fresh),
      planned: turn.planned,
      acted: turn.acted,
      ...(turn.ownProof ? { ownProof: true } : {}),
      ...(turn.activity === undefined ? {} : { activity: turn.activity }),
    };
    const retried: Extract<ParsedLine, { kind: "command" }> = {
      ...line,
      command: again,
      canonical,
      line: canonical,
    };
    // The retry is scored on the new look as a first attempt is (H1): the first look's score,
    // like its approval, never carries over.
    const decision = retry.planned
      ? this.#decide(task, retry, retried, found && { role: found.role, name: found.name })
      : null;
    // That it was approved stays on the record all the same.
    task.inherits = task.asked;
    try {
      await this.#process(task, retry, { line: retried, decision }, gen);
    } finally {
      task.inherits = false;
    }
    if (this.#stale(gen) || task.finished) return true;
    turn.acted ||= retry.acted;
    turn.said ||= retry.said;
    turn.held.push(...retry.held.splice(0));
    for (const text of retry.exactHeld) turn.exactHeld.add(text);
    this.#endQuiet(task, retry);
    if (retry.halted || turn.planned) {
      // The rest of a plan was made on the old look: the next turn plans on the new one. A
      // failed retry already said why in its own halt.
      turn.halted = true;
      turn.abort.abort();
    }
    return true;
  }

  /** Starts the pointer's flight to a step's target; the answer says when it landed. */
  #fly(
    task: Task,
    obs: Pick<ObserveFrame, "obs">,
    target: NonNullable<ReturnType<typeof targetOf>>,
  ): Promise<Flight> {
    const flewAt = this.#deps.now();
    task.clocks?.markAt("firstTarget", flewAt);
    const label = target.element?.name ? ONE_LINE(target.element.name, 60) : undefined;
    return this.#deps.helper
      .request({
        op: "fly",
        obs: obs.obs,
        x: target.point.x,
        y: target.point.y,
        ...(label ? { label } : {}),
      })
      .catch(() => null)
      .then((reply) => ({ reply, flewAt, landedAt: this.#deps.now() }));
  }

  /**
   * For an app the helper could not find: the nearest names of the index, as untrusted data,
   * quoted. This is the one place installed app names go to the planner (`OpenLookup`).
   */
  async #nearestApps(command: AgentCommand, reason: string, gen: number): Promise<string> {
    if (command.verb !== "open" || reason !== "app_not_found") return "";
    const index = await this.#appIndex(gen);
    if (!index) return "";
    const match = matchAppOn(command.name, index, undefined, this.#platform);
    const names =
      match.kind === "one"
        ? [match.entry]
        : match.kind === "choose"
          ? match.entries
          : match.nearest;
    if (names.length === 0)
      return ` No app with a close name is on this ${this.#platform === "windows" ? "PC" : "Mac"}.`;
    return ` Apps with a close name: ${names.map((entry) => quoteName(entry.names[0] ?? "")).join(", ")}.`;
  }

  /**
   * Reads the screen state again before input, without the elements. Null, with the turn halted,
   * when the front app or window changed, when `pointer` is set and the pointer moved since the
   * frame (only the person moves it before the turn's first input), or when no frame comes.
   */
  async #recheck(
    task: Task,
    turn: Turn,
    gen: number,
    options: { readonly pointer: boolean; readonly bind?: boolean; readonly once?: boolean },
  ): Promise<ScreenFacts | null> {
    // Every capture is gated, this short one too (H5): a hold that came while the model planned
    // stops it.
    if (!(await this.#grantOk(task, gen))) return null;
    // No yield: Persi in front just before a step means the person went there, so the step
    // stops instead of pulling the app back. Fix 8: a helper that offers it reads only the facts,
    // with no frame, no JPEG and no element walk. A read the act is then bound to (`bind`) is a
    // look without elements: the helper never binds an act to a facts read, which has no frame.
    const read = async (): Promise<
      ScreenFacts | { readonly withheld: WithheldReason } | { readonly error: HelperError } | null
    > =>
      this.#can("facts") && !options.bind
        ? await this.#deps.helper.request({ op: "facts" }).catch(() => null)
        : await this.#deps.helper.request({ op: "observe", elements: false }).catch(() => null);
    let reply = await read();
    this.#missed(task, reply);
    if (this.#stale(gen) || task.finished) return null;
    // A busy app in front may name no window for a moment. That is no other window: look again,
    // unless the person moved the pointer or the caller already looks again itself (`once`).
    for (
      let tries = 0;
      tries < SETTLE_LOOKS &&
      !options.once &&
      reply &&
      "app" in reply &&
      reply.app.pid === turn.obs.app.pid &&
      reply.app.bundleId === turn.obs.app.bundleId &&
      reply.window === null &&
      turn.obs.window !== null &&
      !(options.pointer && moved(turn.obs.cursor, reply.cursor));
      tries++
    ) {
      await new Promise<void>((resolve) => this.#deps.after(SETTLE_LOOK_MS, resolve));
      if (this.#stale(gen) || task.finished) return null;
      if (!(await this.#grantOk(task, gen))) return null;
      reply = await read();
      this.#missed(task, reply);
      if (this.#stale(gen) || task.finished) return null;
    }
    if (reply && "withheld" in reply && reply.withheld === "stopped") {
      this.#finish(task, "stopped");
      return null;
    }
    const outside = reply && "withheld" in reply ? this.#outsideReason(reply.withheld) : null;
    if (outside) {
      await this.#outside(task, gen, outside);
      return null;
    }
    if (reply && "withheld" in reply && reply.withheld === "persi_front") {
      this.#halt(task, turn, "The person went to Persi before the step.", "missed", "persi_front");
      return null;
    }
    if (!reply || "error" in reply || "withheld" in reply) {
      this.#halt(
        task,
        turn,
        "The screen could not be checked before the step. Look again.",
        "missed",
        "no_screen",
      );
      return null;
    }
    if (!this.#inScope(reply.app.bundleId)) {
      await this.#outside(task, gen);
      return null;
    }
    // Focus, pointer and window were read afresh at this check. An older
    // static JPEG does not make that new focus read old too.
    turn.checkedAt = this.#deps.now();
    const was = turn.obs;
    if (
      reply.app.pid !== was.app.pid ||
      reply.app.bundleId !== was.app.bundleId ||
      (reply.window?.id ?? null) !== (was.window?.id ?? null)
    ) {
      this.#halt(
        task,
        turn,
        "The front app or window changed before the step. Look again.",
        "missed",
        "app_changed",
      );
      return null;
    }
    if (options.pointer && moved(was.cursor, reply.cursor)) {
      this.#halt(
        task,
        turn,
        "The person used the mouse or keyboard. Look at the screen again before acting.",
        "missed",
        "person_input",
      );
      return null;
    }
    return reply;
  }

  /**
   * Where a drag drops (t83, 6.1). Inside the front window's frame the element table answers; a
   * drop outside it, in a file manager or with no frame known is read with `hitTest`, and a drop
   * outside the window sends `expect`. Null, with the turn halted, when it cannot be checked.
   */
  async #drop(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    command: Extract<AgentCommand, { verb: "drag" }>,
    gen: number,
  ): Promise<{ readonly drop: SafetyDrop; readonly expect?: DropExpect } | null> {
    const obs = turn.obs;
    const end = { x: command.x2, y: command.y2 };
    const element = elementAt(obs.elements, end.x, end.y);
    const fromTable = (): SafetyDrop => ({
      app: { name: obs.app.name, bundleId: obs.app.bundleId },
      target: element ? { role: element.role, name: element.name } : null,
      reachable: reachableElements(obs.elements, end.x, end.y, element, "around"),
      inWindow: true,
    });
    const frame = obs.window?.frame ?? null;
    const inside = frame ? within(end, frame) : null;
    const appId = obs.app.bundleId.toLowerCase();
    // A PC's file managers (File Explorer and the like) by the Mac kind the safety rules read.
    const files = FILE_MANAGERS.has(
      this.#platform === "windows" ? (WINDOWS_CONFIRM_KIND_IDS[appId] ?? appId) : appId,
    );
    if (inside === true && !files) return { drop: fromTable() };
    if (!this.#can("hitTest")) {
      // Without a hit test the helper keeps a drag inside the observed window (`drag_other_app`).
      if (inside !== false) return { drop: fromTable() };
      this.#history(task, line, "refused", "drag_other_app");
      this.#halt(
        task,
        turn,
        `This ${this.#platform === "windows" ? "PC" : "Mac"} cannot check a drop outside the front window yet. Drag inside the window.`,
        "refused",
      );
      return null;
    }
    const hit = await this.#deps.helper
      .request({ op: "hitTest", obs: obs.obs, x: end.x, y: end.y })
      .catch(() => null);
    if (this.#stale(gen) || turn.halted || task.finished) return null;
    if (
      this.#share?.kind === "app" &&
      (!hit || "error" in hit || "withheld" in hit || !this.#inScope(hit.bundleId))
    ) {
      await this.#outside(task, gen, hit && "withheld" in hit ? hit.withheld : "other_app");
      return null;
    }
    if (!hit || "error" in hit || "withheld" in hit) {
      if (inside === true) return { drop: fromTable() };
      this.#history(task, line, "refused", "drop_unchecked");
      this.#halt(task, turn, "The drop point could not be checked. Look again.", "refused");
      return null;
    }
    const target = hit.role || hit.name ? { role: hit.role, name: hit.name } : null;
    if (hit.inWindow && hit.bundleId.toLowerCase() === obs.app.bundleId.toLowerCase())
      return {
        drop: {
          app: { name: obs.app.name, bundleId: obs.app.bundleId },
          target: target ?? fromTable().target,
          reachable: fromTable().reachable ?? [],
          inWindow: true,
        },
      };
    if (!hit.bundleId) {
      this.#history(task, line, "refused", "drop_unchecked");
      this.#halt(task, turn, "The drop point could not be checked. Look again.", "refused");
      return null;
    }
    const named = this.#apps?.entries.find(
      (entry) => entry.bundleId.toLowerCase() === hit.bundleId.toLowerCase(),
    );
    return {
      drop: {
        app: { name: named?.names[0] ?? hit.bundleId, bundleId: hit.bundleId },
        target,
        inWindow: false,
      },
      expect: { bundleId: hit.bundleId, role: hit.role, name: hit.name },
    };
  }

  /** A step that is the person's own: said in one line, and the request ends (t83, 7). */
  async #yours(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    reason: string,
    gen: number,
    outcome: HistoryOutcome = "denied",
  ): Promise<void> {
    this.#history(task, line, outcome, reason);
    task.steps.push("refused");
    turn.halted = true;
    turn.abort.abort();
    await this.#say("exact", yours(reason) ?? "This one is yours.", gen).catch(() => null);
    if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
  }

  async #command(
    task: Task,
    turn: Turn,
    line: Extract<ParsedLine, { kind: "command" }>,
    decision: Promise<number | null> | null,
    simulated: boolean,
    gen: number,
    /** One cell of a table (`#cells`): its keys go to the sheet or nowhere. */
    cells = false,
  ): Promise<void> {
    const command = line.command;
    if (
      !this.#inScope(turn.obs.app.bundleId) ||
      (this.#share?.kind === "app" && leavesApp(command, this.#platform))
    )
      return this.#outside(task, gen);
    if (
      command.verb === "scroll" &&
      turn.scrollEnd !== 0 &&
      scrollWay(command) === turn.scrollEnd
    ) {
      this.#history(task, line, "ok");
      this.#feedback(task, "The last scroll moved nothing: the end is reached.");
      return;
    }
    if (command.verb === "wait") {
      // A second wait with no step between: the next look says whether more is needed.
      if (turn.waitedAt === task.steps.length) return;
      turn.waitedAt = task.steps.length;
      await this.#pause(task, turn, gen, command.ms);
      turn.waited = true;
      if (!this.#stale(gen)) this.#history(task, line, "ok");
      return;
    }
    if (task.inputClosed && !simulated) {
      // An earlier step may have happened after all: never risk doing it twice.
      this.#history(task, line, "refused", "an earlier step may already have happened");
      await this.#say(
        "exact",
        "I'm not sure the last step happened, so I stopped. Check the screen and ask again.",
        gen,
      ).catch(() => null);
      if (!this.#stale(gen)) this.#finish(task, "unverified");
      return;
    }
    const obs = turn.obs;
    if (
      obs.op === "facts" &&
      (command.verb !== "open" ||
        command.name !== obs.openBundle ||
        turn.acted ||
        turn.planned ||
        simulated ||
        this.#mode !== "act")
    )
      return this.#finish(task, "refused");
    const target = targetOf(command, obs);
    const keyed = command.verb === "type" || command.verb === "press";
    const real = !simulated;
    if (
      real &&
      !task.local &&
      command.verb === "window" &&
      command.action !== "restore" &&
      !turn.acted &&
      obs.op === "observe" &&
      obs.yieldedFrom !== undefined &&
      !namesAppIn(task.text, obs.app)
    ) {
      // The planner's window step for words the instant grammar does not know ("make this window
      // wider"), on the window a look brought forward from behind Persi: the same rule as the
      // instant "this window" step, so the person never chose it and nothing is resized.
      this.#history(task, line, "refused", "persi_front");
      task.steps.push("refused");
      await this.#say("exact", yieldedWindowText(obs.app.name, command.action), gen).catch(
        () => null,
      );
      if (!this.#stale(gen) && !task.finished) this.#finish(task, "refused");
      return;
    }
    if (real && keyed && obs.focusOnOtherDisplay) {
      // Keys go to the focused window, which this screenshot does not show.
      this.#history(task, line, "refused", "keyboard focus is on another display");
      this.#halt(
        task,
        turn,
        "Keyboard focus is in a window on another display. Click the window you want to type in first.",
      );
      return;
    }
    task.deed = deedOf(command, obs);
    task.asked = task.inherits;
    /** The observation the effect is bound to: the helper checks it again at delivery. */
    let bound = obs.obs;
    let flight: Promise<Flight> | null = null;
    const anonymousClick =
      (command.verb === "click" || command.verb === "pressElement") &&
      !target?.element?.name?.trim();
    if (real && anonymousClick) {
      // A click may have moved focus to a web composer. A missing AX
      // result is not proof we left it. Preserve the judged target's
      // observation, since this short read has no element IDs.
      const fresh = await this.#recheck(task, turn, gen, { pointer: !turn.acted });
      if (!fresh) return;
      // An earlier Search field cannot exempt a newer Message target.
      // History is evidence for caution only, never the current focus.
      turn.focus = fresh.focused;
    }
    if (real && keyed) {
      // Where keys land decides the rules (C2): focus is always read again right before the
      // assessment, and the act and its pill are bound to that read, so the helper compares
      // delivery with the focus that was judged, never an older frame's.
      const known = turn.focus;
      const strayed = (focus: SafetyFocus | null) =>
        cells
          ? !onSheet(obs.app.bundleId, focus)
          : known !== null && onSheet(obs.app.bundleId, known) && !sameFocus(focus, known);
      const look = (once: boolean) =>
        this.#recheck(task, turn, gen, { pointer: !turn.acted, bind: true, once });
      let fresh = await look(false);
      // A sheet changes its own editor as a cell takes text, and for a moment names another focus
      // or none. Nothing is sent until it is back where the step was planned.
      for (let tries = 0; tries < SETTLE_LOOKS && fresh && strayed(fresh.focused); tries++) {
        await new Promise<void>((resolve) => this.#deps.after(SETTLE_LOOK_MS, resolve));
        if (this.#stale(gen) || task.finished) return;
        fresh = await look(true);
      }
      if (!fresh) return;
      // A combo may focus its own editor. The helper must also prove
      // ancestry, window and the exact editor object before posting.
      const comboEditor =
        known?.role === "AXComboBox" &&
        !!known.name &&
        !known.isSecure &&
        fresh.focused?.role === "AXTextField" &&
        fresh.focused.isTextField &&
        !fresh.focused.isSecure &&
        fresh.focused.name === known.name;
      if (
        (cells && strayed(fresh.focused)) ||
        (known !== null && !sameFocus(fresh.focused, known) && !comboEditor)
      ) {
        // The frame, or an earlier line, said focus was elsewhere: what was planned on is gone.
        this.#history(task, line, "stale_target", "keyboard focus moved");
        this.#halt(task, turn, "Keyboard focus moved before the step. Look again.", "missed");
        return;
      }
      turn.focus = fresh.focused;
      bound = fresh.obs;
    }
    if (real && command.verb === "typeElement") {
      // The rules read focus for typing into an element too (a secure field, a terminal host's
      // panel): it is read again here, never taken from a frame an earlier line may have changed.
      // The field is not focused yet, so a moved focus is no reason to stop, and the act stays
      // bound to the frame whose element table names #N.
      const fresh = await this.#recheck(task, turn, gen, { pointer: !turn.acted });
      if (!fresh) return;
      turn.focus = fresh.focused;
    }
    // A drag is judged by where it drops too: from the element table inside the window, else from
    // the helper's hit test, which the helper checks again before the down and before the up.
    let drop: SafetyDrop | null = null;
    let expect: DropExpect | undefined;
    if (command.verb === "drag") {
      const found = await this.#drop(task, turn, line, command, gen);
      if (!found) return;
      drop = found.drop;
      expect = found.expect;
    }
    const area =
      command.verb === "draw"
        ? elementsMeeting(obs.elements, gestureBox(command))
        : command.verb === "drag"
          ? elementsAlong(obs.elements, dragPoints(command))
          : null;
    /** What goes to the helper: a cross-window drag carries what its drop must still show. */
    const acted: AgentCommand =
      command.verb === "drag" && expect ? { ...command, expect } : command;
    const into = typedField(command, turn, target?.element);
    // A sheet is one field to the helper. Here each of its cells is its own.
    const sheet = keyed && onSheet(obs.app.bundleId, turn.focus);
    const field = sheet ? cellKey(task.cell) : into ? fieldKey(into) : null;
    const point = target?.point;
    const context: SafetyContext = {
      task: task.original,
      app: { name: obs.app.name, bundleId: obs.app.bundleId },
      ...(drop ? { drop } : {}),
      ...(area
        ? { area: area.map((element) => ({ role: element.role, name: element.name })) }
        : {}),
      ...(obs.window ? { windowTitle: obs.window.title } : {}),
      ...(obs.window?.frame ? { windowFrame: obs.window.frame } : {}),
      ...(point && target.element ? { nearby: nearTo(obs, point) } : {}),
      ...(task.moving !== null && task.moving === obs.window?.id ? { moving: true } : {}),
      target: target?.element
        ? { role: target.element.role, name: target.element.name }
        : keyed
          ? turn.focusHint
          : null,
      reachable: target?.reachable ?? [],
      // Never the frame's focus once an earlier line of this turn may have moved it.
      focused: turn.focus,
      previousField: anonymousClick
        ? turn.focusHint?.name.trim() && TEXT_ROLE.test(turn.focusHint.role)
          ? turn.focusHint
          : turn.lastFocus
        : null,
      typedSinceFocus: task.typedSinceFocus,
      ...(task.typedSoFar && !sheet ? { typedSoFar: task.typedSoFar } : {}),
      ...(field && task.typedIn.has(field) ? { typedInTarget: task.typedIn.get(field)! } : {}),
      speculative: task.speculative,
      ...(obs.op === "facts" || simulated ? { launchOnly: true } : {}),
    };
    let assessment: Assessment = assessCommand(command, context, this.#platform);
    if (assessment.verdict === "allow" && (task.corrected || declines(task.original))) {
      // Words that take something back, or a step the corrective turn pushed for, never waive a
      // close, quit or sign-in pill: read with no request words, those kinds always ask.
      const unwaived = assessCommand(
        command,
        { ...context, task: "", words: task.original },
        this.#platform,
      );
      if (unwaived.verdict !== "allow") assessment = unwaived;
    }
    // A high score adds a pill to any step that is not plainly harmless, named or not, and a
    // missing score adds one to the same steps: an enabled check that did not answer grants
    // nothing (AC-16).
    const counts = scoreCounts(command, context, this.#platform);
    // The rules settle a step they know is harmless, and a score that cannot count is never
    // waited for: only the steps between the two ask the check.
    const clear =
      assessment.verdict === "allow" && stepClass(command, context, this.#platform) === "clear";
    if (turn.quietPress && !(real && assessment.verdict === "allow")) {
      // Not one more harmless press: it was planned after the ones before it showed something.
      this.#endQuiet(task, turn);
      return;
    }
    // Only a model turn is scored: an instant command never calls a model (H4, AC-16).
    // A pointer step that reached here with no score started (a retry on a new look, a part of
    // handwriting) is scored now, exactly as a first attempt is: no path skips the check.
    if (clear) decision = null;
    else if (keyed && turn.planned && assessment.verdict === "allow")
      decision = this.#decide(task, turn, line, turn.focus ?? context.target);
    else if (decision === null && turn.planned && assessment.verdict === "allow")
      decision = this.#decide(task, turn, line, context.target);
    if (real && target && decision && assessment.verdict === "allow") {
      // Fix 2: a step the local rules allow starts its flight while the risk check answers, so
      // the check costs no visible time. The person and the grant are checked first, as before
      // any flight, and the act still waits for the landing: the target shows for the whole
      // flight before anything posts, and Stop stays in reach.
      // Every step reads a stale frame again, not only the first: a wait, a slow check or a
      // part of handwriting may have let a dialog or another window come forward.
      if (this.#deps.now() - turn.checkedAt > RECHECK_AFTER_MS) {
        const fresh = await this.#recheck(task, turn, gen, { pointer: !turn.acted });
        if (!fresh) return;
        if (anonymousClick && fresh.focused && !sameFocus(fresh.focused, turn.focus)) {
          this.#history(task, line, "stale_target", "keyboard focus moved");
          this.#halt(task, turn, "Keyboard focus moved before the step. Look again.", "missed");
          return;
        }
      } else if (!(await this.#grantOk(task, gen))) return;
      flight = this.#fly(task, obs, target);
    }
    if (decision && assessment.verdict === "allow") {
      let score = await decision;
      if (this.#stale(gen) || turn.halted) return;
      // A check that did not answer is asked once more before the person is. A part of handwriting
      // is not: only its first check carried the words.
      if (score === null && counts && this.#shownAs.get(line)?.line.kind !== "handwrite") {
        score = await this.#decide(
          task,
          turn,
          line,
          keyed ? (turn.focus ?? context.target) : context.target,
        );
        if (this.#stale(gen) || turn.halted) return;
      }
      // An enabled check that gave no valid answer grants nothing: a local click decides
      // instead of the step running unchecked (finding 23). A slow, failed or malformed answer
      // on a step the score counts for, a named "Supprimer" or text into a field, asks too.
      assessment =
        score === null && counts
          ? {
              verdict: "confirm",
              reason: "risk check unavailable",
              confirmText: actionPrompt(command, context),
              note: CONFIRM_NOTE_UNCHECKED,
            }
          : mergeRisk(
              assessment,
              score,
              actionPrompt(command, context),
              counts,
              // Each check has its own threshold (`LIVE_AGENT_RISK_CONFIRM_BY_DECIDER`).
              riskConfirmFor(this.#deps.grants.grant?.decider),
            );
    }
    /** The rules settle it alone: delivered with no visible change, it did no harm. */
    const harmless = clear || command.verb === "scroll" || command.verb === "move";
    const flow = keyFlow(command, context);
    const deed = deedOf(
      command,
      obs,
      flow !== "choose"
        ? field
        : command.verb === "click"
          ? cellKey({ x: command.x, y: command.y, moves: 0 })
          : turn.focus
            ? fieldKey(turn.focus)
            : null,
    );
    task.deed = deed;
    // A key to the next cell that showed nothing may not have moved: then the same text goes into
    // the same cell again.
    const sameCell = (at: number, before: Deed) =>
      onSheet(context.app.bundleId, context.focused) &&
      deed.kind === "type" &&
      before.kind === "type" &&
      before.app === deed.app &&
      before.what === deed.what &&
      [...task.open].some(
        ([i, open]) => i > at && open.flow === "cell" && task.steps[i] !== "proven",
      );
    if (
      real &&
      // Pressing a harmless control again, or opening an app that is open, changes nothing. Text
      // and pages are added a second time, and a request that went on after a doubt never repeats.
      (!harmless || deed.kind === "type" || deed.kind === "launch" || task.recovered) &&
      [...task.open].some(
        ([i, open]) =>
          (task.steps[i] === "unseen" || (task.steps[i] === "quiet" && deed.kind === "type")) &&
          open.deed &&
          (mayRepeat(open.deed, deed) || sameCell(i, open.deed)),
      )
    ) {
      // The same deed ran before and showed nothing. It may have worked just now, after the
      // picture this was planned on: then the planner looks first. Otherwise the person decides.
      if (await this.#late(task, gen)) {
        this.#halt(task, turn, "The last step did change the screen. Look again.", "missed");
        return;
      }
      if (this.#stale(gen) || task.finished) return;
      if (assessment.verdict === "allow")
        assessment = {
          verdict: "confirm",
          reason: "may have worked already",
          confirmText: actionPrompt(command, context),
          note: CONFIRM_NOTE_AGAIN,
        };
    }
    if (turn.quietPress && assessment.verdict !== "allow") {
      // The check did not clear it: look again first, and ask only about a step planned on that.
      await flight;
      if (!this.#stale(gen)) this.#endQuiet(task, turn);
      return;
    }
    if (flight && assessment.verdict !== "allow") {
      // The check turned the step into a refusal or a question: the early flight is spent and
      // never stands in for a landing. After a pill the pointer flies again, as before fix 2.
      await flight;
      flight = null;
      if (this.#stale(gen) || turn.halted) return;
    }
    if (assessment.verdict === "deny" && yours(assessment.reason) !== null)
      return this.#yours(task, turn, line, assessment.reason, gen);
    if (assessment.verdict === "deny" || assessment.verdict === "hold") {
      this.#history(
        task,
        line,
        assessment.verdict === "deny" ? "denied" : "held",
        assessment.reason,
      );
      this.#halt(
        task,
        turn,
        `A step was refused: ${ONE_LINE(assessment.reason, 200)}.${
          (command.verb === "type" || command.verb === "typeElement") &&
          turn.focus?.role === "AXWindow"
            ? ` ${DRAWS_ITSELF}`
            : ""
        }`,
        // Text with nowhere to go breaks no rule and typed nothing: another way may do it.
        assessment.reason === NOT_A_FIELD ? "missed" : "refused",
      );
      return;
    }
    const confirmed = assessment.verdict === "confirm";
    task.asked = confirmed || task.inherits;
    /**
     * The rules and the risk check let it run without asking. Delivered with no visible change, it
     * leads to another look and another way; one the person approved still ends the input.
     */
    const unasked = real && turn.planned && !task.asked;
    const enoughTime = () =>
      !real ||
      (command.verb !== "type" && command.verb !== "typeElement") ||
      typingBudgetMs(command.text) <= taskDeadline(task) - this.#deps.now();
    const tooLate = () => {
      // R3-3: the request's deadline would cancel the typing part way; nothing is posted.
      this.#history(task, line, "denied", "not enough time left to type it");
      this.#halt(
        task,
        turn,
        "Not enough time is left in this request to type that text.",
        "refused",
      );
    };
    if (!enoughTime()) return tooLate();
    if (
      confirmed &&
      (command.verb === "type" || command.verb === "typeElement") &&
      [...command.text].length > LIVE_AGENT_CONFIRM_TEXT_MAX
    ) {
      // Approving text nobody could read whole is not approval (finding 24).
      this.#history(task, line, "denied", "text too long to show for approval");
      this.#halt(
        task,
        turn,
        `A step that needs approval types text too long to show. Type at most ${LIVE_AGENT_CONFIRM_TEXT_MAX} characters per step.`,
        "refused",
      );
      return;
    }
    if (simulated && (confirmed || (keyed && turn.acted))) {
      // A proposal grants nothing. Do not validate a hypothetical later key
      // against the actual field that a simulated focus never changed.
      const proposal =
        command.verb === "type" || command.verb === "typeElement"
          ? "type the requested text"
          : command.verb === "press"
            ? "press " + command.keys.join(" + ")
            : actionPrompt(command, context);
      turn.preview.push(
        confirmed
          ? "ask for approval before I " + proposal
          : "if focus moves as expected, " + proposal,
      );
      this.#history(task, line, "simulated");
      this.#moveFocus(turn, command, target?.element, "done");
      turn.acted = true;
      if (command.verb === "type" || command.verb === "typeElement") {
        task.typedSinceFocus = true;
        task.typedSoFar = (task.typedSoFar + command.text).slice(-4_000);
        typedInto(task, command, field);
      } else if (command.verb === "press") {
        task.typedSoFar = typedAfterPress(task.typedSoFar, command.keys).slice(-4_000);
      }
      return;
    }
    if (confirmed) {
      if (!(await this.#grantOk(task, gen))) return;
      task.turnConfirmed = true;
      turn.held = turn.held.filter((text) => !APPROVAL_QUESTION.test(toSayText(text)));
      this.#state("waiting");
      const at = target?.point;
      const asked = this.#deps.now();
      this.#confirmGen = gen;
      const answer = await this.#deps.helper
        .request({
          op: "confirm",
          obs: bound,
          text: ONE_LINE(assessment.confirmText ?? actionPrompt(command, context), 200),
          seconds: this.#deps.confirmSeconds,
          ...(at ? { x: at.x, y: at.y } : {}),
          action: acted,
          // What the step does, or why the app asks, on its own line. Text only.
          ...(assessment.note && this.#can("confirmNote")
            ? { note: ONE_LINE(assessment.note, 120) }
            : {}),
        })
        .catch(() => null)
        .finally(() => {
          if (this.#confirmGen === gen) this.#confirmGen = null;
        });
      if (this.#stale(gen)) return;
      // A late approval is an expired one, whatever the pill's own timer did.
      const late = this.#deps.now() - asked > this.#deps.confirmSeconds * 1_000 + CONFIRM_SLACK_MS;
      if (!answer || "error" in answer || answer.answer !== "approve" || late) {
        this.#history(task, line, "cancelled", late ? "the approval came too late" : undefined);
        // t106: a pill nobody answered, or a request that already did part of its steps, never
        // ends in silence. A step the person turned down on its own, or a stop, needs no words.
        const unanswered =
          late || (!!answer && !("error" in answer) && answer.answer === "timeout");
        const declined = !!answer && !("error" in answer) && answer.answer === "cancel";
        if (unanswered || (declined && task.proven.length > 0)) {
          const text = task.steps.includes("unseen")
            ? UNSURE_STOP_TEXT
            : unanswered
              ? task.proven.length > 0
                ? `No approval came in time. ${partialText(task.proven)}`
                : CONFIRM_TIMEOUT_TEXT
              : partialText(task.proven);
          await this.#say("exact", text, gen).catch(() => null);
          if (this.#stale(gen) || task.finished) return;
        }
        return this.#finish(task, "stopped");
      }
    }
    if (!(await this.#grantOk(task, gen))) return;
    // Describe the real gesture. Typed contents (including verification
    // codes) belong only on the physical confirmation, never in the status.
    const activity =
      command.verb === "type" || command.verb === "typeElement"
        ? "Enter text"
        : (turn.activity ?? describeAction(command, context));
    // A step in the app brought forward from behind Persi names that app before it runs: the
    // person was looking at Persi and never chose that window. A routine's own words already
    // name where it works.
    const yielded =
      task.yieldedTo !== undefined &&
      turn.activity === undefined &&
      command.verb !== "open" &&
      command.verb !== "visit" &&
      command.verb !== "openFolder" &&
      command.verb !== "arrange" &&
      command.verb !== "place"
        ? spokenName(obs.app.name)
        : "";
    this.#state(
      "working",
      undefined,
      simulated ? "Preview step" : yielded ? `${activity} in ${yielded}` : activity,
    );
    // After a pill the app and window are always read again (H-13), however fast the approval
    // came: a dialog or another window may now be where the step would land (round 5 L-02).
    // Opening an app, a folder or a page puts nothing into the front window: after an earlier
    // step of the turn changed that window, it still runs, as it always did.
    const launch =
      command.verb === "open" ||
      command.verb === "visit" ||
      command.verb === "openFolder" ||
      command.verb === "openFile";
    const focusMoved = (fresh: ScreenFacts): boolean => {
      if (!(keyed || (anonymousClick && fresh.focused)) || sameFocus(fresh.focused, turn.focus))
        return false;
      this.#history(task, line, "stale_target", "keyboard focus moved");
      this.#halt(task, turn, "Keyboard focus moved before the step. Look again.", "missed");
      return true;
    };
    if (
      real &&
      (confirmed ||
        (obs.op === "observe" &&
          (!launch || !turn.acted) &&
          this.#deps.now() - turn.checkedAt > RECHECK_AFTER_MS))
    ) {
      // The model planned, or the pill waited, while nothing watched for the person. After a
      // pill the pointer moved to approve it, so only the app, window and focus are compared.
      const fresh = await this.#recheck(task, turn, gen, {
        pointer: !turn.acted && !confirmed,
      });
      if (!fresh || focusMoved(fresh)) return;
    }
    /** This act's own moments, on the desktop clock (M4). */
    let flewAt: number | null = null;
    let landedAt: number | null = null;
    if (target) {
      const flown = await (flight ?? this.#fly(task, obs, target));
      if (this.#stale(gen)) return;
      flewAt = flown.flewAt;
      if (!flown.reply || "error" in flown.reply || !flown.reply.landed) {
        this.#history(task, line, "stale_target", undefined, "no_flight");
        this.#halt(task, turn, "The pointer could not reach the target. Look again.", "missed");
        return;
      }
      landedAt = flown.landedAt;
      task.clocks?.markAt("landed", flown.landedAt);
    }
    // The flight took time: a hold or a revoke in that time stops the act. Every real act asks
    // this Mac's Persi service, instant commands too (H5): a cached answer cannot see a hold that
    // came since. The service is local; no model and no outside host is asked.
    if (real && this.#release) {
      const released = await this.#release;
      if (this.#stale(gen) || task.finished) return;
      if (!released) return this.#finish(task, "unverified");
    }
    for (let slow = 0; real;) {
      const askedAt = this.#deps.now();
      if (!(await this.#grantOk(task, gen))) return;
      const late = !launch && this.#deps.now() - askedAt > SLOW_CHECK_MS;
      const held = this.#heldUntil(task) !== null;
      if (!late && !held) break;
      // The service took its time or the person spoke, so the window and focus are read again and
      // the permission is asked again: neither is old when the step posts.
      if (late && slow++ >= 2) {
        this.#halt(task, turn, "The step waited too long. Look again.", "missed", "no_screen");
        return;
      }
      if (held) {
        await this.#awaitSpeech(task, gen);
        if (this.#stale(gen) || turn.halted || task.finished) return;
      }
      if (launch) continue;
      const pointer = held && !turn.acted && !confirmed;
      const fresh = await this.#recheck(task, turn, gen, { pointer });
      if (!fresh || focusMoved(fresh)) return;
    }
    if (!enoughTime()) return tooLate();
    if (task.windowDeadline !== undefined && this.#deps.now() >= task.windowDeadline) {
      this.#history(task, line, "stale_target", "window choice expired");
      this.#halt(task, turn, WINDOW_CHANGED);
      return;
    }
    task.verbs.push(command.verb);
    // "Put it back" means the window only while a window change is the last real step.
    if (real && command.verb !== "window") this.#lastWindowAt = undefined;
    const sentAt = this.#deps.now();
    const mutating = real;
    if (mutating) {
      task.inFlight++;
      this.#stamp(task, "actSent", sentAt);
    }
    const reply = await this.#deps.helper
      .request({
        op: "act",
        obs: bound,
        command: acted,
        dryRun: simulated,
        actId: `${this.#actPrefix}-${++this.#actSeq}`,
      })
      .catch(() => null);
    if (mutating) {
      task.inFlight--;
      if (reply) this.#stamp(task, "actReply");
      if (!provenNotPosted(reply)) task.posted = true;
      // Nothing ran after all: the same words said meanwhile were only a repeat.
      else if (!task.posted) this.#next = [];
    }
    if (this.#stale(gen)) {
      // Answered after a takeover, a stop or a new request: unless the answer proves nothing was
      // posted, the step may have happened, so this request never posts input again (C4).
      if (mutating && !provenNotPosted(reply)) {
        task.steps.push("unknown");
        task.inputClosed = true;
      }
      return;
    }
    turn.acted = true;
    this.#moveFocus(turn, command, target?.element, reply && !("error" in reply) && reply.outcome);
    if (!reply) {
      // The pipe went away mid-action: delivery is uncertain and the session is ending.
      task.steps.push("unknown");
      task.inputClosed = true;
      return this.#finish(task, "unverified");
    }
    if ("error" in reply) {
      if (reply.error === "stopped") return this.#finish(task, "stopped");
      const stale = reply.error === "stale_observation" || reply.error === "unknown_observation";
      this.#history(task, line, stale ? "stale_target" : "error", reply.error);
      this.#halt(
        task,
        turn,
        stale ? "The screen changed before the step. Look again." : "A step failed.",
        stale ? "missed" : "failed",
      );
      return;
    }
    turn.lastT = reply.t;
    switch (reply.outcome) {
      case "done":
        this.#history(task, line, simulated ? "simulated" : "ok");
        // A window step that needed no change, or changed in another way, says so at the end.
        if (command.verb === "window" && reply.reason !== undefined) {
          const note = windowDoneText(reply.reason, command.action);
          if (note) {
            // A no-op or a fallback is never followed by a claim that the requested change ran.
            task.note = undefined;
            const held = task.yieldedTo ? spokenName(obs.app.name) + ". " + note : note;
            turn.held.push(held);
            turn.exactHeld.add(held);
          }
        }
        if (command.verb === "place" && reply.reason === "layout_clamped") {
          const held = "One app keeps a minimum size, so its window is as close as it allows.";
          turn.held.push(held);
          turn.exactHeld.add(held);
        }
        if (real && command.verb === "draw") turn.drewInApp = true;
        if (real) {
          // Only input that really posted is timed; a refusal or a simulation is not an action.
          this.#lastScroll = undefined;
          if (command.verb === "window") {
            // A step that wrote nothing, or a restore, leaves nothing new to put back.
            const unchanged = reply.reason !== undefined && WINDOW_UNCHANGED.has(reply.reason);
            this.#lastWindowAt =
              command.action === "restore"
                ? undefined
                : unchanged
                  ? this.#lastWindowAt
                  : this.#deps.now();
          }
          // The helper says when this act's first event posted and when its tap saw the last
          // one, on its own clock (M4). Its reply time `t` maps that clock onto this one; the
          // error is the local socket's one-way delay. Without them, the send and answer times.
          const answered = this.#deps.now();
          const local = (helperT: number | undefined) =>
            helperT === undefined || helperT > reply.t ? undefined : answered - (reply.t - helperT);
          const postedAt = Math.max(sentAt, local(reply.postT) ?? sentAt);
          const ackedAt = Math.max(postedAt, local(reply.ackT) ?? answered);
          task.clocks?.markAt("posted", postedAt);
          task.clocks?.markAt("acknowledged", ackedAt);
          // Each act also gets its own row, so a second act's latency is never lost (M4).
          const own = new ActionClocks({ kind: task.clocks?.kind ?? "act", clock: this.#deps.now });
          if (task.audioEndAt !== null) own.markAt("audioEnd", task.audioEndAt);
          if (task.finalAt !== null) own.markAt("final", task.finalAt);
          if (flewAt !== null) own.markAt("firstTarget", flewAt);
          if (landedAt !== null) own.markAt("landed", landedAt);
          own.markAt("posted", postedAt);
          own.markAt("acknowledged", ackedAt);
          task.acts.push({ clocks: own, verb: command.verb, step: task.steps.length });
          const helperPost =
            reply.postT !== undefined && reply.postT <= reply.t ? reply.postT : reply.t;
          const dispatch =
            reply.effectT === undefined
              ? helperPost
              : reply.effectT >= helperPost && reply.effectT <= reply.t
                ? reply.effectT
                : reply.t;
          if (turn.ownProof) {
            // The routine that made this line reads the app's own answer to it; a quiet screen
            // here neither proves the step nor closes input.
            task.steps.push("unproven");
            turn.lastT = dispatch;
          } else
            await this.#prove(
              task,
              turn,
              gen,
              command,
              own,
              postedAt,
              helperPost,
              dispatch,
              reply.focusedTarget === true,
              reply.copied === true,
              reply.opened,
              reply.reason === "in_front",
              unasked,
              harmless,
              unasked ? flow : null,
            );
          if (this.#stale(gen) || task.finished) return;
        } else {
          const name = target?.element?.name.trim();
          switch (command.verb) {
            case "click": {
              const gesture = command.button === "left" ? "click" : command.button + "-click";
              const times =
                command.count === 2 ? " twice" : command.count === 3 ? " three times" : "";
              const at = name || "at " + command.x + ", " + command.y;
              turn.preview.push(gesture + " " + at + times);
              break;
            }
            case "pressElement":
              turn.preview.push("click " + (name || "control " + command.n));
              break;
            case "focusElement":
              turn.preview.push(name ? "focus " + name : "focus the field");
              break;
            case "move":
              turn.preview.push("move the pointer");
              break;
            case "scroll": {
              const directions = [
                command.dy < 0 ? "up" : command.dy > 0 ? "down" : "",
                command.dx < 0 ? "left" : command.dx > 0 ? "right" : "",
              ].filter(Boolean);
              turn.preview.push(
                "scroll " + directions.join(" and ") + (name ? " over " + name : ""),
              );
              break;
            }
            case "type":
            case "typeElement":
              turn.preview.push("type the requested text");
              break;
            case "press":
              turn.preview.push("press " + command.keys.join(" + "));
              break;
            case "arrange":
              turn.preview.push(
                command.layout === "pair"
                  ? "put " + command.apps.join(" and ") + " side by side"
                  : command.layout === "fill"
                    ? "fill the screen"
                    : "move this window to the " + command.layout + " half",
              );
              break;
            case "window":
              turn.preview.push(WINDOW_PREVIEW[command.action]);
              break;
            case "open": {
              const entry = this.#apps?.entries.find((app) => app.bundleId === command.name);
              turn.preview.push("open " + spokenName(entry?.names[0] ?? command.name));
              break;
            }
            case "openFolder":
              turn.preview.push(
                "open the folder " +
                  spokenName(command.path.slice(command.path.lastIndexOf("/") + 1)),
              );
              break;
            case "openFile":
              turn.preview.push(
                "open the file " +
                  spokenName(command.path.slice(command.path.lastIndexOf("/") + 1)),
              );
              break;
            case "visit":
              turn.preview.push(
                "open " + command.url + (command.app === null ? "" : " in " + command.app),
              );
              break;
            case "drag": {
              const to = drop?.target?.name.trim();
              turn.preview.push(
                "drag " +
                  (name || "from " + command.x1 + ", " + command.y1) +
                  " to " +
                  (to || command.x2 + ", " + command.y2),
              );
              break;
            }
            case "draw": {
              const said =
                command.source === "handwrite"
                  ? "write " + (command.chars ?? 0) + " characters by hand"
                  : "draw " +
                    command.strokes.length +
                    (command.strokes.length === 1 ? " stroke" : " strokes");
              // A long handwriting runs as several draws; the preview says it once.
              if (turn.preview.at(-1) !== said) turn.preview.push(said);
              break;
            }
            case "place":
              turn.preview.push(
                command.targets.length === 1
                  ? "move a window into place"
                  : "move " + command.targets.length + " windows into place",
              );
              break;
          }
        }
        if (
          real &&
          turn.planned &&
          command.verb === "place" &&
          command.targets.some((target) => target.display !== "same")
        ) {
          // A window on another display: later lines were planned on a map that no longer
          // shows it, so the turn ends here and the next look is taken where it is now (5.4).
          turn.halted = true;
          turn.abort.abort();
        }
        if (command.verb === "type" || command.verb === "typeElement") {
          task.typedSinceFocus = true;
          task.typedSoFar = (task.typedSoFar + command.text).slice(-4_000);
          typedInto(task, command, field);
        } else if (command.verb === "press") {
          // A key at a time is typing too: the shell rules see `type "rm -rf "`, `press /` whole.
          task.typedSoFar = typedAfterPress(task.typedSoFar, command.keys).slice(-4_000);
        } else if (
          command.verb === "click" ||
          command.verb === "pressElement" ||
          command.verb === "focusElement" ||
          command.verb === "open" ||
          command.verb === "openFolder" ||
          command.verb === "openFile" ||
          command.verb === "visit" ||
          command.verb === "arrange" ||
          command.verb === "window" ||
          command.verb === "drag" ||
          command.verb === "draw" ||
          command.verb === "place"
        ) {
          task.typedSinceFocus = false;
          task.typedSoFar = "";
        }
        return;
      case "refused":
        {
          const outside = this.#outsideReason(reply.reason);
          if (outside) return this.#outside(task, gen, outside);
        }
        if (reply.reason !== undefined && yours(reply.reason) !== null)
          return this.#yours(task, turn, line, reply.reason, gen, "refused");
        this.#history(task, line, "refused", reply.reason);
        if (reply.reason === "uncertain_effect") {
          // The helper holds all input after an uncertain step until the person asks again.
          task.steps.push("refused");
          await this.#say("exact", INPUT_HELD_TEXT, gen).catch(() => null);
          if (!this.#stale(gen)) this.#finish(task, "unverified");
          return;
        }
        if (reply.reason === SECURE_INPUT_HELD_REASON) {
          // Another plan would only try the keyboard again; the holder has to let go first.
          task.steps.push("refused");
          await this.#say(
            "exact",
            heldInputText(this.#share?.kind === "screen" ? reply.holder : undefined, command.verb),
            gen,
          ).catch(() => null);
          if (!this.#stale(gen)) this.#finish(task, "refused");
          return;
        }
        if (
          (reply.reason === "unjudged_control" || reply.reason === "unknown_target") &&
          !task.asked &&
          task.unsure < MAX_UNSURE
        ) {
          // Nothing was pressed: the planner may choose the control itself on a new look.
          task.unsure++;
          this.#feedback(task, UNSURE_FEEDBACK);
          this.#missedStep(task, turn, "missed");
          turn.halted = true;
          turn.abort.abort();
          return;
        }
        if (reply.reason !== undefined && FINAL_REFUSALS.has(reply.reason)) {
          task.steps.push("refused");
          await this.#say("exact", finalRefusalText(reply.reason, obs.app.name), gen).catch(
            () => null,
          );
          if (!this.#stale(gen)) this.#finish(task, "refused");
          return;
        }
        this.#feedback(
          task,
          reply.reason === "person_input"
            ? "The person used the mouse or keyboard since the screenshot. Look at the screen again before acting."
            : reply.reason !== undefined
              ? `A step was refused: ${reply.reason}.${await this.#nearestApps(command, reply.reason, gen)}`
              : "The helper refused a step.",
        );
        break;
      case "stale_target":
        this.#history(task, line, "stale_target", undefined, reply.reason);
        if (real && reply.reason === "still_opening") {
          // It was handed over and the app is still starting. Asking twice would open it twice.
          const index = task.steps.push("unseen") - 1;
          this.#open(task, turn, command, index, "unseen", null, reply.opened);
          // A launch with no picture has nothing to compare: it ends here, still opening.
          if (turn.obs.op !== "facts") await this.#settle(task, turn, gen, STILL_OPENING_MS);
          if (this.#stale(gen) || task.finished) return;
          this.#feedback(
            task,
            "The app is still opening. Look at this screenshot and wait for it. Do not open it again.",
          );
          turn.halted = true;
          if (!turn.open) turn.abort.abort();
          return;
        }
        if (real && reply.reason === "one_click") {
          // The first click is in and its effect is on the next look, which may prove the step. It
          // is never sent again by itself: that click may have pressed something.
          if (reply.postT !== undefined && reply.postT <= reply.t) turn.lastT = reply.postT;
          const index = task.steps.push("unseen") - 1;
          this.#open(task, turn, command, index, "unseen", null, undefined, true);
          this.#feedback(task, ONE_CLICK_FEEDBACK);
          turn.halted = true;
          if (!turn.open) turn.abort.abort();
          return;
        }
        // t106: nothing was posted. The same step is tried once more on a new look before the
        // turn ends; every rule and pill runs again for it.
        if (
          real &&
          reply.reason !== "system_message" &&
          (await this.#retryStale(task, turn, line, target?.element ?? null, gen))
        )
          return;
        if (
          command.verb === "scroll" &&
          turn.obs.op === "observe" &&
          turn.obs.window?.frame &&
          scrollGoal(task.text) !== 0 &&
          scrollDirection(command) === scrollGoal(task.text) &&
          (task.steps.length === 0 ||
            (task.missedScroll?.count === task.steps.length &&
              sameScrollWindow(task.missedScroll.before, turn.obs)))
        ) {
          const {
            app,
            window,
            frame: { width, height },
          } = turn.obs;
          task.missedScroll = {
            before: { app, window, frame: { width, height } },
            count: task.steps.length + 1,
          };
        }
        this.#feedback(
          task,
          reply.reason === "outside_window" && command.verb === "scroll"
            ? "Nothing scrolled. Use a point inside the front window, over the page."
            : reply.reason === "system_message"
              ? SYSTEM_MESSAGE_FEEDBACK
              : command.verb === "typeElement" && reply.reason === "target_not_hit"
                ? "Something lies over that field now, often its own list. Look again. If the right field already has the keyboard, type without a number."
                : "The target changed before the step. Look again.",
        );
        break;
      case "unknown_effect": {
        // Never retried, never success, and no further input for this request (but `#recover`).
        const index = task.steps.push("unknown") - 1;
        task.inputClosed = true;
        this.#history(task, line, "unknown_effect", reply.reason);
        if (
          command.verb === "arrange" ||
          command.verb === "place" ||
          (command.verb === "window" && reply.reason !== "cancelled")
        ) {
          await this.#say(
            "exact",
            command.verb === "window"
              ? "I couldn't verify the window size. Check it before trying again."
              : "I couldn't verify the window sizes. Check the layout before trying again.",
            gen,
          ).catch(() => null);
          if (!this.#stale(gen)) this.#finish(task, "unverified");
          return;
        }
        if (
          (command.verb === "drag" || command.verb === "draw") &&
          (reply.reason === "released_mid_drag" || reply.reason === "drop_target_changed")
        ) {
          // The helper let go of the button where the contract says (`stopRelease`): a drag at its
          // start after Esc, a stroke where it was. Nothing more runs for this request.
          await this.#say(
            "exact",
            reply.reason === "drop_target_changed"
              ? "What was under the drop changed, so I let go where the drag started. Check the screen."
              : "I stopped part way and let go of the mouse button. Check the screen.",
            gen,
          ).catch(() => null);
          if (!this.#stale(gen)) this.#finish(task, "unverified");
          return;
        }
        if (reply.reason === "cancelled") {
          // Cut short by a takeover or a stop: the person is in charge now, so no new plan.
          await this.#say(
            "exact",
            "I'm not sure the last step happened, so I stopped. Check the screen and ask again.",
            gen,
          ).catch(() => null);
          if (!this.#stale(gen)) this.#finish(task, "unverified");
          return;
        }
        if (turn.ownProof) {
          // The run-tests routine ends the request itself, with its own sentence for this step.
          turn.halted = true;
          turn.abort.abort();
          return;
        }
        if (unasked && harmless && flow === null && mayGoOnAfter(command, reply.reason)) {
          turn.lastT = reply.postT !== undefined && reply.postT <= reply.t ? reply.postT : reply.t;
          if (await this.#recover(task, turn, command, index, gen, reply.reason)) return;
          if (this.#stale(gen) || task.finished) return;
        }
        // H10: after an unknown effect the verdict can never be `done`, so a further turn could
        // only be held back: its say lines are never spoken and any step it plans is refused. The
        // request ends now with the words that turn would have ended on, one planner turn sooner.
        turn.halted = true;
        turn.abort.abort();
        await this.#conclude(task, turn, gen, "");
        return;
      }
      case "stopped":
        return this.#finish(task, "stopped");
    }
    // A refusal or a stale target did not happen as planned (H10).
    this.#missedStep(
      task,
      turn,
      reply.outcome === "refused"
        ? "refused"
        : // A rejected scroll is made good only by content seen to move (`recoveredScroll`).
          command.verb !== "scroll"
          ? "missed"
          : "failed",
      // The person moved the mouse, so nothing ran: the same step on a new look makes it good.
      reply.outcome === "stale_target"
        ? command.verb !== "scroll"
        : reply.reason === "person_input" && command.verb !== "scroll",
    );
    turn.halted = true;
    turn.abort.abort();
  }
}
