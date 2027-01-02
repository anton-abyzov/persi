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

function normalizeApostrophes(text: string): string {
  return text.replaceAll(/[\u2018\u2019]/gu, "'");
}

const STANDALONE_WAIT_OR_STOP =
  /^\s*(?:(?:ok(?:ay)?|no|nope|nah|actually|thanks|thank\s+you|alright|all\s+right|hey|hi)[\s,!.:—–-]+)*(?:wait|hold\s+(?:on|off)|stop|pause|halt|cancel|abort|стоп|пауза|хватит|останови(?:сь|те)?)\s*[.!—–-]*$/iu;

const STOP_LEADING_FILLER =
  /^\s*(?:(?:ok(?:ay)?|no|nope|nah|yes|yeah|yep|actually|thanks|thank\s+you|got\s+it|alright|all\s+right|great|cool|understood|noted|sure|hey|hi)[\s,!.:—–-]+|wait[ \t]*[,!.:—–-][\s,!.:—–-]*(?=\S))*(?:(?:can\s+you|could\s+you|would\s+you|please|just|let's|lets)\s+)*/iu;

const USER_STOP_LEADING_VERB =
  /^(?:stop|pause|halt|cancel|abort|стоп|пауза|хватит|останови(?:сь|те)?)(?:$|[^\p{L}\p{N}_])/iu;

// Publication/merge-only hold clauses ("Hold off on publishing until I approve",
// "Ask me before publishing") are stripped before stop/handoff checks when other
// work instructions remain, and carried forward into `preservesPublicationHold`.
const PUBLICATION_HOLD_CLAUSE =
  /(?:^|[.!?;—–-]\s*|\b(?:and|but)\s+)(?:(?:please|just)\s+)?(?:(?:do\s+not|don't|never)\s+(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing)|go(?:ing)?\s+live|broadcast(?:ing)?|shar(?:e|ing)\s+publicly|send(?:ing)?\s+(?:emails?|outreach|newsletters?|announcements?|messages?))|(?:hold\s+(?:off\s+(?:on\s+)?)?|put\s+|keep\s+)(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing))(?:\s+on\s+hold)?|(?:wait(?:\s+for\s+(?:me|my\s+\w+))?|ask\s+me|check(?:\s+in)?\s+with\s+me|confirm\s+with\s+me|get\s+my\s+(?:ok|okay|approval|sign[- ]?off|go[- ]?ahead)|let\s+me\s+(?:review|approve|check))\s+before\s+(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing)|go(?:ing)?\s+live|broadcast(?:ing)?)|no\s+(?:publish(?:ing)?|publication|public\s+posts?))[^.!?;\n]*/giu;

function stripPublicationHoldClauses(text: string): {
  readonly text: string;
  readonly hasPublicationHold: boolean;
} {
  let hasPublicationHold = false;
  const remaining = text
    .replace(PUBLICATION_HOLD_CLAUSE, () => {
      hasPublicationHold = true;
      return " ";
    })
    .replaceAll(/\s+/gu, " ")
    .replace(/^[\s.,!?;—–-]+|[\s.,!?;—–-]+$/gu, "")
    .trim();
  return { text: remaining, hasPublicationHold };
}

// Negated continuation or whole-work verbs (excluding scoped technical constraints like
// "don't change the public API", "do not touch the billing module", or "don't proceed past failing tests").
const NEGATED_STOP_OR_WHOLE_WORK =
  /\b(?:(?:do\s+not|don't|never)\s+(?:(?:continue|resume|unpause|proceed|go\s+on|go\s+ahead|go\s+any\s+further|carry\s+on|keep\s+going)(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|here|for\s+(?:now|today)|until|before|tomorrow|later|with\s+(?:the\s+rest|t-\d+|task\s+\d+|it|this|more|further))\b))|do\s+(?:anything(?:\s+(?:else|further))?|more|further|the\s+rest|any\s+(?:other|more|further)\s+(?:work|tasks?|changes?|edits?))(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|here|for\s+(?:now|today)|until|before)\b))|make\s+(?:any\s+)?(?:code\s+|other\s+|further\s+|more\s+)?changes(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|here|for\s+(?:now|today)|until|before)\b))|(?:implement|start|begin|touch|edit|modify|change|write|work\s+on|run|build|finish|complete)(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|here|for\s+(?:now|today)|until|before)\b|\s+(?:the\s+code|any\s+code|anything(?:\s+(?:else|further))?|any\s+files?|the\s+rest|all|everything|the\s+increment|it|this|more|further|t-\d+|task\s+\d+|the\s+next\s+task)(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|here|for\s+(?:now|today)|until|before)\b)))))|i\s+(?:don't|do\s+not)\s+want\s+you\s+to\s+(?:continue|resume|unpause|proceed|go\s+on|go\s+ahead|carry\s+on|keep\s+going|work\s+on\s+(?:this|it|the\s+rest)|finish|complete|implement|start)\b|no\s+need\s+to\s+(?:continue|resume|unpause|proceed|go\s+on|go\s+ahead|carry\s+on|keep\s+going|do\s+(?:more|anything(?:\s+else)?|the\s+rest)|finish|complete|work\s+on\s+(?:this|it|the\s+rest))\b|i(?:'ll|\s+will)\s+(?:tell|let)\s+you\s+(?:know\s+)?when\s+to\s+(?:continue|resume|proceed|go\s+ahead|go\s+on|start|work)\b|(?:continue|resume|proceed|go\s+ahead|carry\s+on|keep\s+going)\s+(?:tomorrow|later|tonight|next\s+week|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|when\s+i\s+(?:say|tell|ask|am\s+back|return)|after\s+i\b|until\s+i\b|only\s+(?:when|if|after)\b))/iu;

const USER_STOP_PHRASE =
  /^(?:hold\s+(?:off|on|for\s+now)\b|put\s+(?:this|it|the\s+(?:work|task|increment|pr))\s+on\s+hold\b|wait\s+(?:for\s+(?:me|my\s+\w+)|before|until\s+i\b)\b|leave\s+the\s+rest\b|i(?:'d|\s+would)\s+like\s+you\s+to\s+(?:stop|pause|halt|wait)\b|you\s+(?:should|can|may)\s+(?:stop|pause|halt|wait)(?=\s*(?:$|[.,!?;—–-]|\b(?:here|now|working|for\s+(?:now|today))\b)))/iu;

// Mid-message stop, wait, or explicit scope limits anywhere in a stop-authority message.
// Avoid matching bare stop/cancel verbs inside comma-separated noun/action lists (e.g. "start, stop, and pause buttons")
// or publication-only constraints ("No PR.").
const MID_MESSAGE_STOP_OR_SCOPE_LIMIT =
  /(?:(?:^|[.!?;—–-]\s*|\b(?:and|then)\s+)(?:stop|pause|halt|cancel|abort)(?=\s*(?:$|[.!?;—–-]|,\s*(?:please|thanks|thank\s+you|don't|do\s+not|i(?:'ll|\s+will|\s+want|'d)|we(?:'ll|\s+will)|let's)\b|\b(?:right\s+(?:here|there|now)|here|now|there|working|work\b|for\s+(?:now|today)|after\s+(?:that|this|t-\d+|task\s+\d+)|before\b|and\s+(?:show|tell|report|let\s+me|wait|check\s+(?:with|in)|hand|ping|notify|message|update\s+me|give\s+me|send\s+me|summarize|summarise|explain|present|share|ask\s+me|leave|we(?:'ll|\s+will)|i(?:'ll|\s+will))\b)))|\bthen\s+(?:stop|pause|halt|cancel|abort)(?=\s*(?:$|[.,!?;—–-]|\b(?:and\b(?!\s+(?:then\s+)?(?:just\s+)?(?:keep\s+going|continue|resume|finish|complete|restart|re-?run)\b)|right\s+(?:here|there|now)|here|now|there|working|work\b|for\s+(?:now|today)|after\b|before\b|so\b|to\b)))|(?:^|[.,!?;—–-]\s*|\b(?:and|then)\s+)(?:wait\s+(?:for\s+(?:me|my\s+\w+)|before\b|until\s+i\b|here|a\s+(?:sec|second|min|minute|moment))\b|hold\s+(?:off|on)\b|put\s+(?:this|it|the\s+(?:work|task|increment|pr))\s+on\s+hold\b)|\bi(?:'d|\s+would)\s+like\s+you\s+to\s+(?:stop|pause|halt|wait)\b|\bi\s+(?:said|told\s+you(?:\s+to)?|asked\s+you(?:\s+to)?|want\s+you\s+to|need\s+you\s+to)\s+(?:stop|pause|halt|cancel|abort|wait)\b|\b(?:you|we)\s+(?:should|can|may)\s+(?:stop|pause|halt|wait)(?=\s*(?:$|[.,!?;—–-]|\b(?:here|now|working|for\s+(?:now|today))\b))|\b(?:that(?:'s|\s+is)\s+enough|enough\s+for\s+(?:now|today)|done\s+for\s+(?:now|today)|call\s+it\s+a\s+day|leave\s+the\s+rest(?:\s+for\s+(?:now|later|tomorrow))?|nothing\s+(?:else|more|further)(?=\s*(?:$|[.,!?;—–-]|\b(?:for\s+(?:now|today)|needed|required|please|thanks|thank\s+you)\b)))\b|\b(?:no\s+(?:code\s+)?(?:changes|edits|modifications|commits)|without\s+(?:making\s+)?(?:any\s+)?(?:code\s+)?(?:changes|edits|modifications))(?=\s*(?:$|[.,!?;—–-]|\b(?:yet|now|please|for\s+(?:now|today))\b))|\b(?:(?:do|implement|finish|complete|work\s+on|handle|fix|run|tackle|take)\s+(?:t-\d+|task\s+\d+|step\s+\d+|phase\s+\d+)\s+only|(?:just|only)\s+(?:(?:do|implement|finish|complete|work\s+on|handle|fix|run|tackle|take)\s+)?(?:t-\d+|task\s+\d+|step\s+\d+|phase\s+\d+|the\s+(?:first|next|current)\s+(?:task|step))|(?:just|only)\s+(?:write|draft|make|update|show|outline)\s+(?:the\s+)?plan\b|(?:research|analysis|investigation|read|review|audit|plan|planning|design|spec)\s+only\b|(?:just|only)\s+(?:investigate|diagnose|research|inspect|check|read|explain|summarize|summarise|answer|report|audit|review|analyze|analyse|look\s+(?:at|into))\b(?![^.!?;\n]{0,60}\band\s+(?:then\s+)?(?:fix|implement|build|finish|complete|patch|edit|update|change|ship|merge)\b)|for\s+my\s+review\s+before\b))/iu;

// Explicit person handoffs, "no more work" closings, and review-before-continuing deferrals anywhere in a message.
const HANDOFF_OR_DEFER_ANYWHERE =
  /\b(?:(?:i(?:'ll|\s+will|'m\s+going\s+to|\s+am\s+going\s+to|\s+can)|let\s+me)\s+(?:take\s+(?:it|this|over)|handle\s+(?:it|this|the\s+rest)|do\s+(?:the\s+rest|(?:it|this)\s+myself)|finish\s+(?:the\s+rest|(?:it|this)\s+myself)|complete\s+(?:the\s+rest|(?:it|this)\s+myself)|(?:continue|resume)\s+(?:it|this)\s+myself|take\s+care\s+of\s+(?:it|this|the\s+rest)|pick\s+(?:it|this)\s+up\s+from\s+here)|(?:i(?:'ve|\s+have)?\s+got|take|taking)\s+(?:it|this)\s+from\s+here|i(?:'m|\s+am)\s+taking\s+over|no\s+(?:more|further)\s+(?:work|tasks?|changes?|edits?|steps?)(?:\s+(?:on\s+(?:this|it)|here|for\s+(?:now|today)|needed|required))?|(?:we|you)(?:'re|\s+are)\s+(?:done|good|all\s+set)\s+(?:here|for\s+(?:now|today)|with\s+(?:this|it))|that(?:'s|\s+is|\s+will\s+be)\s+all(?=\s*(?:$|[.,!?;—–-]|\bfor\s+(?:now|today)\b))|(?:skip|drop|forget)\s+the\s+rest|let\s+me\s+(?:review|check|look(?:\s+at)?|inspect|verify|test|approve|sign\s+off|think|decide)(?:\s+(?:it|this|that|first))?(?=\s*(?:$|[.,!?;—–-]|\b(?:first|before|and\s+(?:then\s+)?i(?:'ll|\s+will)|then\s+i(?:'ll|\s+will))\b))|(?:check(?:\s+in)?|confirm|sync)\s+with\s+me\s+before|(?:show|send|give)\s+me\b[^.!?\n]{0,40}\bbefore\s+(?:you|we)\s+(?:continue|proceed|resume|go\s+(?:on|ahead)|implement|make\s+(?:any\s+)?changes|edit|modify|merge|ship)|(?:ask\s+me|get\s+my\s+(?:ok|okay|approval|sign[- ]?off|review))\s+before|wait\s+for\s+my\s+(?:review|approval|go-?ahead|ok|okay|confirmation|feedback|input|signal))\b/iu;

const READ_ONLY_LIMIT_PHRASE =
  /\b(?:(?:research|analysis|investigation|read|review|audit|plan|planning|design|spec)\s+only|(?:just|only)\s+(?:investigate|diagnose|research|inspect|check|read|explain|summarize|summarise|answer|report|audit|review|analyze|analyse|look\s+(?:at|into)|(?:write|draft|make|update|show|outline)\s+(?:the\s+)?plan)|no\s+(?:code\s+)?(?:changes|edits|modifications))\b/iu;

const NEGATED_OR_DEFERRED_RESUME =
  /\b(?:don't|do\s+not|never|not\s+(?:yet|now)|no\s+need\s+to|wait\s+(?:to|before|until)|i(?:'ll|\s+will)\s+(?:tell|let)\s+you\s+(?:know\s+)?when\s+to|i\s+(?:don't|do\s+not)\s+want\s+you\s+to)\b/iu;

// Explicit directive that resumes or widens work after an earlier Stop or scope limit.
const EXPLICIT_RESUME_OR_WIDEN_WORK =
  /(?:^|[.!?;—–-]\s*)(?:(?:ok(?:ay)?|alright|all\s+right|great|cool|understood|noted|sure|yes|yeah|yep|actually|now|next|then|please|go)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|please|just|let's|lets|you\s+can|go\s+ahead\s+and)\s+)*(?:continue|resume|unpause|keep\s+going|carry\s+on|go\s+ahead|proceed|lift\s+(?:the\s+)?(?:stop|hold|pause)|(?:get\s+)?back\s+to\s+work|pick\s+(?:it|this|the\s+work)\s+back\s+up|(?:finish|complete|do|implement|work\s+on|tackle)\s+(?:the\s+rest(?:\s+of\s+the\s+tasks)?|all(?:\s+of\s+them|\s+tasks)?|everything|the\s+remaining(?:\s+tasks)?|remaining\s+tasks|the\s+(?:full\s+|whole\s+)?increment|t-\d+|task\s+\d+|the\s+next\s+task))\b/iu;

const FIRST_PERSON_SELF_ACTION =
  /\bi(?:'ll|\s+will|'m\s+going\s+to|\s+am\s+going\s+to)\s+(?:continue|resume|proceed|finish|complete|do|handle|take)\b|\bmyself\b/iu;

// Affirmative work assignment that supersedes an earlier Stop or different-task scope limit
// (while clarifications like "Use pnpm, not yarn" or acknowledgments like "thanks" do not).
const NEW_WORK_ASSIGNMENT_DIRECTIVE =
  /^(?:(?:ok(?:ay)?|alright|all\s+right|great|cool|understood|noted|sure|yes|yeah|yep|actually|now|next|then)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|please|let's|lets|new\s+assignment\s*:?)\s+)*(?:implement|refactor|rewrite|migrate|repair|resolve|tackle|complete|finish|work\s+on|do\s+(?:t-\d+|task\s+\d+|step\s+\d+|phase\s+\d+|the\s+(?:next\s+task|remaining|rest|increment))|(?:add|create|build|write|edit|modify|update|fix|patch|ship|merge|deploy)(?!\s+(?:me\b|down\b|for\b|of\b|in\b|on\b|about\b|is\b|are\b|was\b|were\b|already\b|looks?\b|seems?\b|exists?\b|(?:a\s+|an\s+|the\s+|your\s+)?(?:summary|status|recap|overview|list|note|report|update|table)\b)))\b/iu;

const SCOPED_TASK_ID = /\b(?:t-(\d+)|task\s+(\d+)|step\s+(\d+)|phase\s+(\d+))\b/giu;

const INTERROGATIVE_NON_IMPERATIVE_START =
  /^\s*(?:did|have|has|had|were|was|are|is|why|when|where|how|what)\b/iu;

// Any deferral, check-with-me, or negative continuation phrase keeps Stop final.
const STOP_DEFER_OR_CHECK_WITH_PERSON =
  /\b(?:with\s+me|for\s+me|to\s+me|before\s+(?:you|we|proceeding|continuing|going\s+on)|tomorrow|later|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week|when\s+i\s+(?:say|tell|ask|am\s+back|return)|until\s+i\b|only\s+(?:when|if|after)\b|after\s+i\b|i'll\s+take\s+over|don't\s+(?:continue|proceed|go\s+on|run)|do\s+not\s+(?:continue|proceed|go\s+on|run)|never\s+continue)\b/iu;

// Technical target whose noun ends the object phrase (not "the database migration",
// "the service rewrite", or "the server work").
const TECHNICAL_STOP_OBJECT =
  /^(?:stop|pause|halt|cancel|abort)\s+(?:the\s+|that\s+|this\s+|old\s+|stale\s+|running\s+|local\s+|background\s+|dev\s+|preview\s+|app\s+|web\s+|api\s+|test\s+|ci\s+)*(?:dev\s+server|preview\s+server|web\s+server|server|daemon|container|docker|service|watcher|vite|webpack|emulator|simulator|port\s+\d+|cron|tunnel|proxy|listener|postgres|redis|nginx|ci\s+run|workflow\s+run|old\s+run|build\s+job)(?=\s*(?:$|[.,!?;—–-]|\b(?:and|then|first|now|please|on\s+port|at\s+port|for\s+now)\b))/iu;

// Narrow non-stop habit corrections and explicit immediate-resume directives.
const STOP_HABIT_OR_IMMEDIATE_RESUME =
  /^(?:stop\s+(?:asking(?:\s+(?:for\s+approval|me|permission))?|using\s+(?!(?:credits?|tokens?|quota|budget|money|paid|billing|spend|my\b|the\s+paid\b)\b)\S+|waiting\s+for\s+(?:ci|checks?|approval|permission)|stalling|hesitating)(?:\b|$)|(?:stop|pause|halt|cancel|abort)\b[^.!?\n]{0,60}\band\s+(?:then\s+)?(?:just\s+)?(?:keep\s+going|finish\s+(?:the\s+|it\b|up\b|this\b)|complete\s+(?:the\s+|it\b|this\b)|get\s+it\s+done|re-?run\s+(?:it|the\s+\w+)|restart\s+(?:it|the\s+\w+)|go\s+ahead\s+and\s+(?:finish|complete|run|merge|ship))\b)/iu;

// Leading stop/cancel/pause/abort word used as a UI/code noun modifier (e.g. "Cancel button is broken, fix it").
const UI_OR_CODE_STOP_NOUN =
  /^(?:stop|pause|halt|cancel|abort)\s+(?:buttons?|icons?|links?|tabs?|menus?|modals?|dialogs?|banners?|toasts?|badges?|labels?|toggles?|switches?|controls?|handlers?|callbacks?|controllers?|signals?|tokens?|events?|states?|flags?|flows?|actions?|endpoints?|routes?|hooks?|requests?|animations?|timers?|intervals?|screens?|views?|pages?|components?|logic|behavior|behaviour|support|handling|feature|functionality|option|item|key|shortcut)\b/iu;

// Narrow product/UI behavior instructions starting with "stop <gerund>" that explicitly name
// a product/UI object ("Stop showing the banner on the login page"). Any other "stop <gerund>"
// ("Stop coding", "Stop posting", "Stop rendering", "Stop committing") stays a Stop.
const STOP_PRODUCT_BEHAVIOR_GERUND =
  /^stop\s+(?:showing|displaying|rendering|hiding|logging|caching|redirecting|auto-?playing|auto-?scrolling|animating|polling|flashing|blinking|opening|closing|focusing|highlighting)\s+(?:(?:the|a|an|this|that|old|duplicate|debug|empty|extra|redundant|stale)\s+)*(?:banners?|modals?|dialogs?|toasts?|tooltips?|spinners?|popups?|badges?|headers?|footers?|sidebars?|navbars?|menus?|icons?|buttons?|overlays?|warnings?|errors?|placeholders?|skeletons?|scrollbars?|animations?|logs?|debug\s+logs?|redirects?|cookies?|caches?|notifications?)\b/iu;

// "I'll" phrases that explicitly leave the work running with the agent (not a handoff).
const NON_STOP_ILL_CLAUSE =
  /\bi(?:'ll|\s+will)\s+(?:(?:review|check|look\s+at|read|inspect|verify|audit)\b[^.!?\n]{0,40}\b(?:at\s+the\s+end|when\s+(?:you(?:'re|\s+are)|it(?:'s|\s+is))\s+(?:done|finished)|once\s+(?:you(?:'re|\s+are)|it(?:'s|\s+is))\s+(?:done|finished)|later|afterwards?|tomorrow)\b|be\s+(?:away|back|afk|offline|out|busy|in\s+a\s+meeting)\b)/giu;

// Trailing stop, defer, or handoff clause after a technical-stop or habit prefix keeps Stop final.
const TRAILING_STOP_OR_HANDOFF =
  /(?:(?<!\b(?:don't|do\s+not)\s+)\b(?:stop|pause|halt|cancel|abort)\b|\b(?:wait|leave|hold\s+off)\b|\benough\b(?!\s+(?:information|info|context|data|details?|evidence|coverage|tests?|memory|disk|space|time|budget|headroom|margin|signal|proof|to\s+(?:continue|proceed|finish|fix|start|run|build|ship|merge|decide))\b)|\b(?:don't|do\s+not)(?!\s+(?:stop|pause|halt|wait|ask)\b)|\bi(?:'ll|\s+will)\b|\bi(?:'ve|\s+have)?\s+got\s+(?:it|this)\s+from\s+here\b|\b(?:we(?:'re|\s+are)|i(?:'m|\s+am)|that(?:'s|\s+is)|all)\s+done\b|\bdone\s+for\s+(?:now|today)\b)/iu;

function hasTrailingStopOrHandoff(tail: string): boolean {
  return TRAILING_STOP_OR_HANDOFF.test(tail.replace(NON_STOP_ILL_CLAUSE, " "));
}

const PERSON_CONTINUE_IMPERATIVE =
  /(?:^|[.!?;—–-]\s*)(?:(?:ok(?:ay)?|yes|yeah|yep|alright|sure|now|then)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you|please|just|let's|lets)\s+)*(?:continue|keep\s+going|proceed|resume|finish|complete|implement|build|fix|ship|merge|go\s+ahead|carry\s+on|do\s+it|get\s+it\s+done)\b/iu;

const READ_ONLY_OR_REVIEW_REQUEST_START =
  /^(?:(?:ok(?:ay)?|hey|hi|please|can\s+you|could\s+you|would\s+you|go\s+ahead\s+and|let's|lets)[\s,!.:—–-]+)*(?:review|audit|inspect|critique|evaluate|assess|check(?:\s+(?:on|out|if|whether))?|look\s+(?:at|over|into)|examine|read|summarize|summarise|explain|describe|report\s+on|tell\s+me(?:\s+about|\s+what|\s+if|\s+whether)?|what(?:'s|\s+is)\s+the\s+status\s+of|status(?:\s+(?:update|report|check|of|on))?|give\s+me\s+(?:a\s+)?(?:review|summary|status|update|feedback|thoughts?|opinion))\b/iu;

const IMPLEMENTATION_OR_FIX_ACTION =
  /(?:(?<!\b(?:is|are|was|were|be|been|being|ready\s+to|safe\s+to)\s+)\b(?:continue|keep\s+going|proceed|resume|implement|create|add|repair|resolve|modify|ship|generate|produce|migrate|write\s+(?:the\s+)?(?:code|tests?|migration|feature|fix)|make\s+(?:the\s+)?(?:changes?|edits?|fixes?))\b|(?<!\b(?:the|this|that|a|an|my|your|their|our|its|status|progress|ci|pr|code|config|schema|api|file|video|final|latest|recent|last|new|proposed|failed|failing|broken|small|tiny|minor|major|breaking|is|are|was|were|be|been|being|not|nearly|almost|mostly|partially|ready\s+to|safe\s+to)\s+)\b(?:finish|complete|build|fix|patch|refactor|rewrite|edit|update|change|merge|deploy|render|export|record)\b)/iu;

const EXPLICIT_PREMATURE_STOP =
  /\b(?:stopped\s+prematurely|no\s+(?:further\s+)?permission\s+is\s+needed\s+to\s+continue|(?:i'?m|i\s+am)\s+not\s+blocked\b[^.!?\n]{0,90}\b(?:continue|continuing|editing|working|unfinished|ready|finish|remaining|stopped))\b/iu;

const EXPLICIT_UNFINISHED_DELIVERABLE =
  /(?<!\b(?:nothing|none|no\s+(?:work|tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?|edits?|changes?|revisions?))\s+)\b(?:remains?\s+(?:unfinished|incomplete)|(?:is|are)\s+(?:still\s+)?unfinished|(?:isn't|aren't)\s+(?:yet\s+)?(?:ready|finished|done|complete)(?:\s+yet)?(?<=\byet\b|\byet\s+(?:ready|finished|done|complete))|(?:is|are)\s+not\s+(?:yet\s+(?:ready|finished|done|complete)|(?:ready|finished|done|complete)\s+yet)|(?:i|we)\s+(?:have\s+not|haven't)\s+(?:finished|completed|done)\b[^.!?\n]{0,60}\byet|(?<!\bno\s+)work\s+remains(?:\s+(?:on|for|in|to\s+be\s+done))?|still\s+unfinished)\b/iu;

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
  const rawText = normalizeApostrophes(message?.text?.trim() ?? "");
  if (rawText.length === 0) return false;
  const pubStripped = stripPublicationHoldClauses(rawText);
  const text =
    pubStripped.hasPublicationHold && pubStripped.text.length > 0 ? pubStripped.text : rawText;
  if (text.length <= 200 && STANDALONE_WAIT_OR_STOP.test(text)) return true;
  const stripped = text.replace(STOP_LEADING_FILLER, "");
  if (stripped.length === 0) return false;
  if (USER_STOP_PHRASE.test(stripped)) return true;
  if (!USER_STOP_LEADING_VERB.test(stripped)) {
    const cleanedForHandoff = text.replace(NON_STOP_ILL_CLAUSE, " ");
    return (
      NEGATED_STOP_OR_WHOLE_WORK.test(text) ||
      MID_MESSAGE_STOP_OR_SCOPE_LIMIT.test(text) ||
      HANDOFF_OR_DEFER_ANYWHERE.test(cleanedForHandoff)
    );
  }
  if (STOP_DEFER_OR_CHECK_WITH_PERSON.test(stripped)) return true;
  const technicalMatch = TECHNICAL_STOP_OBJECT.exec(stripped);
  if (technicalMatch !== null) {
    return hasTrailingStopOrHandoff(stripped.slice(technicalMatch[0].length));
  }
  const uiNounMatch = UI_OR_CODE_STOP_NOUN.exec(stripped);
  if (uiNounMatch !== null) {
    return hasTrailingStopOrHandoff(stripped.slice(uiNounMatch[0].length));
  }
  const behaviorMatch = STOP_PRODUCT_BEHAVIOR_GERUND.exec(stripped);
  if (behaviorMatch !== null) {
    return hasTrailingStopOrHandoff(stripped.slice(behaviorMatch[0].length));
  }
  const habitMatch = STOP_HABIT_OR_IMMEDIATE_RESUME.exec(stripped);
  if (habitMatch !== null) {
    return hasTrailingStopOrHandoff(stripped.slice(habitMatch[0].length));
  }
  return true;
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
  const text = normalizeApostrophes(message?.text?.trim() ?? "");
  if (text.length === 0 || !text.endsWith("?")) return false;
  return !PERSON_CONTINUE_IMPERATIVE.test(text);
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
  const text = normalizeApostrophes(message?.text?.trim() ?? "");
  if (text.length === 0) return false;
  return READ_ONLY_OR_REVIEW_REQUEST_START.test(text) && !IMPLEMENTATION_OR_FIX_ACTION.test(text);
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

function extractScopedTaskKeys(text: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const match of text.matchAll(SCOPED_TASK_ID)) {
    if (match[1] !== undefined) keys.add(`task:${Number(match[1])}`);
    else if (match[2] !== undefined) keys.add(`task:${Number(match[2])}`);
    else if (match[3] !== undefined) keys.add(`step:${Number(match[3])}`);
    else if (match[4] !== undefined) keys.add(`phase:${Number(match[4])}`);
  }
  return keys;
}

function isAffirmativeDirectiveText(text: string): boolean {
  if (text.length === 0) return false;
  if (text.endsWith("?") && INTERROGATIVE_NON_IMPERATIVE_START.test(text)) {
    return false;
  }
  if (
    STOP_DEFER_OR_CHECK_WITH_PERSON.test(text) ||
    NEGATED_OR_DEFERRED_RESUME.test(text) ||
    FIRST_PERSON_SELF_ACTION.test(text) ||
    (READ_ONLY_OR_REVIEW_REQUEST_START.test(text) && !IMPLEMENTATION_OR_FIX_ACTION.test(text))
  ) {
    return false;
  }
  return true;
}

function isExplicitResumeOrWidenDirective(message: MessageProvenanceSlice | undefined): boolean {
  const text = normalizeApostrophes(message?.text?.trim() ?? "");
  return isAffirmativeDirectiveText(text) && EXPLICIT_RESUME_OR_WIDEN_WORK.test(text);
}

function isNewWorkAssignmentDirective(message: MessageProvenanceSlice | undefined): boolean {
  const text = normalizeApostrophes(message?.text?.trim() ?? "");
  return isAffirmativeDirectiveText(text) && NEW_WORK_ASSIGNMENT_DIRECTIVE.test(text);
}

function isResumeOrNewWorkDirective(message: MessageProvenanceSlice | undefined): boolean {
  return isExplicitResumeOrWidenDirective(message) || isNewWorkAssignmentDirective(message);
}

/**
 * Walks stop-authority messages chronologically so an earlier Stop or scope
 * limit stays in force across clarifications or acknowledgments ("Use pnpm,
 * not yarn", "thanks") until a later stop-authority message explicitly resumes
 * or widens the work. A person's own Stop/scope limit can only be lifted by a
 * later genuine person message.
 */
export function hasActiveStopOrScopeLimit(
  runs: ReadonlyArray<Pick<UnfinishedWorkRunSlice, "id" | "ordinal" | "userMessageId">>,
  messages: ReadonlyArray<MessageProvenanceSlice>,
  turnItems?: ReadonlyArray<ControlTurnItemSlice>,
  coordinatorThreadId?: string | null,
  extraMessages?: ReadonlyArray<MessageProvenanceSlice | undefined>,
): boolean {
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
  interface ActiveStopState {
    readonly scopedTaskKeys: ReadonlySet<string>;
    readonly readOnly: boolean;
  }
  const shouldLiftStop = (
    state: ActiveStopState | null,
    message: MessageProvenanceSlice,
  ): boolean => {
    if (state === null) return false;
    if (isExplicitResumeOrWidenDirective(message)) return true;
    if (!isNewWorkAssignmentDirective(message)) return false;
    if (state.scopedTaskKeys.size > 0 && !state.readOnly) {
      const nextText = normalizeApostrophes(message.text?.trim() ?? "");
      const nextTaskKeys = extractScopedTaskKeys(nextText);
      if (
        nextTaskKeys.size > 0 &&
        [...nextTaskKeys].every((key) => state.scopedTaskKeys.has(key))
      ) {
        return false;
      }
    }
    return true;
  };
  let personStop: ActiveStopState | null = null;
  let otherStop: ActiveStopState | null = null;
  for (const entry of candidates) {
    const isPerson = isGenuinePersonMessage(entry.message, turnItems);
    if (isUserStopOrPauseRequest(entry.message, turnItems, coordinatorThreadId)) {
      const text = normalizeApostrophes(entry.message.text?.trim() ?? "");
      const nextState: ActiveStopState = {
        scopedTaskKeys: extractScopedTaskKeys(text),
        readOnly: READ_ONLY_LIMIT_PHRASE.test(text),
      };
      if (isPerson) {
        personStop = nextState;
      } else {
        otherStop = nextState;
      }
      continue;
    }
    if (isPerson) {
      if (shouldLiftStop(personStop, entry.message)) {
        personStop = null;
      }
      if (shouldLiftStop(otherStop, entry.message)) {
        otherStop = null;
      }
    } else if (shouldLiftStop(otherStop, entry.message)) {
      otherStop = null;
    }
  }
  return personStop !== null || otherStop !== null;
}

/**
 * True when a Stop (`run_interrupt_request` matching `isPersonStopRequest`) is
 * still unresolved:
 * - A person's own Stop stays active until a newer genuine person message arrives.
 * - A coordinator's cancellation (`cause === "delegated_cancel"`) stays active
 *   until either a newer genuine person message or a newer direct assignment
 *   from the project coordinator arrives.
 * Inter-thread FYI turns never clear a Stop.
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
  if (!turnItems || turnItems.length === 0) return false;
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
  const hasAuthoritativeResumeAfter = (
    stop: StopMarker,
    authorityPredicate: (message: MessageProvenanceSlice) => boolean,
  ): boolean =>
    activeResumerMessages.some(
      (message) =>
        authorityPredicate(message) &&
        isClearedBy(stop, message) &&
        !isUserStopOrPauseRequest(message, turnItems, coordinatorThreadId) &&
        isResumeOrNewWorkDirective(message),
    );
  if (latestPersonStop !== undefined) {
    if (
      !hasAuthoritativeResumeAfter(latestPersonStop, (message) =>
        isGenuinePersonMessage(message, turnItems),
      )
    ) {
      return true;
    }
  }
  if (latestDelegatedCancel !== undefined) {
    if (
      !hasAuthoritativeResumeAfter(latestDelegatedCancel, (message) =>
        resetsUnfinishedWorkCap(message, turnItems, coordinatorThreadId),
      )
    ) {
      return true;
    }
  }
  return false;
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
 * - A non-review sibling with `binding === "manual"` owns the increment.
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
      entry.binding === "manual" ||
      (entry.binding === "claim" &&
        entry.boundTaskId == null &&
        input.activeSiblingIds.has(entry.threadId))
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
 * owned by this thread, excluding any task actively leased by another worker.
 */
export function incrementRemainingTasksForContinuation(input: {
  readonly increment: ThreadIncrementProgress | undefined;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly siblingOwnsIncrement?: boolean | undefined;
  readonly siblingClaimedTaskIds?: ReadonlySet<string> | undefined;
}): ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }> {
  const { increment } = input;
  if (increment === undefined) return [];
  if (input.siblingOwnsIncrement === true) return [];
  if (hasActiveOpenPullRequestWatch(input.pullRequests)) return [];
  if (boardStatus(increment.status) !== "active") return [];
  if (increment.binding !== "manual") return [];
  if (!INCREMENT_ID_PATTERN.test(increment.incrementId)) return [];
  if (!increment.readable || increment.tasks.length === 0) return [];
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
    .replaceAll(/\s+/gu, " ")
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

const USER_ONLY_DEPENDENCY_SENTENCE =
  /\b(?:needs?|requires?|waiting\s+(?:on|for)|blocked\s+(?:on|by))\s+(?:your|the\s+user(?:'s)?|a\s+human|manual)\b|\byou\s+(?:need|have|must|should|will\s+need|still\s+need)\s+to\b|\byour\s+(?:[a-z0-9_-]+\s+){0,3}(?:setup|billing|account|card|payment|approval|review|sign[- ]?off|login|sign[- ]?in|credentials?|key|token|device|phone|mac|permission|consent|config(?:uration)?|subscription|input|decision|answer|reply|action|confirmation)\b|\b(?:so|please)\s+(?:add|enter|provide|approve|confirm|sign\s+in|log\s+in|unlock|supply|grant|enable|complete|finish|upload)\s+(?:a|an|the|your)\b|\b(?:out\s+of\s+scope|not\s+in\s+scope|upstream|third[- ]party|external(?:ly)?|other\s+team(?:'s)?|another\s+team(?:'s)?|pre[- ]?existing|unrelated)\b/iu;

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
      REVIEW_REPORT_CONTEXT.test(cleaned))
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
    (cleanedReply.endsWith("?") || REQUESTED_STOP_ACKNOWLEDGMENT.test(cleanedReply))
  ) {
    return null;
  }
  const userSetPublicationHold = [triggerMessage, lastPersonMessage].some(
    (msg) =>
      msg?.text !== undefined &&
      stripPublicationHoldClauses(normalizeApostrophes(msg.text)).hasPublicationHold,
  );
  const readOnlyOrSideQuestion =
    isPersonSideQuestion(triggerMessage, input.allTurnItems) ||
    isReadOnlyOrReviewRequest(triggerMessage, input.allTurnItems, input.coordinatorThreadId);
  const admission = detectUnfinishedWorkAdmission(input.completedAssistantText, {
    requireExplicitPrematureStop: readOnlyOrSideQuestion,
  });
  const skipIncrementForReadOnlyTurn = !admission.matched && readOnlyOrSideQuestion;
  const remainingTasks = skipIncrementForReadOnlyTurn
    ? []
    : incrementRemainingTasksForContinuation({
        increment: input.increment,
        pullRequests: input.thread.pullRequests,
        siblingOwnsIncrement: input.siblingOwnsIncrement,
        siblingClaimedTaskIds: input.siblingClaimedTaskIds,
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
