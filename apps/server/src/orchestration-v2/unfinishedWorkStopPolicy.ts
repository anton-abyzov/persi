// Pure text-classification rules for user stop/pause requests, scope limits,
// publication holds, side questions, read-only review requests, and resume/new-work
// directives used by `unfinishedWorkContinuation.ts`.

export function normalizeApostrophes(text: string): string {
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
  /(?:^|[.,!?;—–-]\s*|\b(?:and|but)\s+)(?:(?:please|just)\s+)?(?:(?:do\s+not|don't|never)\s+(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing)|go(?:ing)?\s+live|broadcast(?:ing)?|shar(?:e|ing)\s+publicly|send(?:ing)?\s+(?:emails?|outreach|newsletters?|announcements?|messages?))|(?:hold\s+(?:off\s+(?:on\s+)?)?|put\s+|keep\s+)(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing))(?:\s+on\s+hold)?|(?:wait(?:\s+for\s+(?:me|my\s+\w+))?|ask\s+me|check(?:\s+in)?\s+with\s+me|confirm\s+with\s+me|get\s+my\s+(?:ok|okay|approval|sign[- ]?off|go[- ]?ahead)|let\s+me\s+(?:review|approve|check))\s+before\s+(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing)|go(?:ing)?\s+live|broadcast(?:ing)?)|no\s+(?:publish(?:ing)?|publication|public\s+posts?))(?:\s+(?:it|this|that|them|anything|the\s+(?:pr|pull\s+request|video|film|post|release|branch|changes?|article)))?(?:\s+(?:yet|for\s+(?:now|today)|publicly|until\s+i\s+(?:approve|say(?:\s+so)?|confirm|sign\s+off|give\s+the\s+go-?ahead)))?/giu;

// Russian stop, negation, handoff, and scope-limit phrases anywhere in a message.
const RUSSIAN_STOP_OR_SCOPE_LIMIT =
  /(?:^|[^\p{L}\p{N}_])(?:стоп|пауза|хватит|останови(?:сь|те)?|прекрати(?:те)?|подожди(?:те)?|не\s+(?:продолжай(?:те)?|делай(?:те)?(?:\s+(?:дальше|больше|ничего|остальное|t-\d+|задач[уа]\s+\d+))?|начинай(?:те)?|трогай(?:те)?|меняй(?:те)?)|больше\s+(?:ничего|не\s+надо|не\s+нужно|не\s+делай(?:те)?)|только\s+(?:t-\d+|задач[уа]\s+\d+|план|анализ|ревью|проверь|проверка|посмотри)|дальше\s+я\s+сам(?:а)?|я\s+(?:дальше\s+)?сам(?:а)?)(?=$|[^\p{L}\p{N}_])/iu;

// Edits scoped to the plan/spec/doc itself that stay within a plan-only or read-only limit.
const PLAN_OR_DOC_ONLY_EDIT =
  /^(?:(?:ok(?:ay)?|alright|sure|now|then|please)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|please)\s+)*(?:update|edit|revise|modify|add\s+to|expand|refine|rewrite|write|draft)\s+(?:the\s+|this\s+)?(?:plan|spec|design|proposal|outline|notes?|summary|doc(?:ument)?|analysis|review|audit|report)\b/iu;

export function stripPublicationHoldClauses(text: string): {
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

export function isStopOrPauseText(raw: string): boolean {
  const rawText = normalizeApostrophes(raw.trim());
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
      HANDOFF_OR_DEFER_ANYWHERE.test(cleanedForHandoff) ||
      RUSSIAN_STOP_OR_SCOPE_LIMIT.test(text)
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

export function isSideQuestionText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  if (text.length === 0 || !text.endsWith("?")) return false;
  return !PERSON_CONTINUE_IMPERATIVE.test(text);
}

export function isReadOnlyOrReviewRequestText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  if (text.length === 0) return false;
  return READ_ONLY_OR_REVIEW_REQUEST_START.test(text) && !IMPLEMENTATION_OR_FIX_ACTION.test(text);
}

export function extractScopedTaskKeys(text: string): ReadonlySet<string> {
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

export function isExplicitResumeOrWidenText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  return isAffirmativeDirectiveText(text) && EXPLICIT_RESUME_OR_WIDEN_WORK.test(text);
}

export function isNewWorkAssignmentText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  return isAffirmativeDirectiveText(text) && NEW_WORK_ASSIGNMENT_DIRECTIVE.test(text);
}

export function isPlanOrDocOnlyEditText(text: string): boolean {
  return PLAN_OR_DOC_ONLY_EDIT.test(text);
}

export function isReadOnlyLimitText(text: string): boolean {
  return READ_ONLY_LIMIT_PHRASE.test(text);
}

export function messageTextTargetsIncrementOrTasks(
  raw: string,
  incrementId?: string | undefined,
): boolean {
  const text = normalizeApostrophes(raw.trim());
  if (text.length === 0) return false;
  if (extractScopedTaskKeys(text).size > 0) return true;
  if (/\bincrement\b/iu.test(text)) return true;
  if (incrementId !== undefined) {
    const numMatch = /^(\d{4,}[a-z]?)-/iu.exec(incrementId);
    if (text.toLowerCase().includes(incrementId.toLowerCase())) return true;
    if (numMatch?.[1] && new RegExp(`\\b${numMatch[1]}\\b`, "iu").test(text)) return true;
  }
  return false;
}
