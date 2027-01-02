import {
  boundIncrementNumber,
  extractNamedIncrementNumbers,
  normalizeApostrophes,
} from "./unfinishedWorkReplyAdmission.ts";

export {
  boundIncrementNumber,
  detectUnfinishedWorkAdmission,
  EXPLICIT_PREMATURE_STOP,
  extractNamedIncrementNumbers,
  hasExplicitPrematureStop,
  isEligibleIncrementOwnerSibling,
  normalizeApostrophes,
  PUBLICATION_HOLD_PATTERN,
  replyAcknowledgesStopOrPause,
  replyAsksUserOrNeedsApproval,
  replyStatesExternalWaitOrOwnership,
  REQUESTED_STOP_ACKNOWLEDGMENT,
  resolveSiblingIncrementOwnership,
  stripNonProseForAdmission,
  unfinishedWorkContinuationPrompt,
  type IncrementSiblingShellSlice,
  type UnfinishedWorkAdmission,
} from "./unfinishedWorkReplyAdmission.ts";

// Pure text-classification rules for user stop/pause requests, scope limits,
// task-scoped assignments, task exclusions, publication holds, side questions,
// read-only review requests, and resume/new-work directives used by
// `unfinishedWorkContinuation.ts`.

const STANDALONE_WAIT_OR_STOP =
  /^\s*(?:(?:ok(?:ay)?|no|nope|nah|actually|thanks|thank\s+you|alright|all\s+right|good|great|hey|hi|pls|plz|please|ah|oh|uh|um|yo|sorry|excuse\s+me)[\s,!.:—–-]+)*(?:wait|hold(?:\s+(?:on|off|it|up|there))?|hang\s+(?:on(?:\s+(?:a\s+)?(?:sec(?:ond)?|min(?:ute)?|moment))?|tight)|not\s+so\s+fast|slow\s+down|stop|pause|halt|cancel|abort|enough|quit|stand\s+down|stay\s+put|sit\s+tight|hold\s+your\s+horses|(?:give\s+me\s+)?(?:one|a)\s+(?:sec(?:ond)?|min(?:ute)?|moment)|looks\s+(?:solid|great|good|awesome|clean|fine)\s*,\s*(?:appreciate\s+it|thanks|thank\s+you)|never\s*mind|not\s+(?:yet|now|today)|(?:finish|end)\s+here|no\s+more(?:\s+for\s+(?:now|today|tonight))?|cut\s+(?:it|this|that)\s+here|hands\s+off|step\s+back|back\s+off|cease|disengage|freeze|time\s*out|take\s+a\s+(?:break|pause|breather|rest|step\s+back)|wrap\s+(?:it\s+)?up|do\s+nothing(?:\s+(?:else|more|further|for\s+(?:now|today|tonight)))?|(?:commit|save|stash|push)(?:\s+and\s+(?:commit|save|stash|push))?\s+(?:what\s+(?:you(?:'ve|\s+have)|is\s+done|we\s+have)|your\s+(?:current\s+)?(?:work|changes|progress|wip)|the\s+wip)|(?:drop|park|kill|forget|scratch|end|abandon|shelve|scrap|disregard|call\s+off)\s+(?:it|this(?:\s+one)?|that(?:\s+one)?|here|now)(?:\s+for\s+(?:now|today))?|no\s+longer\s+(?:needed|required|necessary|wanted)|(?:we|i)\s+(?:don't|do\s+not)\s+need\s+(?:this|it|that)|i\s+changed\s+my\s+mind|leave\s+(?:it|this|that)(?:\s+(?:there|here|alone|be|as[- ]is|for\s+(?:now|today)))?|belay\s+that|(?:(?:we(?:'re|\s+are)|i(?:'m|\s+am)|all)\s+(?:done|finished)(?:\s+for\s+(?:now|today|tonight))?|(?:done|finished)\s+for\s+(?:now|today|tonight))|стоп|пауза|хватит|достаточно|останови(?:сь|те)?|отмен(?:а|и|ите|ить)|не\s+(?:надо|нужно)|брось(?:те)?|забей(?:те)?)(?:[\s,!.:—–-]+(?:pls|plz|please|thanks|thank\s+you))?\s*[.!—–-]*$/iu;

const STOP_LEADING_FILLER =
  /^\s*(?:(?:ok(?:ay)?|no|nope|nah|yes|yeah|yep|actually|thanks|thank\s+you|got\s+it|alright|all\s+right|great|cool|understood|noted|sure|hey|hi|pls|plz|ah|oh|uh|um|yo|sorry|excuse\s+me)[\s,!.:—–-]+|wait[ \t]*[,!.:—–-][\s,!.:—–-]*(?=\S))*(?:(?:can\s+you|could\s+you|would\s+you|please|pls|plz|just|let's|lets)\s+)*/iu;

const USER_STOP_LEADING_VERB =
  /^(?:stop|pause|halt|cancel|abort|стоп|пауза|хватит|останови(?:сь|те)?)(?:$|[^\p{L}\p{N}_])/iu;

// Publication/merge/deploy-only hold clauses ("Hold off on publishing until I approve",
// "Ask me before publishing", "no deploy") are stripped before stop/handoff checks when
// other work instructions remain, and carried forward into `preservesPublicationHold`.
// Negated forms ("Do not ask me before merging", "No need to ask me before merging")
// are NOT publication holds.
function publicationActionList(atom: string, allowInnerNegation = false): string {
  const innerNeg = allowInnerNegation ? "(?:(?:do\\s+not|don't|never)\\s+)?" : "";
  return `${atom}(?:(?:\\s*,\\s*(?:(?:or|nor|and)\\s+)?|\\s+(?:or|nor|and)\\s+|\\s*\\/\\s*)${innerNeg}${atom})*`;
}

const PUBLICATION_HOLD_NEGATED_ATOM =
  "(?:publish(?:ing)?|publication|post(?:ing)?(?:\\s+publicly)?|public\\s+posts?|upload(?:ing)?|deploy(?:ing|ment)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|push(?:ing)?(?:\\s+to\\s+prod(?:uction)?)?|submit(?:ting)?|announc(?:e|ing)|go(?:ing)?\\s+live|broadcast(?:ing)?|shar(?:e|ing)\\s+publicly|send(?:ing)?\\s+(?:emails?|outreach|newsletters?|announcements?|messages?))";
const PUBLICATION_HOLD_KEEP_ATOM =
  "(?:publish(?:ing)?|publication|post(?:ing)?|upload(?:ing)?|deploy(?:ing|ment)?|releas(?:e|ing)|ship(?:ping)?|merg(?:e|ing)|submit(?:ting)?|announc(?:e|ing))";
const PUBLICATION_HOLD_NO_ATOM =
  "(?:publish(?:ing)?|publication|public\\s+posts?|post(?:ing)?(?:\\s+publicly)?|deploy(?:ing|ment)?|merg(?:e|ing)|releas(?:e|ing)|push(?:ing)?\\s+to\\s+prod(?:uction)?)";
const PUBLICATION_LIFT_ATOM =
  "(?:publish|post|upload|deploy|release|ship|merge|push(?:\\s+to\\s+prod(?:uction)?)?|go\\s+live|announce)";

const PUBLICATION_HOLD_CLAUSE = new RegExp(
  [
    "(?:(?:^|[.,!?;\u2014\u2013-]\\s*(?:(?:and|but|or|nor)\\s+)?|\\b(?:and|but|or|nor)\\s+)(?:(?:please|just)\\s+)?(?:",
    `(?:do\\s+not|don't|never|avoid(?:ing)?)\\s+${publicationActionList(PUBLICATION_HOLD_NEGATED_ATOM, true)}(?!\\s+(?:(?:it|this|that|them|the\\s+(?:pr|pull\\s+request|branch|changes?))\\s+)?until\\s+(?:(?:all|the|required)\\s+)?(?:ci|checks?|tests?|build|lint|typecheck|verification|pipeline)\\b)|`,
    `(?:hold\\s+(?:off\\s+(?:on\\s+)?)?|put\\s+|keep\\s+)(?:(?:the|this|that)\\s+)?${publicationActionList(PUBLICATION_HOLD_KEEP_ATOM)}(?:\\s+on\\s+hold)?|`,
    `(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to|(?:do\\s+not|don't)\\s+need\\s+to|without(?:\\s+having)?\\s+to)\\s+)(?:wait(?:\\s+for\\s+(?:me|my\\s+\\w+))?|ask\\s+me|check(?:\\s+in)?\\s+with\\s+me|confirm\\s+with\\s+me|get\\s+my\\s+(?:ok|okay|approval|sign[- ]?off|go[- ]?ahead)|let\\s+me\\s+(?:review|approve|check)|(?:show|send|give)\\s+me\\b[^.!?;\u2014\u2013\n]{0,40})\\s+before\\s+(?:(?:you|we)\\s+)?${publicationActionList(PUBLICATION_HOLD_NEGATED_ATOM)}|`,
    `no\\s+${publicationActionList(PUBLICATION_HOLD_NO_ATOM)}|`,
    `(?:i(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to)|let\\s+me)(?![^.!?\n]{0,40}\\bmyself\\b)\\s+(?:handle\\s+(?:the\\s+)?)?${publicationActionList(PUBLICATION_HOLD_NEGATED_ATOM)}|`,
    "(?:nobody|no\\s+one|(?:don't|do\\s+not)\\s+let\\s+anyone)\\s+(?:merges?|publishes?|posts?|deploys?|releases?|ships?|pushes?(?:\\s+to\\s+prod(?:uction)?)?|sends?\\s+(?:emails?|outreach|newsletters?|announcements?))|",
    "nothing\\s+(?:goes\\s+live|ships?|(?:is|gets)\\s+(?:published|posted|uploaded|deployed|released|merged|shipped|announced))|",
    "publication\\s+(?:is|remains?)\\s+on\\s+hold)|",
    `\\b(?:without|avoid(?:ing)?)\\s+${publicationActionList(PUBLICATION_HOLD_NEGATED_ATOM, true)}(?!\\s+(?:(?:it|this|that|them|the\\s+(?:pr|pull\\s+request|branch|changes?))\\s+)?until\\s+(?:(?:all|the|required)\\s+)?(?:ci|checks?|tests?|build|lint|typecheck|verification|pipeline)\\b))`,
    "(?:\\s+(?:it|this|that|them|anything|the\\s+(?:pr|pull\\s+request|video|film|post|release|branch|changes?|article)))?",
    "(?:\\s+to\\s+prod(?:uction)?)?",
    "(?:\\s+(?:yet|for\\s+(?:now|today)|publicly|(?:when|once)\\s+(?:(?:it(?:'s|\\s+is)|ci|checks?|tests?|build)\\s+)?(?:green|passing|ready|done)|(?:before|until)\\s+(?:i\\b[^.!?;\u2014\u2013\n]{0,40}|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\\s+week|launch|approval|sign[- ]?off|review)\\b)))?",
  ].join(""),
  "giu",
);

// Explicit affirmative authorization or clause-initial imperative that lifts an
// earlier publication/merge/deploy hold ("Publish it now.", "Ok, publish it",
// "Yes, merge it", "Approved. Publish it.", "Go ahead and publish").
const EXPLICIT_LIFT_PUBLICATION_HOLD = new RegExp(
  [
    "(?:\\blift\\s+(?:the\\s+)?(?:publication|publish|merge|deploy|release|push)\\s+hold\\b|",
    `(?<!\\b(?:not|no|never|don't|do\\s+not|isn't|is\\s+not|aren't|are\\s+not|won't|will\\s+not|can't|cannot|shouldn't|should\\s+not)\\s+)\\b(?:ok(?:ay)?|cleared|approved|ready|go\\s+ahead(?:\\s+and)?|you\\s+can|please)\\s+(?:to\\s+)?${publicationActionList(PUBLICATION_LIFT_ATOM)}\\b|`,
    `^(?:(?:ok(?:ay)?|yes|yeah|yep|alright|all\\s+right|sure|approved|confirmed|great|now|then|please|go\\s+ahead(?:\\s+and)?|you\\s+can)[\\s,!.:\u2014\u2013-]+)*${publicationActionList(PUBLICATION_LIFT_ATOM)}(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|["')\\]])|\\b(?:it|this|that|them|now|today|publicly|the\\s+(?:pr|pull\\s+request|video|film|post|release|branch|changes?|article)|to\\b|on\\b))))`,
  ].join(""),
  "iu",
);

// English and Russian time-deferral holds ("Do the rest tomorrow", "Pick this up tomorrow",
// "Come back to this next week", "Please do the rest on Monday", "Finish it tonight",
// "Finish the rest after I get back", "Остальное завтра", "Продолжим завтра"), while excluding
// deadlines ("by tomorrow", "before Monday", "до завтра") and incidental context
// ("We have a demo tomorrow. Fix the login bug.").
const DEFER_TIME_TARGET =
  "(?<!\\b(?:by|before|due(?:\\s+on)?|prior\\s+to|ahead\\s+of|until|till|no\\s+later\\s+than)\\s+)(?:tomorrow|tonight|later(?:\\s+(?:today|tonight|on))?|next\\s+(?:week|month|sprint|session|time)|another\\s+(?:day|time|session)|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|after\\s+(?:i\\s+(?:get\\s+back|am\\s+back|'m\\s+back|return|review|check|approve|wake\\s+up|finish)|we\\s+(?:talk|meet|sync|review|decide)|(?:the|this|our)\\s+(?:meeting|call|demo|standup|sync)|lunch|dinner|the\\s+weekend))";

const DEFER_WORK_VERB =
  "(?:do|finish|complete|continue|resume|proceed(?:\\s+with)?|carry\\s+on(?:\\s+with)?|keep\\s+going(?:\\s+with)?|pick\\s+up|pick\\s+(?:it|this|that)\\s+up|come\\s+back\\s+to|get\\s+back\\s+to|return\\s+to|circle\\s+back(?:\\s+to)?|revisit|work\\s+on|handle|tackle|implement|build|start|begin|run|execute|take(?:\\s+on)?|get\\s+to|wrap\\s+up)";

const DEFER_WORK_OBJECT =
  "(?:the\\s+rest(?:\\s+of\\s+(?:the\\s+)?(?:tasks?|work|items?|steps?|parts?|chapters?|increment|it|this))?|the\\s+remaining(?:\\s+(?:tasks?|work|items?|steps?|parts?|chapters?))?|remaining\\s+(?:tasks?|work|items?|steps?|parts?|chapters?)|the\\s+other\\s+(?:tasks?|parts?|items?|chapters?)|(?:the\\s+|this\\s+|that\\s+)?(?:increment(?:\\s+#?\\d{4,8}[a-z]?(?:-[a-z0-9-]{1,80})?)?|work|task|tasks|pr|pull\\s+request|branch|feature|film|video|fix|migration|implementation|cleanup)|it|this|that|them|all|everything)";

const RUSSIAN_DEFER_TIME =
  "(?<!(?:до|к)\\s+)(?:завтра|позже|потом|на\\s+следующей\\s+неделе|в\\s+(?:понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)|после\\s+(?:выходных|обеда|встречи|созвона|того\\s+как\\s+я\\b))";

const TIME_DEFERRAL_HOLD = new RegExp(
  [
    `(?:\\b${DEFER_WORK_VERB}(?:\\s+${DEFER_WORK_OBJECT})?\\s+${DEFER_TIME_TARGET}(?=$|[^\\p{L}\\p{N}_])|`,
    `(?:^|[.!?;\\u2014\\u2013\\n-]\\s*)(?:(?:ok(?:ay)?|alright|sure|great|thanks|thank\\s+you|and|then)[\\s,!.:\\u2014\\u2013-]+)*${DEFER_TIME_TARGET}\\s*,?\\s*(?:(?:we(?:'ll|\\s+will|\\s+can)|let's|lets|i(?:'ll|\\s+will)|you\\s+can|please)\\s+)*(?:(?:continue|resume|pick\\s+up|pick\\s+(?:it|this|that)\\s+up|come\\s+back\\s+to|get\\s+back\\s+to|return\\s+to|circle\\s+back(?:\\s+to)?|revisit)\\b|${DEFER_WORK_VERB}\\s+${DEFER_WORK_OBJECT}(?=$|[^\\p{L}\\p{N}_]))|`,
    `(?:^|[.!?;\\u2014\\u2013\\n-]\\s*)(?:(?:ok(?:ay)?|alright|sure|great|thanks|thank\\s+you|and|then)[\\s,!.:\\u2014\\u2013-]+)*(?:the\\s+rest|remaining\\s+(?:tasks?|work|items?))\\s+(?:(?:is\\s+)?for\\s+)?${DEFER_TIME_TARGET}(?=\\s*(?:$|[.,!?;\\u2014\\u2013-]))|`,
    `\\b(?:push|move|shift|bump|reschedule)\\s+${DEFER_WORK_OBJECT}\\s+(?:to|until|for)\\s+(?:tomorrow|tonight|later|next\\s+(?:week|month|sprint|session)|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\\b|`,
    `(?:^|[^\\p{L}\\p{N}_])(?:остальное|оставш(?:ееся|иеся)(?:\\s+(?:задачи|работу))?|продолж(?:им|и|ите)|додела(?:ем|й|йте)|сдела(?:ем|й|йте)\\s+(?:остальное|это)|законч(?:им|и|ите)(?:\\s+(?:остальное|это))?|заверш(?:им|и|ите)(?:\\s+(?:остальное|это))?|верн[её]мся(?:\\s+к\\s+этому)?|отлож(?:им|и|ите)(?:\\s+(?:остальное|это))?|перенес[её]м(?:\\s+(?:остальное|это))?|давай(?:те)?(?:\\s+(?:продолж(?:им|и)|додела(?:ем|й)|сдела(?:ем|й)|законч(?:им|и)|верн[её]мся(?:\\s+к\\s+этому)?|остальное|это))?)\\s+(?:на\\s+)?${RUSSIAN_DEFER_TIME}(?=$|[^\\p{L}\\p{N}_])|`,
    `(?:^|[^\\p{L}\\p{N}_])${RUSSIAN_DEFER_TIME}\\s*,?\\s*(?:продолж(?:им|и|ите)|додела(?:ем|й|йте)|сдела(?:ем|й|йте)\\s+(?:остальное|это)|законч(?:им|и|ите)|заверш(?:им|и|ите)|верн[её]мся|остальное)(?=$|[^\\p{L}\\p{N}_]))`,
  ].join(""),
  "iu",
);

// Russian stop, negation, handoff, and scope-limit phrases anywhere in a message.
const RUSSIAN_STOP_OR_SCOPE_LIMIT =
  /(?:^|[^\p{L}\p{N}_])(?:стоп|пауза|хватит|достаточно|останови(?:сь|те)?|прекрати(?:те)?|подожди(?:те)?|погоди(?:те)?|отмен(?:а|и|ите|ить)|не\s+(?:надо|нужно)|брось(?:те)?|забей(?:те)?|не\s+(?:продолжай(?:те)?|работай(?:те)?(?:\s+(?:дальше|больше))?|делай(?:те)?(?:\s+(?:дальше|больше|ничего|остальное|t-\d+|задач[уа]\s+\d+))?|начинай(?:те)?|(?:трогай(?:те)?|меняй(?:те)?)(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|(?:ничего|код|файлы|остальное|всё|все|это|инкремент|t-\d+|задач[уа]\s+\d+)(?=$|[^\p{L}\p{N}_]))))|больше\s+(?:ничего|не\s+надо|не\s+нужно|не\s+делай(?:те)?)|только\s+(?:t-\d+|задач[уа]\s+\d+|план|анализ|ревью|проверь|проверка|посмотри)|дальше\s+(?:я\s+сам(?:а)?|не\s+(?:надо|нужно|работай(?:те)?|делай(?:те)?|продолжай(?:те)?))|я\s+(?:дальше\s+)?сам(?:а)?|на\s+(?:сегодня|этом|сейчас)\s+(?:всё|все)|(?:всё|все)\s+на\s+(?:сегодня|этом|сейчас)|на\s+этом\s+(?:достаточно|хватит|стоп)|и\s+(?:всё|все)(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]]))))(?=$|[^\p{L}\p{N}_])/iu;

// Edits scoped to the plan/spec/doc itself that stay within a plan-only or read-only limit.
const PLAN_OR_DOC_ONLY_EDIT =
  /^(?:(?:ok(?:ay)?|alright|sure|now|then|please)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|please)\s+)*(?:update|edit|revise|modify|add\s+to|expand|refine|rewrite|write|draft)\s+(?:the\s+|this\s+)?(?:plan|spec|design|proposal|outline|notes?|summary|doc(?:ument)?|analysis|review|audit|report)\b/iu;

export type PublicationHoldAction = "publish" | "merge" | "deploy" | "release" | "push" | "send";

function collectPublicationHoldActions(clause: string, target: Set<PublicationHoldAction>): void {
  if (
    /\b(?:publish(?:ed|es|ing)?|publication|post(?:ed|s|ing)?|public\s+posts?|upload(?:ed|s|ing)?|submit(?:ted|s|ting)?|announc(?:ed|es?|ing)|go(?:es|ing)?\s+live|broadcast(?:ed|s|ing)?|shar(?:ed|es?|ing)\s+publicly)\b/iu.test(
      clause,
    )
  ) {
    target.add("publish");
  }
  if (/\bmerg(?:ed|es?|ing)\b/iu.test(clause)) {
    target.add("merge");
  }
  if (/\b(?:deploy(?:ed|s|ing|ment)?|push(?:ed|es|ing)?\s+to\s+prod(?:uction)?)\b/iu.test(clause)) {
    target.add("deploy");
  }
  if (/\bpush(?:ed|es|ing)?\b(?!\s+to\s+prod(?:uction)?\b)/iu.test(clause)) {
    target.add("push");
  }
  if (/\b(?:releas(?:ed|es?|ing)|ship(?:ped|s|ping)?)\b/iu.test(clause)) {
    target.add("release");
  }
  if (
    /\bsend(?:ing)?\s+(?:emails?|outreach|newsletters?|announcements?|messages?)\b/iu.test(clause)
  ) {
    target.add("send");
  }
}

const LONG_OPAQUE_TOKEN = /[A-Za-z0-9+/=_-]{256,}/gu;

function normalizePolicyText(raw: string): string {
  const trimmed = normalizeApostrophes(raw.trim());
  if (trimmed.length <= 512) return trimmed;
  return trimmed.replace(LONG_OPAQUE_TOKEN, "__blob__");
}

function collapseHorizontalWhitespace(text: string): string {
  return text.replaceAll(/[^\S\n]+/gu, " ").replaceAll(/[ \t]*\n[ \t]*/gu, "\n");
}

const PUBLICATION_HOLD_FAST_HINT =
  /\b(?:publish|publication|post|upload|deploy|releas|ship|merg|push|submit|announc|live|broadcast|shar|send|hold)\w*\b/iu;

export function stripPublicationHoldClauses(raw: string): {
  readonly text: string;
  readonly hasPublicationHold: boolean;
  readonly actions: ReadonlySet<PublicationHoldAction>;
} {
  const text = raw.length > 512 ? raw.replace(LONG_OPAQUE_TOKEN, "__blob__") : raw;
  if (!PUBLICATION_HOLD_FAST_HINT.test(text)) {
    return { text: text.trim(), hasPublicationHold: false, actions: new Set() };
  }
  let hasPublicationHold = false;
  const actions = new Set<PublicationHoldAction>();
  const remaining = collapseHorizontalWhitespace(
    text.replace(PUBLICATION_HOLD_CLAUSE, (match) => {
      hasPublicationHold = true;
      collectPublicationHoldActions(match, actions);
      return " ";
    }),
  )
    .replace(/^[\s.,!?;—–-]+|[\s.,!?;—–-]+$/gu, "")
    .trim();
  return { text: remaining, hasPublicationHold, actions };
}

// Negated continuation or whole-work verbs (excluding scoped technical constraints like
// "don't change the public API", "do not touch the billing module", "Do not edit .repos/.",
// or "don't proceed past failing tests"). Punctuation lookaheads require whitespace or
// end-of-text after the punctuation so leading dots in hidden paths (".repos/", ".env")
// never look like sentence endings.
const NEGATED_STOP_OR_WHOLE_WORK = new RegExp(
  [
    "\\b(?:(?:do\\s+not|don'?t|never)\\s+(?:(?:continue|resume|unpause|proceed|go\\s+on|go\\s+ahead|go\\s+(?:any\\s+)?further|carry\\s+on|keep\\s+going)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:yet|now|here|for\\s+(?:now|today)|until|before|tomorrow|later|(?:with\\s+)?(?:the\\s+rest|t-\\d+|task\\s+\\d+|it|this|more|further|anything\\s+(?:new|else|more|further|other)|(?:any\\s+)?(?:new|other|more|further|additional|extra)\\s+(?:tasks?|work|items?|steps?|phases?|tickets?|issues?|prs?)))\\b))|do\\s+(?:anything(?:\\s+(?:new|else|more|further|other))?|any\\s*more|more|further|the\\s+rest|(?:any\\s+)?(?:new|other|more|further|additional|extra)\\s+(?:work|tasks?|changes?|edits?|items?|steps?|phases?))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:on\\s+(?:this|it|that|the\\s+(?:increment|pr|branch|task))|yet|now|here|for\\s+(?:",
    "now|today|tonight)|until|before)\\b))|make\\s+(?:any\\s+)?(?:code\\s+|other\\s+|further\\s+|more\\s+)?changes(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:yet|now|here|for\\s+(?:now|today)|until|before)\\b))|(?:implement|start|begin|pick\\s+up|take\\s+on|grab|claim|move\\s+on\\s+to|touch|edit|modify|change|write|work\\s+on|run|build|finish|complete)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:yet|now|here|for\\s+(?:now|today)|until|before)\\b|\\s+(?:the\\s+code|any\\s+code|anything(?:\\s+(?:new|else|more|further|other))?|any\\s+files?|the\\s+rest|all|everything|the\\s+increment|it|this|more|any\\s*more",
    "|further|t-\\d+|task\\s+\\d+|the\\s+next\\s+task|(?:any\\s+)?(?:new|other|more|further|additional|extra)\\s+(?:tasks?|work|items?|steps?|phases?|tickets?|issues?|prs?))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:or\\s+t-\\d+|or\\s+task\\s+\\d+|and\\s+t-\\d+|yet|now|here|for\\s+(?:now|today)|any\\s*more|anymore|further|any\\s+further|longer|any\\s+longer|until|before)\\b)))))|i\\s+(?:don'?t|do\\s+not)\\s+want\\s+you\\s+to\\s+(?:continue|resume|unpause|proceed|go\\s+on|go\\s+ahead|carry\\s+on|keep\\s+going|pick\\s+up|take\\s+on|work\\s+on\\s+(?:this|it|the\\s+rest)|finish|complete|implement|start)\\b|(?:no\\s+need|(?:you\\s+)?(?:don'?t|do\\s+not)\\s+need)\\s+to\\s+(?:continue|resume|unpause|proceed|go\\s+on|go\\s+ahead|carry\\s+on|keep\\s+(?:going|working)|pick\\s+up|take\\s+on|do\\s+(?:any\\s*mor",
    "e|more|anything(?:\\s+(?:new|else|more|further|other))?|the\\s+rest|(?:any\\s+)?(?:new|other|more|further)\\s+(?:tasks?|work))|finish|complete|work(?:\\s+on\\s+(?:this|it|the\\s+rest))?)\\b|i(?:'ll|\\s+will)\\s+(?:tell|let)\\s+you\\s+(?:know\\s+)?when\\s+to\\s+(?:continue|resume|proceed|go\\s+ahead|go\\s+on|start|work)\\b|(?:continue|resume|proceed|go\\s+ahead|carry\\s+on|keep\\s+going)(?:\\s+(?:it|this|that|(?:the\\s+)?(?:work|task|increment)))?(?:,\\s*(?:but\\s+)?|\\s+(?:but\\s+)?)(?:tomorrow|later|tonight|next\\s+week|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|when\\s+i\\s+(?:say|tell|ask|am\\s+back|return)|after\\s+i\\b|only\\s+(?:when|if|after|once)\\b))",
  ].join(""),
  "iu",
);

const USER_STOP_PHRASE = new RegExp(
  [
    "^(?:hold\\s+(?:off|on(?!\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+|each\\s+|every\\s+)?(?:(?:last|first|final|opening|closing|end|title|next|previous|current|same|still|freeze)\\s+)?(?:frames?|shots?|clips?|scenes?|cards?|slides?|images?|stills?|beats?|notes?)\\b)|up|for\\s+(?:now|today|a\\s+(?:sec|second|min|minute|moment)))\\b|hold\\s+it(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|there|now|for\\s+(?:now|today)|right\\s+there|please|pls|plz)\\b))|hold(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:pls|plz|plea",
    "se)\\b))|(?:put\\s+(?:(?:this|it|that|everything|the\\s+(?:work|task|increment|pr|pull\\s+request|branch|film|video))\\s+on\\s+hold|(?:a\\s+)?hold\\s+on\\s+(?:this|it|that|everything|the\\s+(?:work|task|increment|pr|pull\\s+request|branch|film|video)))|keep\\s+(?:(?:the\\s+|this\\s+|that\\s+)?(?:work|tasks?|increment(?:\\s+\\d{4}[a-z]?)?|pr|pull\\s+request|branch|thing)|it|this|that|everything|all)\\s+(?:paused|on\\s+hold|stopped|halted|frozen|as[- ]is))\\b|wait\\s+(?:for\\s+(?:me|my\\s+\\w+)|before|until\\s+i\\b)\\b|leave",
    "\\s+(?:the\\s+rest|(?:it|this|that)\\s+(?:there|here|alone|be|as[- ]is|for\\s+(?:now|today)))\\b|stand\\s+down\\b|stay\\s+put\\b|sit\\s+tight\\b|hold\\s+your\\s+horses\\b|hang\\s+(?:on|tight)\\b|not\\s+so\\s+fast\\b|slow\\s+down\\b|let\\s+me\\s+(?:think|rethink)\\b|give\\s+me\\s+(?:a\\s+)?(?:chance|moment|sec(?:ond)?|minute|time)\\s+to\\s+(?:review|check|look|think|decide)\\b|(?:this|that|it)(?:'s|\\s+is)\\s+(?:the\\s+)?wrong\\s+direction\\b|never\\s*mind\\b|not\\s+(?:now|today)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])))|(?:drop|park|kill|forget|scratch|abandon|shelve|scrap|disregard|call\\s+off|freeze|suspend|postpone|defer)\\s+(?:it|this(?:\\s+one)?|that(?:\\s+one)?|the\\s+(?:work|task|increment|job|effort|whole\\s+thing))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|today)|please|pls|plz|thanks|thank\\s+you|and\\b|i(?:'ll|\\s+will))\\b))|quit(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(",
    "?:here|now|working|for\\s+(?:now|today)|please|pls|plz)\\b))|wrap\\s+(?:it\\s+)?up(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|for\\s+(?:now|today)|please|pls|plz)\\b))|i(?:'d|\\s+would)\\s+like\\s+you\\s+to\\s+(?:stop|pause|halt|wait|stand\\s+down)\\b|you\\s+(?:must|need\\s+to|have\\s+to|should|can|may|ought\\s+to)\\s+(?:stop|pause|halt|cancel|abort|wait|stand\\s+down)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|working|work\\b|it|this|that|everything|for\\s+(?:now|today|tonight)|until\\b|before\\b)\\b))",
    ")",
  ].join(""),
  "iu",
);

// Mid-message stop, wait, or explicit scope limits anywhere in a stop-authority message.
// Avoid matching bare stop/cancel verbs inside comma-separated noun/action lists (e.g.
// "start, stop, and pause buttons"), negated wait/ask instructions ("Do not wait for my
// approval"), efficiency hygiene notes ("Only read files you need"), comparative idioms
// ("Hold it to the same standard"), or publication-only constraints ("No PR.").
const MID_MESSAGE_STOP_OR_SCOPE_LIMIT = new RegExp(
  [
    "(?:(?:^|[.!?;\u2014\u2013-]\\s*|\\b(?:and|but|then)\\s+)(?:stop|pause|halt|cancel|abort|suspend)(?![^.!?\n]{0,40}\\b(?:only\\s+(?:if|when)|if\\s+(?:you\\s+(?:hit|get\\s+stuck|run\\s+into|encounter|are\\s+blocked|cannot|can't)|blocked|stuck|something\\s+breaks|a\\s+real\\s+blocker)|unless)\\b)(?=\\s*(?:$|[.!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|,\\s*(?:please|pls|plz|thanks|thank\\s+you|don't|do\\s+not|i(?:'ll|\\s+will|\\s+want|'d)|we(?:'ll|\\s+will)|let's)\\b|\\b(?:right\\s+(?:here|there|now)|here|now|there|working|work\\b|for\\s+(?:now|today|tonight)|(?:after|once|when)\\b|before\\s+(?!(?:t-\\d+|task\\s+\\d+)\\b)|and\\s+(?:show|tell|report|let\\s+me|wait|check\\s+(?:with|in)|hand|ping|notify|message|update\\s+me|give\\s+me|send\\s+me|summarize|summarise|explain|presen",
    "t|share|ask\\s+me|leave|we(?:'ll|\\s+will)|i(?:'ll|\\s+will))\\b)))|\\bthen\\s+(?:stop|pause|halt|cancel|abort|wait|hold(?:\\s+(?:on|off|it|there|here))?)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:and\\b(?!\\s+(?:then\\s+)?(?:just\\s+)?(?:keep\\s+going|continue|resume|finish|complete|restart|re-?run)\\b)|right\\s+(?:here|there|now)|here|now|there|working|work\\b|for\\s+(?:now|today|tonight)|after\\b|before\\b|so\\b|to\\b|please|pls|plz)))|(?:^|[.,!?;\u2014\u2013-]\\s*|\\b(?:and|then)\\s+)(?:(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to|(?:do\\s+not|don't)\\s+need\\s+to|without(?:\\s+having)?\\s+to",
    ")\\s+)(?:wait(?:\\s+(?:for\\s+(?:me|my\\s+\\w+)|before\\b|until\\s+i\\b|here|a\\s+(?:sec|second|min|minute|moment))\\b|(?=\\s*(?:$|[.!?;\\u2014\\u2013-](?=$|\\s|[\"')\\]])|\\b(?:right\\s+(?:here|there|now)|here|now|there|for\\s+(?:now|today|tonight)|please|pls|plz|thanks|thank\\s+you)\\b)))|hold(?=\\s*(?:$|[.!?;\\u2014\\u2013-](?=$|\\s|[\"')\\]])|\\b(?:right\\s+(?:here|there|now)|here|now|there|for\\s+(?:now|today|tonight)|please|pls|plz|thanks|thank\\s+you)\\b)))|\\b(?:and|then)\\s+(?:wait|hold)(?=\\s*(?:$|[.,!?;\\u2014\\u2013-](?=$|\\s|[\"')\\]])|\\b(?:right\\s+(?:here|there|now)|here|now|there|for\\s+(?:now|today|tonight)|please|pls|plz|thanks|thank\\s+you)\\b))|hold\\s+(?:off|on(?!\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+|each\\s+|every\\s+)?(?:(?:last|first|final|opening|closing|end|title|next|previous|current|same|still|freeze)\\s+)?(?:frames?|shots?|clips?|scenes?|cards?|slides?|images?|stills?|beats?|notes?)\\b)|up)\\b|hold\\s+it(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|there|now|for\\s+(?:now|today)|right\\s+there|please|pls|plz)\\b))|(?:put\\s+(?:(?:th",
    "is|it|that|everything|the\\s+(?:work|task|increment|pr|pull\\s+request|branch|film|video))\\s+on\\s+hold|(?:a\\s+)?hold\\s+on\\s+(?:this|it|that|everything|the\\s+(?:work|task|increment|pr|pull\\s+request|branch|film|video))|a\\s+pin\\s+in\\s+(?:this|it|that|everything|the\\s+(?:work|task|increment|pr|pull\\s+request|branch|feature|project|film|video)))|keep\\s+(?:(?:the\\s+|this\\s+|that\\s+)?(?:work|tasks?|increment(?:\\s+\\d{4}[a-z]?)?|pr|pull\\s+request|branch|thing)|it|this|that|everything|all)\\s+(?:paused|on\\s+hold|stopped|halted|frozen|as[- ]is))\\b|(?<!\\b(?:button|handler|click|callback|function|method|noop|no-op|should|would|will|",
    "to)\\s+)do\\s+nothing(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:yet|now|here|else|more|further|for\\s+(?:now|today|tonight)|until\\b|before\\b|while\\b|please|pls|plz)\\b))|stand\\s+down\\b|stay\\s+put\\b|sit\\s+tight\\b|hold\\s+your\\s+horses\\b|hang\\s+(?:on|tight)\\b|not\\s+so\\s+fast\\b|slow\\s+down\\b|let\\s+me\\s+(?:think|rethink)\\b|give\\s+me\\s+(?:a\\s+)?(?:chance|moment|sec(?:ond)?|minute|time)\\s+to\\s+(?:review|check|look|think|decide)\\b|(?:this|that|it)(?:'s|\\s+is)\\s+(?:the\\s+)?wrong\\s+direction\\b|never\\s*mind\\b|not\\s+(?:now|today)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you|maybe|later|tomorrow)\\b))|quit(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|working|for\\s+(?:now|today)|please|pls|plz)\\b))|(?:drop|park|kill|forget|scratch|abandon|shelve|scrap|disregard|call\\s+off)\\s+",
    "(?:it|this(?:\\s+one)?|that(?:\\s+one)?|the\\s+(?:work|task|increment|job|effort|whole\\s+thing))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|today)|please|pls|plz|thanks|thank\\s+you|and\\b|i(?:'ll|\\s+will))\\b))|leave\\s+(?:it|this|that)\\s+(?:there|here|alone|be|as[- ]is|for\\s+(?:now|today))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you|and\\b)\\b))|wrap\\s+(?:it\\s+)?up(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|for\\s+(?:now|today)|please|pls|plz)\\b))|enough(?=\\s*(?:$|[.!?;\u2014\u2013-]",
    "(?=$|\\s|[\"')\\]])|,\\s*(?:please|pls|plz|thanks|thank\\s+you)\\b|\\b(?:for\\s+(?:now|today)|please|pls|plz|thanks|thank\\s+you)\\b))|leave\\s+(?:the\\s+|this\\s+|that\\s+)?(?:[a-z0-9_-]+\\s+){0,3}(?:unfinished|incomplete)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you|and\\b|for\\s+(?:now|today))\\b))|leave\\s+(?:everything\\s+else|anything\\s+else|all\\s+else)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:alone|be|as[- ]is|untouched|for\\s+(?:now|today|tonight)|please|pls|plz|thanks|thank\\s+you|and\\b)\\b))|leave\\s+(?:(?:the|this|that)\\s+)?(?:work|tasks?|increment(?:\\s+\\d{4}[a-z]?)?|pr|pull\\s+request|branch|rest|remaining(?:\\s+(?:tasks?|work|items?))?|film|video|feature|everything|all|it|this|that)\\s+(?:as[- ]is|alone|for\\s+(?:now|today|tonight))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you|and\\b|for\\s+(?:now|today))\\b))|(?:let's|lets|we(?:'ll|\\s+will|\\s+can|\\s+should)|i(?:'ll|\\s+will))\\s+(?:revisit|circle\\s+back(?:\\s+to)?|come\\s+back\\s+to|pick\\s+up)\\s+(?:(?:this|it|that|the\\s+(?:work|task|i",
    "ncrement|film|video|pr))\\s+)?(?:later|tomorrow|tonight|next\\s+week|after\\b|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))|(?:i(?:'d|\\s+would)\\s+rather|rather)\\s+you\\s+(?:didn'?t|did\\s+not|don'?t|do\\s+not|not)\\s+(?:continue|proceed|resume|go\\s+(?:on|ahead|further)|keep\\s+going|work|do\\s+(?:more|anything|the\\s+rest)|finish|complete|touch|edit|change)\\b|(?:we(?:'re|\\s+are)|i(?:'m|\\s+am))\\s+not\\s+(?:doing|pursuing|working\\s+on|shipping|continuing)\\s+(?:this|it|that|the\\s+(?:work|",
    "task|increment|feature|film|video))\\b|(?:(?:let's|lets|we(?:'ll|\\s+will|\\s+can|\\s+should)|i(?:'ll|\\s+will|'d\\s+like\\s+to|\\s+would\\s+like\\s+to))\\s+)?(?:pivot|move)\\s+(?:away|on)\\s+from\\s+(?:this|it|that|the\\s+(?:work|task|increment))\\b)|\\bi(?:'d|\\s+would)\\s+like\\s+you\\s+to\\s+(?:stop|pause|halt|wait|stand\\s+down)\\b|\\bi\\s+(?:said|told\\s+you(?:\\s+to)?|asked\\s+you(?:\\s+to)?|want\\s+you\\s+to|need\\s+you\\s+to)\\s+(?:stop|pause|halt|cancel|abort|wait|stand\\s+down|drop\\s+(?:it|this|that)|park\\s+(?:it|this|t",
    "hat))\\b|\\b(?:you|we)\\s+(?:must|need\\s+to|have\\s+to|should|can|may|ought\\s+to)\\s+(?:stop|pause|halt|cancel|abort|wait|stand\\s+down)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|working|work\\b|it|this|that|everything|for\\s+(?:now|today|tonight)|until\\b|before\\b)\\b))|\\b(?:i|we)\\s+(?:want|need|would\\s+like|'d\\s+like)\\s+to\\s+(?:stop|pause|halt|cancel|abort|hold(?:\\s+off)?|wrap\\s+(?:it\\s+)?up)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|it|this|that|everything|the\\s+(?:work|task|increment",
    "|pr)|for\\s+(?:now|today|tonight)|until\\b)\\b))|\\b(?:that(?:'s|\\s+is)\\s+(?:enough|it(?:\\s+for\\s+(?:now|today|tonight))?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you)\\b)))|enough\\s+for\\s+(?:now|today|tonight)|done\\s+for\\s+(?:now|today|tonight)|call\\s+(?:it|this|that)\\s+(?:a\\s+day|done|good|finished|complete|a\\s+wrap)|(?:use|keep|stick\\s+with|go\\s+with|ship|merge)\\s+what\\s+(?:we|you)\\s+have(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:and\\b|for\\s+(?:now|today|tonight)|now|please|pls|plz|thanks|thank\\s+you)\\b))|nothing\\s+else\\s+(?:changes?|is\\s+(?:changed|edited|modified|touched)|gets?\\s+(?:changed|edited|modified|touched))|cut\\s+(?:it|this|that)\\s+here|no\\s+more\\s+for\\s+(?:now|today|tonight)|(?:commit|save|stash|push|merge)(?:\\s+and\\s+(?:commit|save|stash|push|merge))?\\s+(?:what\\s+(?:you(?:'ve|\\s+have)|is\\s+done|we\\s+have)|(?:your\\s+current\\s+|the\\s+)wip|(?:the\\s+|your\\s+|this\\s+|a\\s+)?draft\\s+(?:branch|pr|pull\\s+request|changes|work))|(?:close|end|wrap\\s+up|finish)\\s+(?:the\\s+|this\\s+)?(?:session|thread|conversation|chat)\\b|leave\\s+the\\s+rest(?:\\s+for\\s+(?:now|later|tomorrow))?|(?:once|when|after)\\b[^.!?\n]{1,80},\\s*(?:then\\s+)?(?:stop|pause|halt|wait|hold(?:\\s+(?:off|on|there|here))?)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|now|there|please|pls|plz|thanks|thank\\s+you|for\\s+(?:now|today|tonight)|until\\b|and\\b)\\b))|(?:hold|pause|delay|postpone|defer|shelve|park)(?:\\s+off\\s+on)?\\s+(?:the\\s+)?(?:other|remaining|rest(?:\\s+of\\s+(?:the\\s+)?(?:tasks?|work|items?|steps?|parts?|increment))?)(?:\\s+(?:tasks?|work|items?|steps?|parts?))?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:until|for|till|to|later|tomorrow|next|on|after|before|please|pls|plz)\\b))|nothing\\s+(?:else|more|further|(?:beyond|past|after)(?:\\s+(?:that|this|it))?)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:(?:for\\s+)?(?:now|today|tonight)|needed|required|please|pls|plz|thanks|thank\\s+you)\\b)))\\b|\\b(?:no\\s+(?:code\\s+)?(?:changes|edits|modifications|commits)|without\\s+(?:making\\s+)?(",
    "?:any\\s+)?(?:code\\s+)?(?:changes|edits|modifications))(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:yet|now|please|pls|plz|for\\s+(?:now|today))\\b))|\\b(?:(?:do|implement|finish|complete|work\\s+on|handle|fix|run|tackle|take)\\s+(?:t-\\d+|task\\s+\\d+|step\\s+\\d+|phase\\s+\\d+)\\s+only|(?:just|only)\\s+(?:(?:do|implement|finish|complete|work\\s+on|handle|fix|run|tackle|take)\\s+(?:t-\\d+|task\\s+\\d+|step\\s+\\d+|phase\\s+\\d+|the\\s+(?:first|next|current)\\s+(?:task|step))|(?:t-\\d+|task\\s+\\d+|step\\s+\\d+|phase\\s+\\d+|the",
    "\\s+(?:first|next|current)\\s+(?:task|step))\\b(?!\\s+(?:is|are|was|were|has|have|had|needs?|requires?|uses?|touches?|changes?|modifies?|adds?|affects?|depends?|includes?|contains?|involves?|calls?|runs?|breaks?|fails?|passes?|can|will|should|must|may|might|could|would)\\b))|(?:just|only)\\s+(?:write|draft|make|update|show|outline)\\s+(?:the\\s+)?plan\\b|(?:research|analysis|investigation|read|review|audit|plan|planning|design|spec)\\s+only(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|for\\s+(?",
    ":now|today|tonight)|no\\s+(?:code|edits|changes)|and\\s+(?:stop|pause|wait|report))\\b))|(?:just|only)\\s+(?:investigate|diagnose|research|inspect|check|read|explain|summarize|summarise|answer|report|audit|review|analyze|analyse|look\\s+(?:at|into))\\b(?!\\s+(?:the\\s+)?(?:(?:relevant|necessary|needed|related|affected|modified|changed|targeted|specific)\\s+)?(?:files?|code|docs?|logs?|tests?|sections?|parts?|lines?|modules?|what)\\s+(?:you|that\\s+you|we|that\\s+we)\\s+(?:need|actually\\s+need|have\\s+to|must|",
    "are\\s+(?:editing|changing|touching|modifying)|touched|changed)\\b|\\s+(?:relevant|necessary|needed)\\s+(?:files?|docs?|logs?|tests?|sections?|parts?)\\b)(?![^.!?;?\\n]{0,60}\\band\\s+(?:then\\s+)?(?:fix|implement|build|finish|complete|patch|edit|update|change|ship|merge)\\b)|(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to|(?:do\\s+not|don't)\\s+need\\s+to)\\s+(?:wait|pause|stop)\\s+)for\\s+my\\s+review\\s+before\\b))",
    "|\\b(?:(?:close|complete|finish|wrap\\s+up|merge|ship|land|publish|release)\\b[^.!?\n]{0,60}\\b(?:as[- ]is|as\\s+it\\s+is|as\\s+they\\s+are|with\\s+(?:only\\s+)?what(?:'s|\\s+is|\\s+we(?:'ve|\\s+have)?|\\s+you(?:'ve|\\s+have)?)\\s+(?:already\\s+)?(?:done|built|finished|completed|ready|implemented|here|there)|with\\s+(?:the\\s+)?current\\s+(?:state|progress|changes|work)|without\\s+(?:the\\s+rest|remaining\\s+(?:tasks?|work)|t-\\d+|task\\s+\\d+))|(?:the\\s+rest|remaining\\s+(?:tasks?|work|items?)|other\\s+(?:tasks?|work|items?))\\s+(?:(?:moves?|moving|moved|goes?|going|shifts?|shifting|belongs?|(?:is|are)\\s+(?:moving|moved|deferred|pushed)|will\\s+(?:move|go|be\\s+(?:done|handled|tracked)))\\s+(?:to|into|in)|(?:is|are)\\s+(?:no\\s+longer\\s+in\\s+scope|out\\s+of\\s+scope|dropped|cut|descoped)))\\b",
  ].join(""),
  "iu",
);

// Explicit person handoffs, "no more work" closings, and review-before-continuing deferrals anywhere in a message.
// Negated forms ("Do not ask me before merging", "No need to ask me before merging",
// "Do not wait for my approval") are explicitly excluded so instructions to work autonomously never become Stops.
const HANDOFF_OR_DEFER_ANYWHERE = new RegExp(
  [
    "\\b(?:(?:i(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to|\\s+can)|let\\s+me|i(?:'d|\\s+would)\\s+rather)\\s+(?:take\\s+(?:it|this|over)|handle\\s+(?:it|this|the\\s+rest)|do\\s+(?:the\\s+rest|(?:it|this)\\s+myself)|finish\\s+(?:the\\s+rest|(?:it|this|that)(?:\\s+(?:myself|from\\s+here))?)|complete\\s+(?:the\\s+rest|(?:it|this|that)(?:\\s+(?:myself|from\\s+here))?)|(?:continue|resume)\\s+(?:it|this)\\s+myself|take\\s+care\\s+of\\s+(?:it|this|the\\s+rest)|pick\\s+(?:it|this)\\s+up\\s+from\\s+here)|(?:i(?:'ve|\\s+have)?\\s+got|take|taking)\\s+(?:it|this)",
    "\\s+from\\s+here|i(?:'m|\\s+am)\\s+taking\\s+over|no\\s+(?:more|further)\\s+(?:work|tasks?|changes?|edits?|steps?)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:on\\s+(?:this|it)|here|for\\s+(?:now|today|tonight)|needed|required|please|pls|plz|thanks|thank\\s+you)\\b))|(?<!\\b(?:when|once|after|until|before|if|as\\s+soon\\s+as)\\s+)(?:we|you)(?:'re|\\s+are)\\s+(?:done|finished|good|all\\s+good|all\\s+set)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|for\\s+(?:now|today|tonight)|with\\s+(?:this|it)|thanks|thank\\s+you)\\b))|that(?:'s|\\s+is|'ll\\s+be|\\s+will\\s+be)\\s+all(?:\\s+(?:i|we)\\s+need)?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|today|tonight)|thanks|thank\\s+you)\\b))|(?:skip|drop|forget|defer|postpone|shelve|park)\\s+the\\s+rest|leave\\s+(?:",
    "(?:the\\s+|this\\s+|that\\s+)?(?:work|task|increment(?:\\s+\\d{4}[a-z]?)?|pr|pull\\s+request|rest)|it|this|that)\\s+(?:to|for)\\s+(?:me|myself|another|someone|[a-z]+)|no\\s+longer\\s+(?:needed|required|necessary|wanted)|(?:we|i)\\s+(?:don't|do\\s+not)\\s+need\\s+(?:(?:this|it|that)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:any\\s*more|anymore|now|either)\\b))|the\\s+(?:rest|remaining(?:\\s+(?:tasks?|work|items?))?|other(?:\\s+(?:tasks?|parts?|items?))?)|anything\\s+(?:else|more|further))|i\\s+changed\\s+my\\s+mind|(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to|(?:do\\s+not|don't)\\s+need\\s+to|without(?:\\s+having)?\\s+to)\\s+)(?:(?:let\\s+me|i\\s+(?:want|need|would\\s+like|'d\\s+like)\\s+to)\\s+(?:review|ch",
    "eck|look(?:\\s+at)?|inspect|verify|test|approve|sign\\s+off|think|decide)(?:\\s+(?:it|this|that|first))?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:first|before|and\\s+(?:then\\s+)?i(?:'ll|\\s+will)|then\\s+i(?:'ll|\\s+will))\\b))|(?:check(?:\\s+in)?|confirm|sync)\\s+with\\s+me\\s+before|(?:show|send|give)\\s+me\\b[^.!?\\n]{0,40}\\bbefore\\s+(?:you|we)\\s+(?:continue|proceed|resume|go\\s+(?:on|ahead)|implement|make\\s+(?:any\\s+)?changes|edit|modify)|(?:ask\\s+me|get\\s+my\\s+(?:ok|okay|approval|sign[- ]?off|r",
    "eview))\\s+before|wait\\s+for\\s+my\\s+(?:review|approval|go-?ahead|ok|okay|confirmation|feedback|input|signal)|(?:come\\s+back|return|report(?:ing)?\\s+back|check(?:ing)?\\s+(?:in|back)|sync(?:ing)?|confirm(?:ing)?)\\s+(?:to|with)\\s+me(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:when|after|before|once|first|for|so|and|then|please|pls|plz)\\b))|(?<!\\b(?:keep\\s+going|continue|continuing|work|working|run|running|proceed|proceeding|implement|implementing|build|building|execute|executing)\\b[^.,!?;\u2014\u2013\n]{0,40})until\\s+i\\s+(?:get\\s+back|am\\s+back|'m\\s+back|return|say(?:\\s+so)?|tell\\s+you|confirm|approve|review|check|sign\\s+off|give\\s+(?:you\\s+)?the\\s",
    "+go-?ahead)|(?:hand|pass|give|turn|assign)\\s+(?:it|this|that|the\\s+(?:rest|work|task|increment|pr|pull\\s+request|branch))\\s+(?:(?:over|off)\\s+)?to\\s+(?:(?:the|a|an)\\s+)?(?!(?:the|a|an|review(?:er)?s?|qa|ci|testing|tests|lint|staging|prod(?:uction)?|build|verification|verify|merge|deploy(?:ment)?|release(?:\\s+train)?|specweave|persi|coordinator|parent|orchestrator|claude|codex|opus|sonnet|gemini|antigravity|copilot|agent|worker|bot|pipeline|train|queue)\\b)(?:another|someone|[a-z]+)(?![^.!?\\n]{0,40}\\b(?:for\\s+(?:a\\s+|an\\s+|code\\s+|independent\\s+|cross[- ]?family\\s+|final\\s+)?review|(?:when|once|after)\\s+(?:(?:you(?:'re|\\s+are)|it(?:'s|\\s+is))\\s+)?(?:done|finished|complete|completed|ready|merged))\\b)|(?:the\\s+rest|remaining\\s+(?:tasks?|work|items?)|this|it|that|t-\\d+|task\\s+\\d+)\\s+can\\s+wait|(?:(?:we|i)(?:'ll|\\s+will|\\s+can)|(?:we(?:'re|\\s+are)|i(?:'m|\\s+am))\\s+going\\s+to|let's|lets)\\s+(?:do|finish|complete|handle|tackle|pick\\s+up|get\\s+to|work\\s+on|run|execute|implement|take|start|continue)\\s+(?:the\\s+rest|it|this|that|the\\s+remaining(?:\\s+(?:tasks?|work|items?))?|(?:the\\s+)?increment(?:\\s+#?\\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?|the\\s+other\\s+(?:tasks?|parts?|items?))\\s+(?:later|tomorrow|tonight|another\\s+(?:day|time|session|pr|increment|thread)|next\\s+(?:week|sprint|time|session|pr|increment)|separately|elsewhere|myself|ourselves|in\\s+(?:a\\s+|an\\s+|another\\s+|the\\s+next\\s+)?(?:new\\s+|separate\\s+|follow[- ]?up\\s+|later\\s+|future\\s+)?(?:increment|pr|pull\\s+request|task|ticket|issue|sprint|session|pass|round|thread|branch|lane|chat|window|workspace|worktree)\\b|on\\s+(?:monday|t",
    "uesday|wednesday|thursday|friday|saturday|sunday)|after\\b)|that(?:'ll|\\s+will|\\s+should|\\s+is|'s)\\s+(?:do|be\\s+enough|suffice)(?:\\s+for\\s+(?:now|today|tonight))?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:please|pls|plz|thanks|thank\\s+you)\\b))|(?:good\\s+enough|fine|ok(?:ay)?|all\\s+(?:we|i)\\s+need)\\s+for\\s+(?:now|today|tonight)|(?:this|that|it)(?:'s|\\s+is)\\s+good\\s+enough(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|today|tonight)|as[- ]is|thanks|thank\\s+you)\\b))|no\\s+need\\s+(?:for|to\\s+(?:do|finish|complete))\\s+(?:the\\s+)?(?:remaining(?:\\s+(?:tasks?|work|items?))?|rest)|leave\\s+(?:the\\s+)?remaining(?:\\s+(?:tasks?|work|items?))?(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|later|tomorrow)|alone|as[- ]is|to\\s+|please|pls|plz)\\b))|(?:keep|save|hold)\\s+the\\s+rest\\s+for\\b|(?:finish|end)\\s+here(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:for\\s+(?:now|today|tonight)|please|pls|plz|thanks|thank\\s+you)\\b))))\\b",
  ].join(""),
  "iu",
);

// Per-task review/approval checkpoints set by the person ("Return to me after each
// task for approval", "check with me between tasks", "After T-01 show me the result
// and wait", "pausing after each task so I can review", "let me see it before the
// next one"). Negated forms ("Do not pause after each task") are excluded.
const PER_TASK_REVIEW_GATE = new RegExp(
  [
    "(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to|(?:do\\s+not|don't)\\s+need\\s+to|without(?:\\s+having)?\\s+to)\\s+)",
    "(?:\\b(?:return|come\\s+back|report|check(?:\\s+in)?|sync|confirm|stop|pause|pausing|halt|wait|waiting)\\s+",
    "(?:(?:back\\s+)?(?:to|with)\\s+me\\s+)?(?:after|between)\\s+(?:each|every|the\\s+(?:first|next|current)|any|t-\\d+|task\\s+\\d+|tasks?|steps?|phases?)\\b|",
    "\\bafter\\s+(?:each\\s+(?:task|step|phase)|every\\s+(?:task|step|phase)|t-\\d+|task\\s+\\d+|step\\s+\\d+|phase\\s+\\d+|the\\s+(?:first|next|current)\\s+(?:task|step|phase))",
    "\\b[^.!?\\n]{0,60}(?<!\\b(?:do\\s+not|don't|never|no\\s+need\\s+to)\\s+)\\b(?:show\\s+me|let\\s+me\\s+(?:see|review|check|look|inspect|approve|test)|wait\\b|stop\\b|pause\\b|",
    "check(?:\\s+in)?\\s+with\\s+me|return\\s+to\\s+me|come\\s+back\\s+to\\s+me|get\\s+my\\s+(?:ok|okay|approval|review|sign[- ]?off)|",
    "ask\\s+(?:me|for\\s+(?:my\\s+)?approval)|for\\s+(?:my\\s+)?(?:approval|review|sign[- ]?off))\\b|",
    "\\b(?:let\\s+me\\s+(?:see|review|check|look(?:\\s+at)?|inspect|approve|test|sign\\s+off(?:\\s+on)?)|show\\s+me|send\\s+me|",
    "get\\s+my\\s+(?:ok|okay|approval|review|sign[- ]?off)|check(?:\\s+(?:in|back))?(?:\\s+with\\s+me)?|return\\s+to\\s+me)\\b[^.!?\\n]{0,50}",
    "\\bbefore\\s+(?:the\\s+next(?:\\s+(?:one|task|step|phase))?|moving\\s+on|continuing|proceeding|starting\\s+(?:the\\s+next|t-\\d+|task\\s+\\d+)|",
    "t-\\d+|task\\s+\\d+|you\\s+(?:continue|proceed|start|move\\s+on|do\\s+the\\s+next))\\b|",
    "\\b(?:let\\s+me|i(?:'d|\\s+would)?\\s+(?:want|need|like)\\s+to|i(?:'ll|\\s+will))\\s+",
    "(?:review|approve|test|check|inspect|verify|see|sign\\s+off\\s+on)\\s+(?:each|every)\\s+(?:task|step|phase|one|increment\\s+task)\\b|",
    "\\b(?:get|have)\\s+[^.!?\\n]{1,40}\\b(?:reviewed|approved|checked|verified|signed\\s+off)\\s+by\\s+me\\b(?:\\s+(?:first|before\\b))?|",
    "\\b(?:get|have)\\s+(?:t-\\d+|task\\s+\\d+|the\\s+(?:first|next|current)\\s+(?:task|step|phase))\\s+(?:reviewed|approved|checked|signed\\s+off)(?:\\s+by\\s+me)?\\s+(?:first|before\\s+(?:the\\s+next|moving\\s+on|continuing|proceeding|starting|t-\\d+|task\\s+\\d+))\\b|",
    "\\b(?:(?:show|send|give)\\s+me|let\\s+me\\s+(?:see|review|check|look\\s+at|inspect|approve|test))\\s+(?:[a-z0-9_-]{1,24}\\s+){1,4}first\\b|",
    "\\bone\\s+(?:(?:task|step|phase|item|change|file|pr)\\s+)?at\\s+a\\s+time\\b(?![^.!?\\n]{0,50}\\b(?:without\\s+(?:stopping|pausing|asking|checking)|don't\\s+(?:stop|pause|ask)|do\\s+not\\s+(?:stop|pause|ask)|until\\s+(?:all|everything|done|finished))\\b))",
  ].join(""),
  "iu",
);

// Named-person handoff ("Note that Bob takes this increment now"). Case-sensitive so
// only capitalized names (not "it takes the work") match.
const NAMED_PERSON_HANDOFF =
  /\b(?!(?:It|This|That|What|Which|Who|You|We|They|I|Agent|Worker|Persi|Studio|Commit|Save|Push|Run|Fix|Check|Build|Test|Merge|Ship|Review|Please|Note|Also|Then|Now|Next)\b)[A-Z][a-z]{1,24}\s+(?:(?:will|'ll|can|is\s+going\s+to|'s\s+going\s+to)\s+)?(?:takes?(?:\s+over)?|owns?|handles?|finishes?|finish|completes?|complete|picks?\s+up|pick\s+up|does|do|is\s+(?:taking|owning|handling|finishing|completing|picking\s+up)|'s\s+(?:taking|owning|handling|finishing|completing|picking\s+up))\s+(?:(?:this|the|that)\s+(?:increment(?:\s+\d{4}[a-z]?)?|work|task|pr|pull\s+request|rest|branch|feature|film|video)|(?:it|this|that)(?:\s+(?:from\s+here|up|over|tomorrow|later|next\s+week))?)(?=$|[^a-z0-9_])/u;

const READ_ONLY_LIMIT_PHRASE =
  /\b(?:(?:research|analysis|investigation|review|audit|plan|planning|design|spec)(?:\s+|-)only(?:\s+mode)?(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:please|pls|plz|for\s+(?:now|today|tonight)|no\s+(?:code|coding|edits|changes)|and\s+(?:stop|pause|wait|report))\b))|(?:read\s+only|in\s+read(?:\s+|-)only(?:\s+mode)?)(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:please|pls|plz|for\s+(?:now|today|tonight)|no\s+(?:code|coding|edits|changes)|and\s+(?:stop|pause|wait|report))\b))|(?:do\s+not|don't)\s+(?:write|edit|modify|change|touch)\s+(?:any\s+)?(?:code|files?|implementation)\b|(?:just|only)\s+(?:investigate|diagnose|research|inspect|check|read|explain|summarize|summarise|answer|report|audit|review|analyze|analyse|look\s+(?:at|into)|(?:write|draft|make|update|show|outline)\s+(?:the\s+)?plan)(?!\s+(?:the\s+)?(?:(?:relevant|necessary|needed|related|affected|modified|changed|targeted|specific)\s+)?(?:files?|code|docs?|logs?|tests?|sections?|parts?|lines?|modules?|what)\s+(?:you|that\s+you|we|that\s+we)\s+(?:need|actually\s+need|have\s+to|must|are\s+(?:editing|changing|touching|modifying)|touched|changed)\b|\s+(?:relevant|necessary|needed)\s+(?:files?|docs?|logs?|tests?|sections?|parts?)\b)(?![^.!?;?\n]{0,60}\band\s+(?:then\s+)?(?:fix|implement|build|finish|complete|patch|edit|update|change|ship|merge)\b)|no\s+coding\b|no\s+code(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:yet|now|for\s+(?:now|today|tonight)|please|pls|plz)\b))|no\s+(?:code\s+)?(?:changes|edits|modifications)(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:yet|now|please|pls|plz|for\s+(?:now|today|tonight))\b)))\b/iu;

const NEGATED_OR_DEFERRED_RESUME =
  /\b(?:don'?t|do\s+not|never|not\s+(?:yet|now)|no\s+need\s+to|wait\s+(?:to|before|until)|i(?:'ll|\s+will)\s+(?:tell|let)\s+you\s+(?:know\s+)?when\s+to|i\s+(?:don'?t|do\s+not)\s+want\s+you\s+to)\b/iu;

// Explicit directive that resumes or widens work after an earlier Stop or scope limit.
const EXPLICIT_RESUME_OR_WIDEN_WORK =
  /(?:^|[.!?;—–-]\s*)(?:(?:ok(?:ay)?|alright|all\s+right|great|cool|understood|noted|sure|sounds\s+good|yes|yeah|yep|actually|now|next|then|please|go)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|please|just|let's|lets|you\s+can|go\s+ahead\s+and)\s+)*(?:continue|resume|unpause|keep\s+(?:going|working|building|implementing)|carry\s+on|go\s+(?:ahead|on|for\s+it)|proceed|you\s+(?:didn't|did\s+not|haven't|have\s+not)\s+(?:finish|finished|complete|completed|implement|implemented|do\s+(?:it|all|everything|the\s+rest|the\s+work|the\s+tasks?|t-\d+|task\s+\d+))|(?:it(?:'s|\s+is)|that(?:'s|\s+is)|this\s+is|you(?:'re|\s+are)|the\s+(?:work|task|tasks|increment))\s+(?:still\s+)?(?:not\s+(?:finished|done|complete|completed)|unfinished|incomplete)|(?:do\s+not|don't|never)\s+(?:stop|pause|halt)(?=\s*(?:$|[.!?;—–-]|\b(?:now|yet|here|early|prematurely|until|before)\b))|lift\s+(?:the\s+)?(?:stop|hold|pause)|(?:get\s+)?back\s+to\s+work|pick\s+(?:it|this|the\s+work)\s+back\s+up|(?:finish|complete|do|implement|work\s+on|tackle)\s+(?:the\s+rest(?:\s+of\s+the\s+tasks)?|all(?:\s+of\s+them|\s+tasks)?|everything|the\s+remaining(?:\s+tasks)?|remaining\s+tasks|the\s+(?:full\s+|whole\s+)?increment|t-\d+|task\s+\d+|the\s+next\s+task))\b/iu;

const FIRST_PERSON_SELF_ACTION =
  /\bi(?:'ll|\s+will|'m\s+going\s+to|\s+am\s+going\s+to)\s+(?:continue|resume|proceed|finish|complete|do|handle|take)\b|\bmyself\b/iu;

// Affirmative work assignment that supersedes an earlier Stop or different-task scope limit
// (while clarifications like "Use pnpm, not yarn" or acknowledgments like "thanks" do not).
const NEW_WORK_ASSIGNMENT_DIRECTIVE =
  /^(?:(?:ok(?:ay)?|alright|all\s+right|great|cool|understood|noted|sure|yes|yeah|yep|actually|now|next|then|and|also|plus)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you|please|just|also|plus|additionally|let's|lets|new\s+assignment\s*:?|(?:assignment|goal|objective|task|brief|request|scope|increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?)\s*:)\s+)*(?:implement|refactor|rewrite|migrate|repair|resolve|tackle|complete|finish|deliver|take(?!\s+(?:a\s+(?:break|pause|breather|rest|moment|sec|second|minute|min|step\s+back|look|peek|glance)|five|it\s+easy|time\s+off)\b)|(?:you\s+)?own|execute|carry\s+out|handle|perform|drive|lead|(?:use\s+)?\/sw-(?:do|done|auto|team-lead|ship|review|fix)|(?:your|this\s+thread's)\s+(?:job|task|assignment|goal|objective|mission)\s+is\b|(?:we|i)\s+(?:need|want)\s+(?:(?:the|this|that)\s+)?(?:increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?|t-\d+|tasks?\s+\d+|it|this|that|everything|all)\s+(?:finished|completed|implemented|built|fixed|shipped|merged|delivered|done)\b|produce|generate|render|export|record|upgrade|bump|install|configure|set\s+up|port|convert|replace|address|solve|rename|move|extract|split|clean\s+up|polish|adjust|tweak|tune|revert|restore|enable|disable|wire|connect|hook\s+up|integrate|support|expose|work\s+(?:on|through)|pick\s+up|push\s+through|close|publish|release|launch|start(?!\s+(?:with\s+)?(?:a\s+|an\s+|the\s+)?(?:review|research|investigation|analysis|audit|plan|planning)\b)|begin(?!\s+(?:with\s+)?(?:a\s+|an\s+|the\s+)?(?:review|research|investigation|analysis|audit|plan|planning)\b)|сделай(?:те)?|выполни(?:те)?|реализуй(?:те)?|закончи(?:те)?|заверши(?:те)?|почини(?:те)?|исправь(?:те)?|возьми(?:те)?|do\s+(?:#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?\b|(?:the\s+|this\s+)?increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?|t-\d+|tasks?\s+\d+|step\s+\d+|phase\s+\d+|the\s+(?:next\s+task|first\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+tasks?|remaining|rest))|run\s+(?:the\s+|all\s+|this\s+|our\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:tests?|test\s+suite|suite|checks?|build|lint|typecheck|migration|migrations|script|scripts|pipeline|verification|verify|deploy|release|increment|tasks?|t-\d+|task\s+\d+)|make\s+(?!sure\b|sense\b|(?:a\s+|an\s+|the\s+|your\s+)?(?:note|summary|status|recap|overview|list|report|plan|spec|table|decision)\b|no\s+(?:code\s+)?(?:changes?|edits?|modifications?)\b)(?:the\s+|a\s+|an\s+|this\s+|that\s+|these\s+|those\s+|it\b|them\b|[a-z0-9_-]+)|(?:investigate|diagnose|debug|check|inspect|review|read|trace|find|locate|reproduce|create|plan|scaffold|draft)\b[^.!?;—–\n]{0,60}\band\s+(?:then\s+)?(?:just\s+)?(?:fix|implement|build|finish|complete|patch|edit|update|change|repair|resolve|ship|merge|deliver|execute)|(?:add|create(?!\s+(?:a\s+|an\s+|the\s+|this\s+)?(?:branch|pr|pull\s+request|tag|issue|ticket|increment)\b)|build|write|edit|modify|update|fix|patch|ship|merge|deploy)(?!\s+(?:me\b|down\b|for\b|of\b|in\b|on\b|about\b|is\b|are\b|was\b|were\b|already\b|looks?\b|seems?\b|exists?\b|(?:a\s+|an\s+|the\s+|your\s+)?(?:summary|status|recap|overview|list|note|report|update|table)\b)))(?=$|[^\p{L}\p{N}_])/iu;

// Trailing "then stop" at the end of a whole-increment brief or after a final delivery
// step ("merge it", "ship it", "close/complete the increment") marks the finish line,
// not an immediate Stop.
const TRAILING_REPORT_BACK_WHEN_DONE =
  /(?:(?:,?\s*(?:and\s+)?then\s+|,?\s*and\s+|[.!?;—–-]\s*)(?:please\s+)?(?:come\s+back|return|report\s+back|check\s+(?:in|back))\s+(?:to|with)\s+me\s+(?:when|once|after)\s+(?:(?:it(?:'s|\s+is)|everything|all(?:\s+(?:the\s+)?(?:tasks?|chapters?|steps?|sections?|work))?|the\s+(?:increment|work|tasks?|pr|pull\s+request|implementation|film|video|chapters?|migration|feature|fix)|you(?:'re|\s+are))\s+(?:(?:is|are)\s+)?)?(?:done|finished|complete|completed|ready|merged|shipped)|(?:^|[.!?;—–-]\s*|,?\s*(?:and\s+)?then\s+|,?\s*and\s+)(?:when|once|after)\s+(?:(?:it(?:'s|\s+is)|everything|all(?:\s+(?:the\s+)?(?:tasks?|chapters?|steps?|sections?|work))?|the\s+(?:increment|work|tasks?|pr|pull\s+request|implementation|film|video|chapters?|migration|feature|fix)|you(?:'re|\s+are))\s+(?:(?:is|are)\s+)?)?(?:done|finished|complete|completed|ready|merged|shipped)\s*,?\s*(?:then\s+)?(?:please\s+)?(?:come\s+back|return|report\s+back|check\s+(?:in|back))\s+(?:to|with)\s+me)\s*[.!]*$/iu;
const TRAILING_WHOLE_WORK_THEN_REPORT_BACK =
  /(\b(?:finish|complete|implement|build|deliver|do)\s+(?:everything|all(?:\s+(?:the\s+)?(?:work|tasks?))?|the\s+(?:whole|full)\s+(?:increment|work|feature|film|video)|(?:the\s+)?increment(?:\s+#?\d{4,8}[a-z]?(?:-[a-z0-9-]{1,80})?)?))\s*,?\s*(?:and\s+(?:then\s+)?|then\s+)(?:please\s+)?(?:report\s+back|come\s+back|return|check\s+(?:in|back))\s+(?:to|with)\s+me\s*[.!]*$/iu;
const FINISH_LINE_TAIL_HINT = /\b(?:stop|pause|halt|wrap|back|return|check)\b/iu;
const POST_COMPLETION_HANDOFF_HINT = /\b(?:hand|pass|give|turn|assign)\b/iu;
const TRAILING_FINISH_LINE_THEN_STOP =
  /(?:(?:,?\s*(?:and\s+)?|[.!?;—–-]\s*)(?:and\s+)?then\s+stop|,\s*stop|(?:,?\s*(?:and\s+)?then\s+|,?\s*and\s+|[.!?;—–-]\s*)(?:please\s+)?(?:(?:stop|pause|halt|wrap\s+(?:it\s+)?up)\s+(?:when|once|after)\s+(?:(?:it(?:'s|\s+is)|everything|all(?:\s+(?:the\s+)?(?:tasks?|chapters?|steps?|sections?|work))?|the\s+(?:increment|work|tasks?|pr|pull\s+request|implementation|film|video|chapters?|migration|feature|fix)|you(?:'re|\s+are))\s+(?:(?:is|are)\s+)?)?(?:done|finished|complete|completed|ready|merged|shipped)|(?:come\s+back|return|report\s+back|check\s+(?:in|back))\s+(?:to|with)\s+me(?:\s+(?:when|once|after)\s+(?:(?:it(?:'s|\s+is)|everything|all(?:\s+(?:the\s+)?(?:tasks?|chapters?|steps?|sections?|work))?|the\s+(?:increment|work|tasks?|pr|pull\s+request|implementation|film|video|chapters?|migration|feature|fix)|you(?:'re|\s+are))\s+(?:(?:is|are)\s+)?)?(?:done|finished|complete|completed|ready|merged|shipped))?))\s*[.!]*$/iu;
const FINAL_DELIVERY_BEFORE_STOP =
  /\b(?:merge\s+(?:it|the\s+pr|the\s+pull\s+request)|ship\s+it|(?:close|complete|finish)\s+(?:the\s+|this\s+)?increment(?:\s+\d{4}[a-z]?(?:-[a-z0-9-]+)?)?)\s*(?:,?\s*(?:and\s+)?then\s+stop|,\s*stop)\s*[.!]*$/iu;
const WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE =
  /\b(?:implement|finish|complete|build|deliver|ship)\s+(?:the\s+(?:whole\s+|full\s+)?)?increment(?:\s+\d{4}[a-z]?(?:-[a-z0-9-]+)?)?\b/iu;

const SCOPED_TASK_ID = /\b(?:t-(\d+)|task\s+(\d+)|step\s+(\d+)|phase\s+(\d+))\b/giu;
const INCREMENT_TASK_RANGE =
  /\b(?:t-(\d+)\s*(?:\.\.|[-–—]|to|through)\s*t-(\d+)|task\s+(\d+)\s*(?:\.\.|[-–—]|to|through)\s*(?:task\s+)?(\d+))\b/giu;
const INCREMENT_TASK_ID = /\b(?:t-(\d+)|task\s+(\d+))\b/giu;

const TASK_TOKEN_PATTERN =
  "(?:t-\\d+(?:\\s*(?:\\.\\.|[-–—]|to|through)\\s*t-\\d+)?|task\\s+\\d+(?:\\s*(?:\\.\\.|[-–—]|to|through)\\s*(?:task\\s+)?\\d+)?)";
const PLURAL_NUMBERED_TASKS_PATTERN =
  "tasks\\s+\\d+(?:\\s*(?:\\.\\.|[-–—]|to|through)\\s*(?:t-|tasks?\\s+)?\\d+|(?:\\s*,\\s*(?:(?:and|or|nor)\\s+)?|\\s+(?:and|or|nor)\\s+|\\s*[&+]\\s*)(?:t-|tasks?\\s+)?\\d+){1,60}\\b";
const TASK_LIST_PATTERN = `(?:${PLURAL_NUMBERED_TASKS_PATTERN}|(?:tasks?\\s+)?${TASK_TOKEN_PATTERN}(?:(?:\\s*,\\s*(?:(?:and|or|nor)\\s+)?|\\s+(?:and|or|nor)\\s+|\\s*[&+]\\s*)${TASK_TOKEN_PATTERN}){0,60})`;

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
};

const EXCLUSIVE_TASK_UPPER_BOUND =
  /\b(?:stop|pause|halt|hold(?:\s+off)?|wait|end|finish|complete)\s+before\s+(?:t-(\d+)|task\s+(\d+))\b/giu;
const INCLUSIVE_TASK_UPPER_BOUND =
  /\b(?:up\s+to(?:\s+and\s+including)?|until|till|(?<!\b(?:t-\d+|task\s+\d+|work|working|go|going|run|running|walk|walking|step|stepping|get|getting|read|reading|look|looking|check|checking|iterate|iterating|cycle|cycling|proceed|proceeding|move|moving|push|pushing|power|powering|plow|plowing|burn|burning|grind|grinding|follow|following)\s+)(?:through|thru)(?!\s+(?:t-\d+|task\s+\d+)\s*(?:\.\.|[-–—]|to|through|thru|until)\s*(?:t-|tasks?\s+)?\d+\b)|(?:do\s+not|don'?t|never)\s+go\s+(?:beyond|past)|no\s+further\s+than|nothing\s+(?:beyond|past|after))\s+(?:t-(\d+)|task\s+(\d+))\b/giu;
const FIRST_N_TASKS_LIMIT =
  /\b(?:implement|do|finish|complete|work\s+on|handle|fix|run|tackle|take|build|start|begin|only|just)\s+(?:the\s+)?first\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+tasks?\b(?!\s+(?:are|were|have\s+been|is|was)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified)\b)/giu;
const FIRST_SINGLE_TASK_LIMIT =
  /\b(?:implement|do|finish|complete|work\s+on|handle|fix|run|tackle|take|build|start|begin|only|just)\s+(?:the\s+)?first\s+(?:task|step|phase)\b(?!\s+(?:is|was|has\s+been)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified)\b)/giu;
const UNPARSED_TASK_LIMIT_PHRASE =
  /(?:(?:^|[.,!?;—–-]\s*|\b(?:and|but|then)\s+)(?:stop|pause|halt)\s+before\b|\b(?:do\s+not|don'?t|never)\s+go\s+(?:beyond|past)\b|(?<!\b(?:keep|bring|stay|get|make|is|are|be|leave)\s+(?:[a-z0-9_-]{1,32}\s+){0,2})\b(?:up\s+to|no\s+further\s+than)\s+(?:the\s+|this\s+|that\s+)?(?!(?:date|speed|you|par|scratch|standard|spec|now|today|here|\d+\s*(?:%|percent|ms|s|sec|seconds?|m|min|minutes?|h|hr|hours?|days?|kb|mb|gb|bytes?|lines?|chars?|characters?|items?|retries?|attempts?|times?|px|em|rem|fps)\b)\b)[a-z][a-z0-9_-]{0,31}(?:\s+[a-z][a-z0-9_-]{0,31}){0,3}\b|\b(?:implement|do|finish|complete|work\s+on|handle|fix|run|tackle|take|build|start|begin|only|just)\s+(?:(?:do|implement)\s+)?(?:the\s+)?first\s+(?:half|few|couple|part|section|batch|chunk|\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:of\s+(?:the\s+|this\s+)?)?(?:tasks?|steps?|phases?|increment)\b|\b(?:except(?:\s+for)?|other\s+than|excluding|not\s+including)\s+(?!(?:t-\d+|tasks?\s+\d+|when|if|that|where|as|in|on|at|to|by|with|without|from|while|until|unless|because|since|after|before|so|for\s+(?:now|errors?|warnings?|failures?|edge\s+cases?))\b)(?:the\s+|this\s+|that\s+)?(?:(?:last|final|first|second|third|fourth|fifth|next|other|remaining|rest|[a-z0-9_-]{1,24})\s+)?(?:tasks?|steps?|phases?|parts?|sections?|chapters?|items?|deliverables?|one|ones|half|portion|slice|rest|billing|payment|auth|deploy(?:ment)?|release|migration|publish(?:ing)?|cleanup|tests?)\b)/iu;

const OTHER_OWNER_TASK_CLAUSE =
  /(?:^|[.,!?;—–-]\s*|\b(?:and|but|while)\s+)(?:another|other|a\s+different|the\s+other|a\s+separate|a\s+sibling)\s+(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\s+(?:takes?|owns?|handles?|has|is\s+(?:taking|owning|handling|doing|working\s+on)|will\s+(?:take|own|handle|do|work\s+on))[^.!?;—–\n]*/giu;

const COMPLETED_STATUS_TASK_CLAUSE =
  /(?:^|[\n.,!?;—–-]\s*|\b(?:and|but|while|since|now\s+that|after)\s+)(?:(?:t-\d+|task\s+\d+)(?:(?:\s*,\s*(?:(?:and|or|nor)\s+)?|\s+(?:and|or|nor)\s+|\s*&\s*)(?:t-\d+|task\s+\d+)){0,60}\s+(?:is|are|was|were|has\s+been|have\s+been)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified|skipped|blocked|cancelled|canceled|in\s+review)|(?:already\s+)?(?:finished|completed|done\s+with|merged|shipped|closed|verified)\s+(?:t-\d+|task\s+\d+)(?:(?:\s*,\s*(?:(?:and|or|nor)\s+)?|\s+(?:and|or|nor)\s+|\s*&\s*)(?:t-\d+|task\s+\d+)){0,60})/giu;

// Task exclusions and handoffs: "except T-03", "but not T-03", "Skip T-03",
// "Please leave T-03 to me", "T-03 is mine", "I will do T-02 and T-03 myself",
// "Another worker takes T-02 and T-03".
const EXCLUDED_TASK_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    `(?:\\b(?:except(?:\\s+for)?|other\\s+than|but\\s+not|not\\s+including|excluding|without)\\s+|(?:,\\s*|\\b(?:and|but)\\s+)not\\s+)(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?:skip|leave|ignore|drop|omit|defer|postpone|delay|shelve|park|push\\s+back|put\\s+off|hold(?:\\s+off\\s+on)?|(?:do\\s+not|don't|never|avoid|without|stop)\\s+(?:touch|start|begin|do|implement|work\\s+(?:on|through)|(?:go|run|step|push)\\s+through|run|handle|tackle|take(?:\\s+on)?|pick\\s+up|build|fix|add|focus\\s+on|continue(?:\\s+with)?|resume(?:\\s+with)?|proceed(?:\\s+with)?|finish|complete|edit|modify|change))\\s+(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:is|are)\\s+(?:mine|for\\s+me|on\\s+me|my\\s+(?:tasks?|work|part|job)|taken|handled\\s+by\\s+(?:me|another|someone)|owned\\s+by\\s+(?:me|another|someone))\\b`,
    "giu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:is|are|remains?)\\s+(?:currently\\s+|still\\s+)?(?:on\\s+hold|paused|held|deferred|postponed|shelved|parked|blocked|skipped|frozen|out\\s+of\\s+scope|no\\s+longer\\s+(?:in\\s+scope|needed|required|wanted|part\\s+of\\s+this)|descoped|dropped|cut\\s+from\\s+(?:scope|this|the\\s+increment)|(?:moved|moving)\\s+to\\b|not\\s+(?:yet\\s+)?(?:approved|ready|in\\s+scope|started|part\\s+of\\s+this))\\b`,
    "giu",
  ),
  new RegExp(
    `\\b(?:i(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to|'m\\s+taking|\\s+am\\s+taking|'ve\\s+got|\\s+have\\s+got|\\s+got)|let\\s+me)\\s+(?:(?:do|take|handle|finish|complete|work\\s+on|implement|tackle|own|cover|pick\\s+up|take\\s+care\\s+of)\\s+)?(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?:another|other|a\\s+different|the\\s+other|a\\s+separate|a\\s+sibling)\\s+(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\\s+(?:takes?|owns?|handles?|has|is\\s+(?:taking|owning|handling|doing|working\\s+on)|will\\s+(?:take|own|handle|do|work\\s+on))\\s+(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?:keep|save|reserve)\\s+(${TASK_LIST_PATTERN})\\s+(?:for|to)\\s+(?:me|myself|another|someone|[a-z]+)\\b`,
    "giu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:belongs?\\s+to|(?:is|are)\\s+(?:owned|handled|taken|claimed|assigned|covered|worked\\s+on)\\s+by|(?:is|are)\\s+for)\\s+(?!you\\b|this\\s+thread\\b|us\\b)(?:me|myself|another|someone|[a-z][a-z0-9_-]{1,24})\\b`,
    "giu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:is|are)\\s+(?!(?:your|our|this|that|it|what|who|there|here)'s\\b)[a-z][a-z0-9_-]{1,24}'s\\b`,
    "giu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:waits?\\s+(?:for|on)|(?:is|are)\\s+waiting\\s+(?:for|on)|must\\s+wait\\s+(?:for|on)|needs?|requires?|depends?\\s+on|(?:is|are)\\s+blocked\\s+(?:on|by))\\s+(?:me\\b|my\\b|the\\s+user(?:'s)?\\b|a\\s+human\\b|human\\b|manual\\b|(?:(?:our|the\\s+(?:team|owner|client|customer|manager|reviewer|designer|user)'s|legal|security|product|design|external|client|customer|manager|owner|team|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+)(?:decision|approval|review|sign[- ]?off|design|input|feedback|confirmation|ok|okay|go[- ]?ahead|green\\s+light)\\b)`,
    "giu",
  ),
  new RegExp(
    `(?:(?:start|begin|do|implement|run|tackle|take(?:\\s+on)?|pick\\s+up|work\\s+on|build|execute|proceed\\s+with|continue\\s+with|resume\\s+with|finish|complete)\\s+)?(${TASK_LIST_PATTERN})[^.!?\\n]{0,40}\\bonly\\s+(?:after|when|once)\\s+(?:(?:i|we|the\\s+user|a\\s+human|the\\s+owner|the\\s+team)\\b|(?:my|our|user|human|manual|external|legal|security|product|design|client|customer|manager|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b|(?!(?:t-\\d+|task|the|this|that|it|a|an|all|tests?|checks?|builds?|ci|lint|pr|prs|code|deploy|migration)\\b)[a-z][a-z0-9_-]{1,24}\\s+(?:approves?|signs?\\s+off|reviews?|confirms?|says?|gives?\\s+(?:the\\s+)?(?:ok|okay|go[- ]?ahead|green\\s+light)|agrees?|oks?|okays?))`,
    "giu",
  ),
  new RegExp(
    `\\bonly\\s+(?:start|begin|do|implement|run|tackle|take(?:\\s+on)?|pick\\s+up|work\\s+on|build|execute|proceed\\s+with|continue\\s+with|resume\\s+with|finish|complete)\\s+(${TASK_LIST_PATTERN})\\s+(?:after|when|once)\\s+(?:(?:i|we|the\\s+user|a\\s+human|the\\s+owner|the\\s+team)\\b|(?:my|our|user|human|manual|external|legal|security|product|design|client|customer|manager|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b|(?!(?:t-\\d+|task|the|this|that|it|a|an|all|tests?|checks?|builds?|ci|lint|pr|prs|code|deploy|migration)\\b)[a-z][a-z0-9_-]{1,24}\\s+(?:approves?|signs?\\s+off|reviews?|confirms?|says?|gives?\\s+(?:the\\s+)?(?:ok|okay|go[- ]?ahead|green\\s+light)|agrees?|oks?|okays?))`,
    "giu",
  ),
  new RegExp(
    `\\b(?:wait|hold(?:\\s+off)?|pause|stop)\\s+(?:for|on)\\s+(?:me\\b|my\\b|the\\s+user(?:'s)?\\b|a\\s+human\\b|(?:(?:our|the\\s+(?:team|owner|client|customer|manager|reviewer|designer|user)'s|legal|security|product|design|external|client|customer|manager|owner|team|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+)(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b)[^.!?\\n]{0,40}\\bbefore\\s+(?:(?:starting|beginning|doing|implementing|working\\s+on|running|touching)\\s+)?(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?!(?:I|You|We|They|It|This|That|The|A|An|Please|Also|Now|Then|Next|Only|Just|Implement|Do|Finish|Complete|Build|Fix|Run|Start|Begin|Continue|Resume|Proceed|Take|Own|Handle|Tackle|Work|Skip|Leave|Drop|Keep|Save|Add|Plus|Note|Here|There|Increment|Task|Tasks|Step|Steps|Phase|Phases)\\b)[A-Z][A-Za-z0-9_-]{1,24}\\s+(?:(?:will|'ll|can|is\\s+going\\s+to|'s\\s+going\\s+to)\\s+)?(?:owns?|own|takes?(?:\\s+over)?|take(?:\\s+over)?|handles?|handle|claims?|claimed|claim|does|do|finishes?|finish|completes?|complete|picks?\\s+up|pick\\s+up|has|is\\s+(?:doing|taking|owning|handling|working\\s+on|finishing|completing|picking\\s+up)|'s\\s+(?:doing|taking|owning|handling|working\\s+on|finishing|completing|picking\\s+up))\\s+(${TASK_LIST_PATTERN.replaceAll("t-", "[Tt]-").replaceAll("tasks?", "[Tt]asks?").replaceAll("task", "[Tt]ask")})`,
    "gu",
  ),
  new RegExp(
    `(${TASK_LIST_PATTERN})\\s+(?:(?:can\\s+wait\\s+)?(?:for\\s+|until\\s+)?)?(?:later|tomorrow|tonight|next\\s+(?:week|sprint|session|time|pr|increment|month)|another\\s+(?:day|time|session)|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|after\\s+(?:lunch|dinner|the\\s+meeting|this\\s+meeting|i\\s+(?:return|get\\s+back|review|approve|check))|afterwards?|separately)\\b`,
    "giu",
  ),
  new RegExp(
    `(?<!\\b(?:by|before)\\s+)\\b(?:later|tomorrow|tonight|next\\s+(?:week|sprint|session|time))\\s*,?\\s*(?:(?:we(?:'ll|\\s+will|\\s+can)|let's|lets|i(?:'ll|\\s+will))\\s+)?(?:do|finish|complete|implement|continue(?:\\s+with)?|resume(?:\\s+with)?|work\\s+on|pick\\s+up|tackle|handle|start|build)\\s+(${TASK_LIST_PATTERN})`,
    "giu",
  ),
];

// Explicit task assignments where the task IDs are the object of a work/scope verb
// (never incidental reference mentions like "Use the schema from T-03").
const ASSIGNED_TASK_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    `(?<!\\b(?:do\\s+not|don't|never|not|avoid|without|stop|no\\s+need\\s+to)\\s+)\\b(?:implement|do|finish|complete|work\\s+(?:on|through)|(?:go|run|step|push)\\s+through|handle|fix|run|tackle|take(?:\\s+on)?|build|start|begin|continue(?:\\s+with)?|resume(?:\\s+with)?|proceed(?:\\s+with)?|pick\\s+up|add|also|plus|focus\\s+on|scope(?:d)?\\s+to|assign(?:ed)?\\s+to|(?:your|my|this\\s+thread(?:'s)?)\\s+(?:tasks?|scope|lane|part|slice|assignment)\\s+(?:is|are))\\s+(?:(?:only|just)\\s+)?(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?:(?:increment|inc)\\s+#?\\d{4,}[a-z]?(?:-[a-z0-9-]+)*|\\d{4,}[a-z]?-[a-z0-9-]+|(?:implement|do|finish|complete|work\\s+on|handle|fix|run|tackle|take|build|start|begin|continue|resume|proceed\\s+with|pick\\s+up)\\s+#?\\d{4,}[a-z]?)(?:\\s*[:,—–-]\\s*|\\s*[(\\[]\\s*|\\s*,\\s*|\\s+)(?:(?:only|just|scope(?:d)?\\s+to|for|covering|including|specifically|namely|targeting|tasks?|items?)\\s*[:,—–-]?\\s*)*(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `(?:^|[\\n.!?;—–-]\\s*)(?:(?:assigned|your|my\\s+assigned|target|in[- ]scope|active|selected)\\s+)?(?:tasks?|scope|items?)\\s*[:—–-]\\s*(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(
    `\\b(?:just|only)\\s+(${TASK_LIST_PATTERN})\\b(?!\\s+(?:is|are|was|were|has|have|had|needs?|requires?|uses?|touches?|changes?|modifies?|adds?|affects?|depends?|includes?|contains?|involves?|calls?|runs?|breaks?|fails?|passes?|can|will|should|must|may|might|could|would)\\b)`,
    "giu",
  ),
  new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])(?:сделай(?:те)?|выполни(?:те)?|реализуй(?:те)?|закончи(?:те)?|заверши(?:те)?|почини(?:те)?|исправь(?:те)?|возьми(?:те)?|только)\\s+(?:(?:только|задач[уаи])\\s+)?(${TASK_LIST_PATTERN})`,
    "giu",
  ),
  new RegExp(`(${TASK_LIST_PATTERN})\\s+only\\b`, "giu"),
  new RegExp(
    `(?:^|[\\n.!?;—–-]\\s*)(?:(?:ok(?:ay)?|alright|sure|great|now|next|then|please)[\\s,!.:—–-]+)*(${TASK_LIST_PATTERN})(?=\\s*(?:$|[.,!?;—–-](?=$|\\s|["')\\]])|\\b(?:of\\s+increment|next|now|please)\\b))`,
    "giu",
  ),
];

const ADDITIVE_TASK_ASSIGNMENT =
  /^(?:(?:ok(?:ay)?|alright|sure|great|now|then|and|please)[\s,!.:—–-]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:also|plus|additionally|as\s+well)\b/iu;

const INTERROGATIVE_NON_IMPERATIVE_START =
  /^\s*(?:did|have|has|had|were|was|are|is|why|when|where|how|what)\b/iu;

// Any deferral, check-with-me, or negative continuation phrase keeps Stop final
// (excluding deadline phrasing like "by tomorrow" or "before Friday").
const STOP_DEFER_OR_CHECK_WITH_PERSON =
  /\b(?:(?:check(?:ing|\s+in|\s+back)?|confirm|sync|verify|clear\s+(?:it|this))\s+with\s+me|(?:wait(?:ing)?|hold(?:ing)?(?:\s+(?:it|this|on|off))?|pause|stop|leave\s+(?:it|this|that|the\s+rest))\s+for\s+me|(?:come\s+back|return|report\s+back|get\s+back|hand\s+(?:it|this|that)\s+(?:over|back)|leave\s+(?:it|this|that|the\s+rest))\s+to\s+me|before\s+(?:you|we|proceeding|continuing|going\s+on)|(?<!\b(?:by|before)\s+)(?:tomorrow|later|tonight|next\s+week)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|when\s+i\s+(?:say|tell|ask|am\s+back|return)|until\s+i\b|only\s+(?:when|if|after)\b|after\s+i\b|i'll\s+take\s+over|don'?t\s+(?:continue|proceed|go\s+on|run)|do\s+not\s+(?:continue|proceed|go\s+on|run)|never\s+continue)\b/iu;

const CLAUSE_DEFER_OR_CHECK_WITH_PERSON =
  /\b(?:(?:check(?:ing|\s+in|\s+back)?|confirm|sync|verify|clear\s+(?:it|this))\s+with\s+me|(?:wait(?:ing)?|hold(?:ing)?(?:\s+(?:it|this|on|off))?|pause|stop|leave\s+(?:it|this|that|the\s+rest))\s+for\s+me|(?:come\s+back|return|report\s+back|get\s+back|hand\s+(?:it|this|that)\s+(?:over|back)|leave\s+(?:it|this|that|the\s+rest))\s+to\s+me|(?<!\b(?:by|before)\s+)(?:tomorrow|later|tonight|next\s+week)|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|when\s+i\s+(?:say|tell|ask|am\s+back|return)|until\s+i\b|only\s+(?:when|if|after)\b|after\s+i\b|i'll\s+take\s+over|don'?t\s+(?:continue|proceed|go\s+on|run)|do\s+not\s+(?:continue|proceed|go\s+on|run)|never\s+continue)\b/iu;

// Technical target whose noun ends the object phrase (not "the database migration",
// "the service rewrite", or "the server work").
const TECHNICAL_STOP_OBJECT =
  /^(?:stop|pause|halt|cancel|abort)\s+(?:the\s+|that\s+|this\s+|those\s+|these\s+|all\s+|any\s+|old\s+|stale\s+|running\s+|local\s+|background\s+|dev\s+|preview\s+|app\s+|web\s+|api\s+|test\s+|ci\s+)*(?:dev\s+servers?|preview\s+servers?|web\s+servers?|servers?|daemons?|containers?|docker|services?|watchers?|vite|webpack|emulators?|simulators?|ports?\s+\d+|crons?|tunnels?|prox(?:y|ies)|listeners?|postgres|redis|nginx|ci\s+runs?|workflow\s+runs?|old\s+runs?|build\s+jobs?|jobs?|processes?)(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:and|then|first|now|please|on\s+port|at\s+port|for\s+now|when|once|after|before|if)\b))/iu;

// Narrow non-stop habit corrections and explicit immediate-resume directives.
const STOP_HABIT_OR_IMMEDIATE_RESUME =
  /^(?:(?:stop|pause|halt)\b[^.!?\n]{0,40}\b(?:only\s+(?:if|when)|if\s+(?:you\s+(?:hit|get\s+stuck|run\s+into|encounter|are\s+blocked|cannot|can't)|blocked|stuck|something\s+breaks|a\s+real\s+blocker)|unless)\b|stop\s+(?:asking(?:\s+(?:for\s+approval|me|permission))?|using\s+(?!(?:credits?|tokens?|quota|budget|money|paid|billing|spend|my\b|the\s+paid\b)\b)\S+|waiting\s+for\s+(?:ci|checks?|approval|permission)|stalling|hesitating)(?:\b|$)|(?:stop|pause|halt|cancel|abort)\b[^.!?\n]{0,60}\band\s+(?:then\s+)?(?:just\s+)?(?:keep\s+going|fix\s+(?:it|them|that|this|the\s+\w+)|repair\s+(?:it|them|that|this|the\s+\w+)|debug\s+(?:it|them|that|this|the\s+\w+)|finish\s+(?:the\s+|it\b|up\b|this\b)|complete\s+(?:the\s+|it\b|this\b)|get\s+it\s+done|re-?run\s+(?:it|the\s+\w+)|restart\s+(?:it|the\s+\w+)|go\s+ahead\s+and\s+(?:finish|complete|run|merge|ship))\b)/iu;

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
  /(?:(?<!\b(?:don't|do\s+not)\s+)\b(?:stop|pause|halt|cancel|abort)\b|\b(?:wait|leave|hold\s+off)\b|\benough\b(?!\s+(?:information|info|context|data|details?|evidence|coverage|tests?|memory|disk|space|time|budget|headroom|margin|signal|proof|to\s+(?:continue|proceed|finish|fix|start|run|build|ship|merge|decide))\b)|\b(?:don't|do\s+not)(?!\s+(?:stop|pause|halt|wait|ask)\b)|\bi(?:'ll|\s+will)\b|\bi(?:'ve|\s+have)?\s+got\s+(?:it|this)\s+from\s+here\b|\b(?:we(?:'re|\s+are)|i(?:'m|\s+am)|that(?:'s|\s+is)|all)\s+(?:done|finished)\b|\b(?:done|finished)\s+for\s+(?:now|today)\b)/iu;

function hasTrailingStopOrHandoff(tail: string): boolean {
  return TRAILING_STOP_OR_HANDOFF.test(tail.replace(NON_STOP_ILL_CLAUSE, " "));
}

const PERSON_CONTINUE_IMPERATIVE =
  /(?:^|[.!?;—–-]\s*)(?:(?:ok(?:ay)?|yes|yeah|yep|alright|sure|now|then|and|also|plus)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you|please|just|also|plus|additionally|let's|lets)\s+)*(?:continue|keep\s+going|proceed|resume|finish|complete|implement|build|fix|ship|merge|go\s+ahead|carry\s+on|do\s+it|get\s+it\s+done|add|make(?!\s+sure\b|\s+sense\b)|update|change|edit|modify|create|write|refactor|remove|delete|rename|enable|disable|support|wire|integrate)\b/iu;

const READ_ONLY_OR_REVIEW_REQUEST_START =
  /^(?:(?:ok(?:ay)?|hey|hi|please|can\s+you|could\s+you|would\s+you|go\s+ahead\s+and|let's|lets|let\s+us)[\s,!.:—–-]+)*(?:discuss|brainstorm|think\s+through|talk\s+(?:about|through)|help\s+(?:me|us)\s+(?:think\s+through|brainstorm|discuss|explore|understand|weigh|decide|reason\s+about)|review|audit|inspect|critique|evaluate|assess|investigate|diagnose|research|find\s+out|figure\s+out|compare|analyz(?:e|ing)|analys(?:e|ing)|list|show(?:\s+me)?|estimate|walk\s+(?:me\s+)?through|trace|profile|measure|benchmark|count|see\s+(?:why|how|if|whether|what)|check(?:\s+(?:on|out|if|whether))?|(?:take\s+a\s+)?(?:look|peek|glance)\s+(?:at|over|into)|(?:i|we)\s+(?:want|would\s+like|'d\s+like|need)\s+(?:to\s+(?:understand|know|see|read|review|check|inspect|learn)|(?:(?:a|an|the|your)\s+)?(?:(?:quick|brief|short|current|latest|full)\s+)?(?:review|summary|status(?:\s+(?:update|report|check))?|update|report|overview|recap|feedback|audit|analysis|breakdown|list))|(?:share|send\s+me|get\s+me|let\s+me\s+know|provide|prepare|compile|gather|collect|create|write|draft|make|generate|produce|put\s+together)\s+(?:(?:a|an|the|your|my|our)\s+)?(?:(?:quick|brief|short|current|latest|full|detailed)\s+)?(?:review|summary|status(?:\s+(?:update|report|check))?|update|report|overview|recap|feedback|audit|analysis|breakdown|list|findings?|results?)|open\b[^.!?\n]{0,40}\band\s+(?:give\s+me|tell\s+me|share|explain|summarize|summarise|review|check|let\s+me\s+know)|run\s+(?:(?:the|all|this|our)\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:tests?|test\s+suite|suite|checks?|lint|typecheck|build|benchmark|profiler)\b[^.!?\n]{0,40}\band\s+(?:tell\s+me|show\s+me|give\s+me|report|share|summarize|summarise|let\s+me\s+know)|document\s+(?:the\s+)?(?:current\s+|existing\s+)?(?:state|status|behavior|behaviour|architecture|design|flow|setup|implementation)|examine|read|summarize|summarise|explain|describe|report\s+on|tell\s+me(?:\s+about|\s+what|\s+if|\s+whether)?|what(?:'s|\s+is)\s+the\s+status\s+of|status(?:\s+(?:update|report|check|of|on))?|give\s+me\s+(?:(?:a|an|the|your)\s+)?(?:(?:quick|brief|short|current|latest|full)\s+)?(?:review|summary|status(?:\s+(?:update|report|check))?|update|report|overview|recap|feedback|thoughts?|opinion)|(?:why|how|what|where|when|which|who|did|does|is|are|was|were|has|have|had)(?!\s+next\b))\b/iu;

const IMPLEMENTATION_OR_FIX_ACTION =
  /(?:(?<!\b(?:is|are|was|were|be|been|being|ready\s+to|safe\s+to)\s+)\b(?:continue|keep\s+going|proceed|resume|implement|add|repair|resolve|modify|ship|migrate|(?:create|generate|produce)(?!\s+(?:(?:a|an|the|your|my|our)\s+)?(?:(?:quick|brief|short|current|latest|full|detailed)\s+)?(?:review|summary|status(?:\s+(?:update|report|check))?|report|overview|recap|feedback|audit|analysis|breakdown|list|findings?|results?|plan|spec|doc(?:ument)?|notes?)\b)|write\s+(?:the\s+)?(?:code|tests?|migration|feature|fix)|make\s+(?:the\s+)?(?:changes?|edits?|fixes?))\b|(?<!\b(?:the|this|that|a|an|my|your|their|our|its|status|progress|ci|pr|code|config|schema|api|file|video|final|latest|recent|last|new|proposed|failed|failing|broken|small|tiny|minor|major|breaking|is|are|was|were|be|been|being|not|nearly|almost|mostly|partially|ready\s+to|safe\s+to)\s+)(?<!\b(?:the|this|that|a|an|my|your|their|our|its)\s+[a-z0-9_-]{1,32}\s+)\b(?:finish|complete|build|fix|patch|refactor|rewrite|edit|update|change|merge|deploy|render|export|record)\b)/iu;

function collectIncrementTaskKeysFromSpan(span: string, keys: Set<string>): void {
  const trimmed = span.trim();
  if (/^tasks\s+\d/iu.test(trimmed)) {
    let rest = trimmed.replace(/^tasks\s+/iu, "");
    rest = rest.replace(
      /\b(\d+)\s*(?:\.\.|[-–—]|to|through)\s*(?:t-|tasks?\s+)?(\d+)\b/giu,
      (_full, startStr: string, endStr: string) => {
        const start = Number(startStr);
        const end = Number(endStr);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 50) {
          for (let num = start; num <= end; num += 1) {
            keys.add(`task:${num}`);
          }
        }
        return " ";
      },
    );
    for (const match of rest.matchAll(
      /(?:^|[\s,&+]|\b(?:and|or|nor)\s+)(?:t-|tasks?\s+)?(\d+)\b/giu,
    )) {
      if (match[1] !== undefined) keys.add(`task:${Number(match[1])}`);
    }
    return;
  }
  for (const match of span.matchAll(INCREMENT_TASK_RANGE)) {
    const start = Number(match[1] ?? match[3]);
    const end = Number(match[2] ?? match[4]);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 50) {
      for (let num = start; num <= end; num += 1) {
        keys.add(`task:${num}`);
      }
    }
  }
  for (const match of span.matchAll(INCREMENT_TASK_ID)) {
    if (match[1] !== undefined) keys.add(`task:${Number(match[1])}`);
    else if (match[2] !== undefined) keys.add(`task:${Number(match[2])}`);
  }
}

function extractUpperBoundMaxTask(text: string): number | null {
  let maxTask: number | null = null;
  const applyCap = (cap: number): void => {
    if (!Number.isFinite(cap) || cap > 50) return;
    maxTask = maxTask === null ? cap : Math.min(maxTask, cap);
  };
  for (const match of text.matchAll(EXCLUSIVE_TASK_UPPER_BOUND)) {
    const raw = match[1] ?? match[2];
    if (raw !== undefined) applyCap(Number(raw) - 1);
  }
  for (const match of text.matchAll(INCLUSIVE_TASK_UPPER_BOUND)) {
    const raw = match[1] ?? match[2];
    if (raw !== undefined) applyCap(Number(raw));
  }
  for (const match of text.matchAll(FIRST_N_TASKS_LIMIT)) {
    const token = match[1]?.toLowerCase();
    if (token !== undefined) {
      const parsed = NUMBER_WORDS[token] ?? Number(token);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 50) {
        applyCap(parsed);
      }
    }
  }
  if (FIRST_SINGLE_TASK_LIMIT.test(text)) {
    FIRST_SINGLE_TASK_LIMIT.lastIndex = 0;
    applyCap(1);
  }
  return maxTask;
}

const POST_COMPLETION_HANDOFF_CLAUSE =
  /(?:^|[.!?;—–-]\s*)(?:(?:when|once|after)\s+(?:(?:you(?:'re|\s+are)|it(?:'s|\s+is))\s+)?(?:done|finished|complete|completed|ready|merged)\s*,?\s*(?:then\s+)?(?:please\s+)?(?:hand|pass|give|turn|assign)\s+(?:it|this|that|the\s+(?:work|task|increment|pr|pull\s+request|branch))[^.!?;—–\n]*|(?:please\s+)?(?:hand|pass|give|turn|assign)\s+(?:it|this|that|the\s+(?:work|task|increment|pr|pull\s+request|branch))[^.!?;—–\n]*\b(?:for\s+(?:a\s+|an\s+|code\s+|independent\s+|cross[- ]?family\s+|final\s+)?review|(?:when|once|after)\s+(?:(?:you(?:'re|\s+are)|it(?:'s|\s+is))\s+)?(?:done|finished|complete|completed|ready|merged))[^.!?;—–\n]*)/giu;

const FINISH_LINE_TAIL_WINDOW = 320;

function tailSlice(text: string): { readonly prefix: string; readonly tail: string } {
  if (text.length <= FINISH_LINE_TAIL_WINDOW) {
    return { prefix: "", tail: text };
  }
  const splitAt = text.length - FINISH_LINE_TAIL_WINDOW;
  return { prefix: text.slice(0, splitAt), tail: text.slice(splitAt) };
}

function stripFinishLineThenStop(text: string): string {
  let result = text;
  const initialTail = tailSlice(result);
  const tailHasHint = FINISH_LINE_TAIL_HINT.test(initialTail.tail);
  const hasFinalDeliveryBeforeStop =
    tailHasHint && FINAL_DELIVERY_BEFORE_STOP.test(initialTail.tail);
  const hasWholeOrFinalDelivery =
    hasFinalDeliveryBeforeStop || WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(result);
  const hasTrailingWhenDoneReport =
    tailHasHint && TRAILING_REPORT_BACK_WHEN_DONE.test(initialTail.tail);
  const hasTrailingWholeWorkReport =
    tailHasHint &&
    !hasTrailingWhenDoneReport &&
    TRAILING_WHOLE_WORK_THEN_REPORT_BACK.test(initialTail.tail);
  const hasTrailingReport = hasTrailingWhenDoneReport || hasTrailingWholeWorkReport;
  if (!hasWholeOrFinalDelivery && !hasTrailingReport) {
    return result;
  }
  const hasScopedTasks = extractAssignedIncrementTaskKeys(result).size > 0;
  if (!hasScopedTasks && !PER_TASK_REVIEW_GATE.test(result) && hasTrailingReport) {
    const strippedTail = hasTrailingWhenDoneReport
      ? initialTail.tail.replace(TRAILING_REPORT_BACK_WHEN_DONE, "")
      : initialTail.tail.replace(TRAILING_WHOLE_WORK_THEN_REPORT_BACK, "$1");
    const candidate = `${initialTail.prefix}${strippedTail}`.trim();
    if (
      candidate.length > 0 &&
      (hasWholeOrFinalDelivery ||
        splitDirectiveClauses(candidate).some(
          (clause) => isAffirmativeClause(clause) && NEW_WORK_ASSIGNMENT_DIRECTIVE.test(clause),
        ))
    ) {
      result = candidate;
    }
  }
  if (hasWholeOrFinalDelivery && !hasScopedTasks) {
    const currentTail = tailSlice(result);
    if (
      FINISH_LINE_TAIL_HINT.test(currentTail.tail) &&
      TRAILING_FINISH_LINE_THEN_STOP.test(currentTail.tail)
    ) {
      const beforeTrailingStop = `${currentTail.prefix}${currentTail.tail.replace(
        TRAILING_FINISH_LINE_THEN_STOP,
        "",
      )}`.trim();
      const lastSentenceBeforeStop =
        beforeTrailingStop.split(/(?<=[.!?;\n])\s*/u).at(-1) ?? beforeTrailingStop;
      const safeToStripTrailingStop =
        FINAL_DELIVERY_BEFORE_STOP.test(currentTail.tail) ||
        WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(lastSentenceBeforeStop) ||
        TRAILING_REPORT_BACK_WHEN_DONE.test(currentTail.tail);
      if (safeToStripTrailingStop) {
        result = beforeTrailingStop;
      }
    }
    if (POST_COMPLETION_HANDOFF_HINT.test(result)) {
      const withoutPostHandoff = collapseHorizontalWhitespace(
        result.replace(POST_COMPLETION_HANDOFF_CLAUSE, " "),
      ).trim();
      if (withoutPostHandoff.length > 0) {
        result = withoutPostHandoff;
      }
    }
  }
  return result;
}

const SCOPED_CONSTRAINT_AFTER_INCREMENT =
  /(?:^|[.!?;—–-]\s*)(?:please\s+)?(?:(?:do\s+not|don't|never)\s+(?:change|edit|modify|touch)\s+anything\s+else(?=\s*(?:$|[.!?;—–-](?=$|\s|["')\]])))|(?:keep\s+(?:the\s+|your\s+)?(?:diff|diffs|changes?|patch|pr|edits?|scope|footprint)\s+(?:small|minimal|tight|focused|clean|narrow|scoped)|(?:minimal|small|focused|tight)\s+(?:diff|changes?|patch))(?:\s*(?:,|and)\s*(?:nothing\s+else|(?:do\s+not|don't)\s+(?:refactor|touch|change|edit)\s+(?:unrelated|anything\s+else)[^.!?;—–\n]*))?(?=\s*(?:$|[.!?;—–-](?=$|\s|["')\]])))|(?:just|only)\s+(?:report|mention|flag|surface|list|share|notify(?:\s+me)?(?:\s+(?:of|about))?|ping\s+me\s+(?:on|about|for|if))\s+(?:(?:real|genuine|actual|hard|remaining|open|unblocked)\s+)?(?:blockers?|errors?|failures?|issues?|risks?|breaking\s+changes?|exceptions?|regressions?|warnings?|problems?|what\s+(?:failed|broke|is\s+blocked)|when\s+(?:blocked|stuck|done|finished|something\s+fails))[^.!?;—–\n]*|(?:just|only)\s+(?:check|inspect|review|read|verify|test|audit|look\s+(?:at|into))\s+(?:the\s+|this\s+|that\s+|those\s+|these\s+)?[^.!?;—–\n]+|(?:review|check|inspect|audit|test|verify)\s+only\s+(?:the\s+|this\s+|that\s+|those\s+|these\s+)?[^.!?;—–\n]+|(?:ask\s+me|check\s+(?:in\s+)?with\s+me|confirm\s+with\s+me|get\s+my\s+(?:ok|okay|approval|sign[- ]?off))\s+before\s+(?:any\s+|making\s+any\s+|running\s+any\s+|touching\s+|doing\s+any\s+)?(?:payments?|billing|charges?|(?:new\s+)?spend(?:ing)?|costs?|purchases?|paid\s+(?:calls?|apis?|services?|plans?|upgrades?)|migrations?|data\s+migrations?|schema\s+migrations?|auth(?:entication|orization)?(?:\s+changes?)?|delet(?:ing|ion)|dropping|cloud\s+(?:deletions?|shutdowns?|changes?)|public\s+(?:posts?|releases?))[^.!?;—–\n]*)/giu;

const CONSTRAINT_DISQUALIFYING_STOP =
  /\b(?:stop|pause|halt|cancel|abort|wait|before\s+(?:the\s+next|continuing|proceeding|moving\s+on|you)|after\s+(?:each|every|t-\d+|task\s+\d+)|between\s+(?:tasks?|steps?|phases?)|approval|no\s+(?:code\s+)?(?:changes|edits|modifications))\b/iu;

function stripScopedConstraintsAfterIncrementAssignment(text: string): string {
  if (!/\bincrement\b|инкремент/iu.test(text)) return text;
  const hasWholeIncrementAssignment = splitDirectiveClauses(text).some(
    (clause) =>
      WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(clause) && isAffirmativeClause(clause),
  );
  if (!hasWholeIncrementAssignment) return text;
  return collapseHorizontalWhitespace(
    text.replace(SCOPED_CONSTRAINT_AFTER_INCREMENT, (match) =>
      CONSTRAINT_DISQUALIFYING_STOP.test(match) ? match : " ",
    ),
  ).trim();
}

const SIBLING_OWNERSHIP_LEAVE_ALONE =
  /(?:^|[.!?;—–-]\s*)(?:another|other|a\s+different|the\s+other|a\s+separate|a\s+sibling)\s+(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\s+(?:takes?|owns?|handles?|has|is\s+(?:taking|owning|handling|doing|working\s+on)|will\s+(?:take|own|handle|do|work\s+on))[^.!?;—–\n]*(?:[;,:—–-]\s*|\s+so\s+)(?:please\s+)?(?:leave\s+(?:it|that|them)\s+(?:alone|be|as[- ]is|to\s+them)|(?:do\s+not|don't)\s+touch\s+(?:it|that|them))(?:\s*[.!?])?/giu;

const SIBLING_LEAVE_HINT = /\b(?:leave|touch)\b/iu;
const CONDITIONAL_STOP_HINT = /\b(?:stop|pause|halt|wait)\b/iu;

function stripSiblingOwnershipLeaveAlone(text: string): string {
  if (!SIBLING_LEAVE_HINT.test(text)) return text;
  const stripped = collapseHorizontalWhitespace(
    text.replace(SIBLING_OWNERSHIP_LEAVE_ALONE, " "),
  ).trim();
  return stripped.length > 0 ? stripped : text;
}

function stripConditionalBlockerStopClauses(text: string): string {
  if (!CONDITIONAL_STOP_HINT.test(text)) return text;
  return collapseHorizontalWhitespace(text.replace(CONDITIONAL_BLOCKER_STOP_CLAUSE, " ")).trim();
}

export function isStopOrPauseText(raw: string): boolean {
  const rawText = normalizePolicyText(raw);
  if (rawText.length === 0) return false;
  const pubStripped = stripPublicationHoldClauses(rawText);
  const baseText =
    pubStripped.hasPublicationHold && pubStripped.text.length > 0 ? pubStripped.text : rawText;
  const text = stripConditionalBlockerStopClauses(
    stripSiblingOwnershipLeaveAlone(
      stripScopedConstraintsAfterIncrementAssignment(stripFinishLineThenStop(baseText)),
    ),
  );
  if (text.length === 0) return false;
  if (text.length <= 200 && STANDALONE_WAIT_OR_STOP.test(text)) return true;
  const stripped = text.replace(STOP_LEADING_FILLER, "");
  if (stripped.length === 0) return false;
  if (USER_STOP_PHRASE.test(stripped)) return true;
  if (!USER_STOP_LEADING_VERB.test(stripped)) {
    const cleanedForHandoff = text.replace(NON_STOP_ILL_CLAUSE, " ");
    let textForNegatedCheck = text;
    if (
      ANY_INCREMENT_TASK_TOKEN.test(text) &&
      (WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(text) ||
        extractAssignedIncrementTaskKeys(text).size > 0)
    ) {
      for (const pattern of EXCLUDED_TASK_PATTERNS) {
        textForNegatedCheck = textForNegatedCheck.replace(pattern, " ");
      }
    }
    return (
      NEGATED_STOP_OR_WHOLE_WORK.test(textForNegatedCheck) ||
      MID_MESSAGE_STOP_OR_SCOPE_LIMIT.test(text) ||
      READ_ONLY_LIMIT_PHRASE.test(text) ||
      PER_TASK_REVIEW_GATE.test(text) ||
      HANDOFF_OR_DEFER_ANYWHERE.test(cleanedForHandoff) ||
      TIME_DEFERRAL_HOLD.test(cleanedForHandoff) ||
      NAMED_PERSON_HANDOFF.test(cleanedForHandoff) ||
      RUSSIAN_STOP_OR_SCOPE_LIMIT.test(text) ||
      (UNPARSED_TASK_LIMIT_PHRASE.test(textForNegatedCheck) &&
        extractAssignedIncrementTaskKeys(text).size === 0)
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
  const text = normalizePolicyText(raw);
  if (text.length === 0 || !text.endsWith("?")) return false;
  return !PERSON_CONTINUE_IMPERATIVE.test(text);
}

export function isReadOnlyOrReviewRequestText(raw: string): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0) return false;
  return READ_ONLY_OR_REVIEW_REQUEST_START.test(text) && !IMPLEMENTATION_OR_FIX_ACTION.test(text);
}

export function extractScopedTaskKeys(raw: string): ReadonlySet<string> {
  const text = normalizePolicyText(raw);
  const keys = new Set<string>();
  for (const match of text.matchAll(SCOPED_TASK_ID)) {
    if (match[1] !== undefined) keys.add(`task:${Number(match[1])}`);
    else if (match[2] !== undefined) keys.add(`task:${Number(match[2])}`);
    else if (match[3] !== undefined) keys.add(`step:${Number(match[3])}`);
    else if (match[4] !== undefined) keys.add(`phase:${Number(match[4])}`);
  }
  for (const match of text.matchAll(new RegExp(PLURAL_NUMBERED_TASKS_PATTERN, "giu"))) {
    collectIncrementTaskKeysFromSpan(match[0], keys);
  }
  return keys;
}

/**
 * Extracts increment task keys (`task:1`, `task:2`, ...) explicitly excluded
 * from this thread's scope or claimed by the person or another worker (e.g.
 * "except T-03", "but T-03 is mine", "I will do T-02 and T-03 myself",
 * "Please leave T-03 to me", "Skip T-03", "Another worker takes T-02 and T-03").
 */
const ANY_INCREMENT_TASK_TOKEN = /\b(?:t-\d+|tasks?\s+\d+)\b/iu;
const ANY_TASK_SCOPE_HINT =
  /\b(?:t-\d+|tasks?\s+\d+|first\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|task|step|phase))\b/iu;
const INCIDENTAL_REFERENCE_TASK_CLAUSE = new RegExp(
  `(?:\\b(?:from|in|of|like|per|see|matching|after|since|under|using|reusing|defined\\s+in|introduced\\s+in|built\\s+in|added\\s+in|created\\s+in|mentioned\\s+in|referenced\\s+in)\\s+(${TASK_LIST_PATTERN})|\\b(?:use|using|follow(?:ing)?|match(?:ing)?|mirror(?:ing)?|copy(?:ing)?|model(?:ed|ing)?\\s+after)\\s+(${TASK_LIST_PATTERN})\\s+as\\s+(?:a\\s+|an\\s+|the\\s+)?(?:pattern|template|reference|example|guide|model|baseline)\\b)`,
  "giu",
);
const DESCRIPTIVE_TASK_SUBJECT_CLAUSE = new RegExp(
  `\\b(?:only\\s+)?(${TASK_LIST_PATTERN})\\s+(?:is\\s+(?!in\\s+scope\\b|your\\s+(?:task|scope|work|part|slice|lane|assignment)\\b|the\\s+(?:deliverable|scope|assignment|target|only\\s+task)\\b|assigned\\b|targeted\\b)|are\\s+(?!in\\s+scope\\b|your\\s+(?:tasks?|scope|work|parts?|slices?|lanes?|assignments?)\\b|the\\s+(?:deliverables?|scope|assignments?|targets?|only\\s+tasks?)\\b|assigned\\b|targeted\\b)|was|were|has|have|had|needs?|requires?|uses?|touches?|changes?|modifies?|adds?|affects?|depends?|includes?|contains?|involves?|calls?|runs?|breaks?|fails?|passes?|implements?|handles?|covers?|fixes?|updates?|creates?|removes?|replaces?|supports?|validates?|checks?|tests?|sets?|reads?|writes?|parses?|renders?|emits?|logs?|tracks?|exposes?|returns?|accepts?|takes?|can|will|should|must|may|might|could|would)\\b`,
  "giu",
);

export function extractExcludedIncrementTaskKeys(raw: string): ReadonlySet<string> {
  const text = normalizePolicyText(raw);
  const keys = new Set<string>();
  if (text.length === 0 || !ANY_INCREMENT_TASK_TOKEN.test(text)) return keys;
  for (const pattern of EXCLUDED_TASK_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (match[1] !== undefined) {
        collectIncrementTaskKeysFromSpan(match[1], keys);
      }
    }
  }
  return keys;
}

/**
 * Extracts increment task keys (`task:1`, `task:2`, ...) explicitly assigned
 * to this thread as the object of a work or scope verb, ignoring exclusions,
 * person/sibling takeovers, already-completed status mentions ("T-01 is done"),
 * and incidental reference mentions ("Use the schema from T-03").
 */
export function extractAssignedIncrementTaskKeys(raw: string): ReadonlySet<string> {
  let text = normalizePolicyText(raw);
  if (text.length === 0 || !ANY_TASK_SCOPE_HINT.test(text)) return new Set();
  for (const pattern of EXCLUDED_TASK_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  text = text.replace(OTHER_OWNER_TASK_CLAUSE, " ").replace(COMPLETED_STATUS_TASK_CLAUSE, " ");
  const upperBound = extractUpperBoundMaxTask(text);
  const textWithoutBounds = text
    .replace(EXCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(INCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(FIRST_N_TASKS_LIMIT, " ")
    .replace(FIRST_SINGLE_TASK_LIMIT, " ");
  const keys = new Set<string>();
  for (const pattern of ASSIGNED_TASK_PATTERNS) {
    for (const match of textWithoutBounds.matchAll(pattern)) {
      if (match[1] !== undefined) {
        collectIncrementTaskKeysFromSpan(match[1], keys);
      }
    }
  }
  if (upperBound !== null) {
    if (upperBound < 1) {
      return new Set();
    }
    if (keys.size > 0) {
      const capped = new Set<string>();
      for (const key of keys) {
        const num = Number(key.replace(/^task:/u, ""));
        if (Number.isFinite(num) && num <= upperBound) {
          capped.add(key);
        }
      }
      return capped;
    }
    for (let num = 1; num <= upperBound; num += 1) {
      keys.add(`task:${num}`);
    }
  }
  return keys;
}

/**
 * True when a brief names increment task IDs (`T-01`, `task 2`, `tasks 1-3`)
 * that are not classified as assigned, excluded, another worker's, already
 * completed, upper-bounded, or an incidental reference ("from T-03"). Callers
 * fail closed on increment continuation rather than widening to the whole
 * increment when task scope is ambiguous.
 */
export function hasUnclassifiedIncrementTaskIds(raw: string): boolean {
  let text = normalizePolicyText(raw);
  if (text.length === 0 || !ANY_INCREMENT_TASK_TOKEN.test(text)) return false;
  for (const pattern of EXCLUDED_TASK_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  text = text
    .replace(OTHER_OWNER_TASK_CLAUSE, " ")
    .replace(COMPLETED_STATUS_TASK_CLAUSE, " ")
    .replace(INCIDENTAL_REFERENCE_TASK_CLAUSE, " ")
    .replace(DESCRIPTIVE_TASK_SUBJECT_CLAUSE, " ")
    .replace(EXCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(INCLUSIVE_TASK_UPPER_BOUND, " ");
  for (const pattern of ASSIGNED_TASK_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  return ANY_INCREMENT_TASK_TOKEN.test(text);
}

export function taskKeyForIncrementTaskId(taskId: string): string | null {
  const match = /^(?:t|task)[-_ ]*(\d+)$/iu.exec(taskId.trim());
  if (match?.[1] !== undefined) return `task:${Number(match[1])}`;
  return null;
}

export function isAdditiveTaskAssignmentText(raw: string): boolean {
  return ADDITIVE_TASK_ASSIGNMENT.test(normalizeApostrophes(raw.trim()));
}

const LEADING_MARKDOWN_MARKER = /^(?:(?:#{1,6}|[>*•·+-](?:\s+\[[ xX]\])?|\d+[.)])\s+)+/u;

function splitDirectiveClauses(text: string): ReadonlyArray<string> {
  return text
    .split(
      /(?:(?<=[.!?])\s+|\n+|[;—–]+\s*|\s+-\s+|,\s*(?=(?:do\s+not|don't|never|not\s+(?:yet|now)|no\s+need|wait|but\b|(?:please\s+)?(?:fix|implement|build|finish|complete|continue|resume|proceed|update|edit|patch|ship|merge)\b)))/iu,
    )
    .map((clause) => clause.trim().replace(LEADING_MARKDOWN_MARKER, "").trim())
    .filter((clause) => clause.length > 0);
}

function isAffirmativeClause(clause: string): boolean {
  if (clause.length === 0) return false;
  if (clause.endsWith("?") && INTERROGATIVE_NON_IMPERATIVE_START.test(clause)) {
    return false;
  }
  const withoutNegatedStop = clause
    .replace(NEGATED_STOP_WORD_PHRASE, " ")
    .replace(LIFT_STOP_OR_HOLD_PHRASE, " ");
  if (
    CLAUSE_DEFER_OR_CHECK_WITH_PERSON.test(withoutNegatedStop) ||
    NEGATED_OR_DEFERRED_RESUME.test(withoutNegatedStop) ||
    FIRST_PERSON_SELF_ACTION.test(clause) ||
    (READ_ONLY_OR_REVIEW_REQUEST_START.test(clause) && !IMPLEMENTATION_OR_FIX_ACTION.test(clause))
  ) {
    return false;
  }
  return true;
}

export function extractExplicitLiftPublicationHoldActions(
  raw: string,
): ReadonlySet<PublicationHoldAction> {
  const text = normalizePolicyText(raw);
  const lifted = new Set<PublicationHoldAction>();
  if (text.length === 0) return lifted;
  const held = stripPublicationHoldClauses(text);
  const source = held.hasPublicationHold ? held.text : text;
  if (
    !/\b(?:publish|post|upload|merge|deploy|ship|release|push|public|live|tweet|share|send|schedule|broadcast|submit|launch|go\s+ahead|lift|clear|remove|drop)\b/iu.test(
      source,
    )
  ) {
    return lifted;
  }
  for (const clause of splitDirectiveClauses(source)) {
    if (clause.endsWith("?")) continue;
    const match = EXPLICIT_LIFT_PUBLICATION_HOLD.exec(clause);
    if (match === null) continue;
    if (
      /\b(?:not|isn't|is\s+not|aren't|are\s+not)\s+(?:yet\s+)?(?:ready|ok(?:ay)?|cleared|approved)\b/iu.test(
        clause,
      )
    ) {
      continue;
    }
    if (!isAffirmativeClause(clause)) continue;
    collectPublicationHoldActions(match[0], lifted);
  }
  for (const action of held.actions) {
    lifted.delete(action);
  }
  return lifted;
}

export function isExplicitLiftPublicationHoldText(raw: string): boolean {
  return extractExplicitLiftPublicationHoldActions(raw).size > 0;
}

export function isExplicitResumeOrWidenText(
  raw: string,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0 || (options?.skipStopCheck !== true && isStopOrPauseText(text))) {
    return false;
  }
  const pubStripped = stripPublicationHoldClauses(text);
  if (pubStripped.hasPublicationHold && pubStripped.text.length === 0) return false;
  const cleaned = stripFinishLineThenStop(pubStripped.hasPublicationHold ? pubStripped.text : text);
  return splitDirectiveClauses(cleaned).some(
    (clause) => EXPLICIT_RESUME_OR_WIDEN_WORK.test(clause) && isAffirmativeClause(clause),
  );
}

export function isNewWorkAssignmentText(
  raw: string,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0 || (options?.skipStopCheck !== true && isStopOrPauseText(text))) {
    return false;
  }
  const pubStripped = stripPublicationHoldClauses(text);
  if (pubStripped.hasPublicationHold && pubStripped.text.length === 0) return false;
  const cleaned = stripFinishLineThenStop(pubStripped.hasPublicationHold ? pubStripped.text : text);
  return splitDirectiveClauses(cleaned).some(
    (clause) =>
      (NEW_WORK_ASSIGNMENT_DIRECTIVE.test(clause) || STOP_PRODUCT_BEHAVIOR_GERUND.test(clause)) &&
      isAffirmativeClause(clause),
  );
}

const PURE_GREETING_OR_ACK =
  /^(?:hi|hello|hey|yo|morning|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ty|ok|okay|alright|all\s+right|sure|cool|great|nice|awesome|perfect|got\s+it|understood|noted|sounds\s+good|makes\s+sense|lgtm|ping|test)(?:[\s,!.:—–-]+(?:there|everyone|all|again|team|persi|thanks|thank\s+you|thx|ty|ok|okay))?\s*[!.]*$/iu;

export function isPureAcknowledgmentText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  return text.length > 0 && PURE_GREETING_OR_ACK.test(text);
}

export function isOrdinaryInitialWorkBriefText(raw: string): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0 || PURE_GREETING_OR_ACK.test(text)) return false;
  if (isStopOrPauseText(text) || isSideQuestionText(text) || isReadOnlyOrReviewRequestText(text)) {
    return false;
  }
  if (
    extractExcludedIncrementTaskKeys(text).size > 0 &&
    extractAssignedIncrementTaskKeys(text).size === 0 &&
    !WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(text) &&
    !isNewWorkAssignmentText(text, { skipStopCheck: true })
  ) {
    return false;
  }
  return !isLimitedNonIncrementDirectiveText(text);
}

const BARE_AFFIRMATIVE_GO_AHEAD =
  /^\s*(?:(?:yes|yep|yeah|ok(?:ay)?|alright|all\s+right|sure|great|cool|nice|perfect|sounds\s+good|makes\s+sense|approved|lgtm)(?:[\s,!.:—–-]+(?:please|pls|plz))?[\s,!.:—–-]+)*(?:yes|yep|yeah|approved|lgtm|go(?:\s+(?:ahead|for\s+it|on))?|do\s+it|proceed|continue|resume|keep\s+going)(?:[\s,!.:—–-]+(?:please|pls|plz|thanks|thank\s+you))?\s*[!.]*$/iu;

export function isBareAffirmativeGoAheadText(
  raw: string,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizeApostrophes(raw.trim());
  if (text.length === 0 || !BARE_AFFIRMATIVE_GO_AHEAD.test(text)) return false;
  return options?.skipStopCheck === true || !isStopOrPauseText(text);
}

const STEERING_FOLLOWUP_CLAUSE =
  /^(?:(?:ok(?:ay)?|alright|sure|great|also|and|btw|by\s+the\s+way|note|please|just|actually|oh)[\s,!.:—–-]+)*(?:(?:use|switch\s+to|keep\s+using)\s+(?!what\s+(?:we|you)\s+have\b)[^.!?;—–\n]{1,120}|keep\s+(?:the\s+(?:existing|current|same|build)|it|this|that)\b[^.!?;—–\n]{0,100}|keep\s+the\s+(?!(?:rest|other|remaining|work|tasks?|increment|pr|pull\s+request|code(?:base)?|repo(?:sitory)?|branch|files?|everything|all)\b)[a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,4}\s+(?:as\s+(?:it\s+is|they\s+are|is)|as-is|unchanged|untouched|intact)\b|preserve\s+[^.!?;—–\n]{1,100}|(?:make\s+sure|ensure)\s+(?!nothing\s+else\b|no\s+(?:other|further|more)\b)[^.!?;—–\n]{1,120}|(?:the|this|that)\s+[a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,6}\s+(?:(?:should|must|needs?\s+to)\s+(?:be|have|use|show|render|display|stay|remain|return|support|match|accept|look)\s+(?!(?:stopped|paused|halted|held|on\s+hold|wait|waiting|cancel(?:l)?ed|aborted|left\s+alone|deferred|postponed)\b)[^.!?;—–\n]{1,80}|(?:looks?\s+(?:wrong|broken|off|weird|misaligned|clipped|cut\s+off|bad)|is\s+(?:broken|wrong|missing|failing|misaligned|clipped|overlapping|slow|empty|blank)|(?:does\s+nothing|doesn't\s+do\s+anything|isn't\s+doing\s+anything)|(?:doesn't|does\s+not|isn't|is\s+not)\s+(?:work|working|render|rendering|load|loading|show|showing|update|updating|match|matching|compile|compiling|pass|passing)|fails?|crashes?|throws?)(?:\s+[^.!?;—–\n]{1,80})?))[.!]*$/iu;

const NON_STEERING_TRAILING_CLAUSE_SPLIT =
  /(?:(?<=[.!?])\s+|\n+|[;—–]+\s*|,\s+(?!not\s+\S+\s*[.!]*$)(?=(?:i(?:'|\s)|we(?:'|\s)|you(?:'|\s)|that(?:'|\s)|nothing\b|no\b|don't\b|do\s+not\b|never\b|leave\b|close\b|end\b|call\b|wrap\b|stop\b|pause\b|skip\b|drop\b|just\b|only\b|and\b|but\b))|\s+(?:and|then)\s+(?=(?:call\s+it\b|close\b|end\b|finish\b|wrap\b|leave\b|skip\b|drop\b|park\b|stop\b|pause\b|halt\b|preserve\b|keep\b|use\b|switch\b|make\s+sure\b|ensure\b|i(?:'|\s)|we(?:'|\s)|don't\b|do\s+not\b)))/iu;

const STEERING_CLAUSE_DISQUALIFIER =
  /\b(?:nothing\s+else|no\s+(?:other|further|more)\s+(?:changes?|edits?|work|tasks?)|what\s+(?:we|you)\s+have|call\s+(?:it|this|that)\s+(?:done|good|finished|complete|a\s+wrap|a\s+day)|(?:i|we)\s+(?:do\s+not|don't|won't|will\s+not)\s+need)\b/iu;

export function isSteeringFollowupText(
  raw: string,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0) return false;
  if (options?.skipStopCheck !== true && isStopOrPauseText(text)) return false;
  const clauses = text
    .split(NON_STEERING_TRAILING_CLAUSE_SPLIT)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  if (clauses.length === 0) return false;
  let steeringCount = 0;
  for (const clause of clauses) {
    if (STEERING_CLAUSE_DISQUALIFIER.test(clause)) return false;
    if (STEERING_FOLLOWUP_CLAUSE.test(clause)) {
      steeringCount += 1;
      continue;
    }
    if (isPureAcknowledgmentText(clause)) continue;
    return false;
  }
  return steeringCount > 0;
}

const INFORMATIONAL_NOTE_DISQUALIFIER =
  /\b(?:don't|do\s+not|didn't|did\s+not|won't|will\s+not|can't|cannot|no\s+need|no\s+more|nothing\s+(?:else|more)|that(?:'ll|'s|\s+will|\s+is)\s+(?:be\s+)?(?:all|it|enough)|enough\b|put\s+a\s+pin|leave\s+(?:it|this|that|the\s+rest)|let\s+me\s+(?:review|check|look|see|approve|decide)|want\s+to\s+(?:review|check|look|see|approve|inspect)|need\s+to\s+(?:review|check|look|see|approve|talk|discuss|think)|before\s+(?:you|we|continuing|proceeding|moving\s+on)|wait(?:ing)?\s+(?:for|on|until)|hold\s+(?:off|on|up)|not\s+(?:now|yet|today)|for\s+now|later\b|tomorrow\b|next\s+(?:week|sprint|time|session)|i(?:'ll|\s+will|'m\s+going\s+to)\s+(?:take|do|handle|finish|complete|review|check|continue)|(?:we(?:'re|\s+are)|i(?:'m|\s+am)|that(?:'s|\s+is)|all)\s+(?:done|finished|good|set)|done\s+for\s+(?:now|today)|call\s+it\s+(?:done|good|a\s+day|a\s+wrap))\b/iu;

const INFORMATIONAL_NOTE_CLAUSE = new RegExp(
  [
    "^(?:(?:ok(?:ay)?|alright|sure|also|and|btw|by\\s+the\\s+way|fyi|note|quick\\s+note|heads\\s+up|",
    "just\\s+(?:fyi|a\\s+note|so\\s+you\\s+know)|for\\s+(?:context|reference|info))[\\s,!.:—–-]+)*",
    "(?:(?:i|we)\\s+(?:just\\s+|already\\s+)?(?:renamed|moved|copied|created|added|updated|edited|changed|modified|",
    "replaced|swapped|fixed|patched|pushed|committed|merged|rebased|pulled|fetched|deleted|removed|dropped|",
    "cleaned\\s+up|uploaded|downloaded|installed|uninstalled|upgraded|downgraded|configured|set(?:\\s+up)?|",
    "enabled|disabled|started|restarted|rebuilt|deployed|published|put|placed|saved|stored|wrote|imported|",
    "exported|linked|unlinked|mounted|unmounted|granted|rotated|refreshed|populated|seeded|migrated|switched|",
    "pointed|checked\\s+in|opened|closed|approved|signed\\s+off(?:\\s+on)?)\\b[^?\\n]{1,180}|",
    "(?:(?:the|this|that|our|my|its|their)\\s+[a-z0-9_./-]+(?:\\s+[a-z0-9_./-]+){0,5}|",
    "it(?:'s|\\s+is)|they(?:'re|\\s+are)|there(?:'s|\\s+is|\\s+are)|here(?:'s|\\s+is|\\s+are)|",
    "[a-z0-9_./-]+/[a-z0-9_./-]+)\\s+(?:is|are|was|were|lives?|sits?|resides?|points?\\s+to|maps?\\s+to|",
    "uses?|runs?\\s+on|listens?\\s+on|changed(?:\\s+to)?|moved(?:\\s+to)?|renamed(?:\\s+to)?)\\s+[^?\\n]{1,180})[.!]*$",
  ].join(""),
  "iu",
);

const EXPLICIT_FYI_NOTE_CLAUSE =
  /^(?:fyi|note|quick\s+note|heads\s+up|just\s+(?:fyi|a\s+note|so\s+you\s+know)|for\s+(?:context|reference|info)|btw|by\s+the\s+way)[\s,:—–-]+[a-z0-9_./"'`({[][^?\n]{2,180}[.!]*$/iu;

export function isInformationalNoteFollowupText(
  raw: string,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0 || text.endsWith("?")) return false;
  if (options?.skipStopCheck !== true && isStopOrPauseText(text)) return false;
  if (
    hasUnnegatedStopPauseOrHoldWord(text) ||
    isReadOnlyOrReviewRequestText(text) ||
    isLimitedNonIncrementDirectiveText(text) ||
    INFORMATIONAL_NOTE_DISQUALIFIER.test(text)
  ) {
    return false;
  }
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  if (sentences.length === 0) return false;
  let infoCount = 0;
  for (const sentence of sentences) {
    if (INFORMATIONAL_NOTE_CLAUSE.test(sentence) || EXPLICIT_FYI_NOTE_CLAUSE.test(sentence)) {
      infoCount += 1;
      continue;
    }
    if (
      isPureAcknowledgmentText(sentence) ||
      isSteeringFollowupText(sentence, { skipStopCheck: true })
    ) {
      continue;
    }
    return false;
  }
  return infoCount > 0;
}

const DECLINING_OR_NARROWING_CARD_ANSWER =
  /^(?:no|nope|nah|not\s+(?:yet|now|today)|decline|cancel|abort|skip|later|defer|pause|wait|hold(?:\s+(?:off|on|it|for\s+now))?|stop(?:\s+here)?|finish\s+here|end\s+here|only\b|just\b|(?:keep|leave|save)\s+the\s+rest\b|(?:do\s+not|don't)(?=\s|$|[.,!?;—–-])(?!\s+(?:stop|pause|halt|wait|hold|ask|worry|skip|defer|postpone|cancel|abort)\b)|do\s+nothing\b|good\s+enough\b)/iu;

export function isAffirmativeOrChoiceCardAnswerText(raw: string): boolean {
  const text = normalizeApostrophes(raw.trim());
  if (text.length === 0 || isStopOrPauseText(text)) return false;
  if (isLimitedNonIncrementDirectiveText(text) || isReadOnlyOrReviewRequestText(text)) {
    return false;
  }
  if (DECLINING_OR_NARROWING_CARD_ANSWER.test(text)) return false;
  for (const part of text.split(/\s*\/\s*|\n+/u)) {
    const value = part.replace(/^[^:/\n]{1,60}:\s*/u, "").trim();
    if (value.length === 0) continue;
    if (isStopOrPauseText(value) || DECLINING_OR_NARROWING_CARD_ANSWER.test(value)) {
      return false;
    }
  }
  return true;
}

const PLAN_OR_SPEC_ONLY_DIRECTIVE =
  /^(?:(?:ok(?:ay)?|alright|sure|now|then|please)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|please|just|let's|lets)\s+)*(?:plan\b|\/sw-increment\b|(?:create|scaffold|draft|init(?:ialize)?|open|start)\s+(?:the\s+|a\s+|an\s+|this\s+|new\s+)?increment(?:\s+#?\d{4,8}[a-z]?(?:-[a-z0-9-]{1,80})?)?(?=\s*(?:$|[.,!?;—–-]|\b(?:with|for|spec|plan|tasks?|and\s+(?:show|write|draft|outline|give|present|share|send|return|report|stop|wait|pause|plan))\b))|(?:write|draft|create|update|edit|revise|modify|add\s+to|expand|refine|rewrite|outline|sketch|prepare)\s+(?:the\s+|a\s+|an\s+|this\s+)?(?:plan|spec|specification|design|proposal|rfc|outline|notes?|summary|doc(?:ument|s)?|readme|changelog|analysis|review|audit|report)\b)/iu;

const IMPLEMENTATION_BEYOND_PLAN_OR_SPEC =
  /\b(?:implement|code|fix|patch|refactor|migrate|ship|merge|deploy|build\s+(?:the\s+)?(?:feature|app|code|increment)|(?:complete|finish)\s+(?:the\s+|this\s+)?(?:increment|tasks?|implementation))\b/iu;

const TRAILING_ONLY_DIRECTIVE =
  /^(?:(?:ok(?:ay)?|alright|sure|now|then|please|just)[\s,!.:—–-]+)*(?:(?:for|in|on|regarding|re:?)\s+(?:the\s+|this\s+)?increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?[\s,:—–-]+)?(?:(?:can\s+you|could\s+you|would\s+you|please|just|let's|lets)\s+)*(?:update|edit|modify|change|fix|patch|write|draft|add|remove|delete|rename|move|format|lint|check|run|test|build|bump|touch|refactor|clean\s+up|revert|restore|tweak|adjust|polish|repair|resolve|implement|do)\b[^.!?\n]{1,100}\bonly\s*[.!?]*$/iu;

const LEADING_OR_OBJECT_ONLY_DIRECTIVE =
  /^(?:(?:ok(?:ay)?|alright|sure|now|then|please)[\s,!.:—–-]+)*(?:(?:for|in|on|regarding|re:?)\s+(?:the\s+|this\s+)?increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?[\s,:—–-]+)?(?:(?:can\s+you|could\s+you|would\s+you|please|let's|lets)\s+)*(?:(?:just|only)\s+(?:update|edit|modify|change|fix|patch|write|draft|add|remove|delete|rename|move|format|lint|check|run|test|build|bump|touch|refactor|clean\s+up|revert|restore|tweak|adjust|polish|repair|resolve|implement|do)(?!\s+(?:it|this|that|everything|all|increment\b|the\s+(?:rest|remaining|increment|whole|full)\b))|(?:update|edit|modify|change|fix|patch|write|draft|add|remove|delete|rename|move|format|lint|check|run|test|build|bump|touch|refactor|clean\s+up|revert|restore|tweak|adjust|polish|repair|resolve|implement|do)\s+(?:only|just)(?!\s+(?:if|when|after|before|until|because|for\s+now\s+and\s+continue|(?:the\s+(?:whole\s+|full\s+)?)?increment)\b))\b/iu;

const PARTIAL_INCREMENT_SCOPE_DIRECTIVE = new RegExp(
  [
    "(?:(?<!\\b(?:every|all|each|entire|whole)\\s+)\\b(?:the\\s+)?(?:[a-z0-9_-]{1,32}\\s+){0,2}",
    "(?:part|parts|half|portion|piece|side|slice|subset|section|layer|module|component)\\s+of\\s+(?:the\\s+|this\\s+|that\\s+)?increment\\b|",
    "\\b(?:is|are|will\\s+be|'s|'re)\\s+(?:being\\s+)?(?:done|handled|built|implemented|worked\\s+on|covered|owned|taken|completed|finished|tackled)\\s+",
    "(?:elsewhere|separately|in\\s+another\\s+(?:thread|pr|pull\\s+request|increment|session|lane|branch)|by\\s+another\\s+(?:worker|thread|agent|person|team|lane))\\b|",
    "\\b(?:but|except)\\s+only(?!\\s+(?:if|when|after|before|until|because)\\b)\\s+(?:the\\s+)?[a-z0-9_-]+)",
  ].join(""),
  "iu",
);

export function isLimitedNonIncrementDirectiveText(raw: string): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0) return false;
  if (PLAN_OR_SPEC_ONLY_DIRECTIVE.test(text) && !IMPLEMENTATION_BEYOND_PLAN_OR_SPEC.test(text)) {
    return true;
  }
  const hasExplicitTaskIds = extractAssignedIncrementTaskKeys(text).size > 0;
  if (!hasExplicitTaskIds && TRAILING_ONLY_DIRECTIVE.test(text)) {
    return true;
  }
  if (
    !hasExplicitTaskIds &&
    !WHOLE_INCREMENT_ASSIGNMENT_FOR_FINISH_LINE.test(text) &&
    LEADING_OR_OBJECT_ONLY_DIRECTIVE.test(text)
  ) {
    return true;
  }
  if (!hasExplicitTaskIds && PARTIAL_INCREMENT_SCOPE_DIRECTIVE.test(text)) {
    return true;
  }
  return false;
}

export function isPlanOrDocOnlyEditText(text: string): boolean {
  return PLAN_OR_DOC_ONLY_EDIT.test(text);
}

export function isReadOnlyLimitText(text: string): boolean {
  return READ_ONLY_LIMIT_PHRASE.test(text);
}

export function messageTextNamesDifferentIncrement(
  raw: string,
  incrementId?: string | undefined,
): boolean {
  const boundNum = boundIncrementNumber(incrementId);
  if (boundNum === null) return false;
  const namedNums = extractNamedIncrementNumbers(raw);
  return namedNums.size > 0 && !namedNums.has(boundNum);
}

export function messageTextTargetsIncrementOrTasks(
  raw: string,
  incrementId?: string | undefined,
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0) return false;
  if (messageTextNamesDifferentIncrement(text, incrementId)) return false;
  if (extractScopedTaskKeys(text).size > 0) return true;
  if (/\bincrement\b|(?:^|[^\p{L}\p{N}_])инкремент(?=$|[^\p{L}\p{N}_])/iu.test(text)) return true;
  if (incrementId !== undefined) {
    const boundNum = boundIncrementNumber(incrementId);
    if (text.toLowerCase().includes(incrementId.toLowerCase())) return true;
    if (boundNum !== null && new RegExp(`\\b${boundNum}\\b`, "iu").test(text)) return true;
  }
  return false;
}

const INCREMENT_IMPLEMENTATION_DIRECTIVE =
  /(?:^|[.!?;—–-]\s*)(?:(?:ok(?:ay)?|alright|all\s+right|great|cool|understood|noted|sure|yes|yeah|yep|actually|now|next|then|and|also|plus)[\s,!.:—–-]+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you|please|just|go\s+ahead\s+and|let's|lets|use\s+)\s*)*(?:(?:implement|finish|complete|build|deliver|execute|carry\s+out|tackle|work\s+(?:on|through)|push\s+through|pick\s+up|take\s+over|own|do|ship|run|реализуй(?:те)?|выполни(?:те)?|закончи(?:те)?|заверши(?:те)?|сделай(?:те)?)\s+(?:(?:the\s+(?:whole\s+|full\s+|entire\s+|remaining\s+)?|this\s+|that\s+)?(?:increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?(?!\s+(?:spec|plan|doc|docs|readme|notes?|report|summary|status|audit|review)\b)|инкремент(?:\s+#?\d{4,}[a-z]?)?)|(?:the\s+)?(?:remaining|rest\s+of\s+the)\s+(?:increment|tasks?|work)\b)|\/sw-(?:do|auto|team-lead)\b|(?:your|this\s+thread's)\s+(?:job|task|assignment|goal)\s+is\s+(?:the\s+|this\s+)?increment\b|(?:we|i)\s+(?:need|want)\s+(?:the\s+|this\s+)?increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)?)?\s+(?:finished|completed|implemented|built|fixed|shipped|merged|delivered|done)\b)/iu;

export function isIncrementImplementationDirectiveText(
  raw: string,
  incrementId?: string | undefined,
  options?: { readonly skipStopCheck?: boolean | undefined },
): boolean {
  const text = normalizePolicyText(raw);
  if (text.length === 0) return false;
  if (options?.skipStopCheck !== true && isStopOrPauseText(text)) return false;
  if (isLimitedNonIncrementDirectiveText(text) || isReadOnlyOrReviewRequestText(text)) return false;
  if (messageTextNamesDifferentIncrement(text, incrementId)) return false;
  if (extractAssignedIncrementTaskKeys(text).size > 0) return true;
  const pubStripped = stripPublicationHoldClauses(text);
  if (pubStripped.hasPublicationHold && pubStripped.text.length === 0) return false;
  const cleaned = stripFinishLineThenStop(pubStripped.hasPublicationHold ? pubStripped.text : text);
  if (
    !splitDirectiveClauses(cleaned).some(
      (clause) => INCREMENT_IMPLEMENTATION_DIRECTIVE.test(clause) && isAffirmativeClause(clause),
    )
  ) {
    return false;
  }
  return (
    messageTextTargetsIncrementOrTasks(text, incrementId) ||
    /\/sw-(?:do|auto|team-lead)\b/iu.test(text)
  );
}

const NEGATED_STOP_WORD_PHRASE =
  /\b(?:(?:do\s+not|don't|never|no\s+need\s+to|(?:do\s+not|don't)\s+need\s+to|without(?:\s+having)?\s+to)\s+(?:stop|pause|halt|hold(?:\s+off)?|wait|cancel|abort|freeze|defer|postpone)|(?:defer|postpone|skip|pause|stop|halt|cancel|abort|hold(?:\s+off\s+on)?)\s+(?:nothing|none))\b/giu;

const LIFT_STOP_OR_HOLD_PHRASE =
  /\b(?:lift|clear|remove|end|override|ignore)\s+(?:the\s+|my\s+|that\s+|this\s+)?(?:stop|hold|pause)\b/giu;

const UNNEGATED_STOP_PAUSE_OR_HOLD_WORD = new RegExp(
  [
    "\\b(?:stop(?:ping)?|paus(?:e|ing)|halt(?:ing)?|cancel(?:ing|ling)?|abort(?:ing)?|freez(?:e|ing)|",
    "suspend(?:ing)?|shelv(?:e|ing)|abandon(?:ing)?|postpon(?:e|ing)|defer(?:ring)?|",
    "(?:stopped|paused|halted|cancel(?:l)?ed|aborted|frozen|suspended|shelved|abandoned|postponed|deferred)",
    "(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:this|the|that|it|everything|all|here|now|for\\s+(?:now|today|tonight))\\b))|",
    "(?:(?:and|then)\\s+)?(?:wait|hold)(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:right\\s+(?:here|there|now)|here|there|now|for\\s+(?:now|today|tonight)|please|pls|plz)\\b))|",
    "on\\s+hold|a\\s+hold\\s+on|hold\\s+(?:off|on(?!\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+|each\\s+|every\\s+)?",
    "(?:(?:last|first|final|opening|closing|end|title|next|previous|current|same|still|freeze)\\s+)?",
    "(?:frames?|shots?|clips?|scenes?|cards?|slides?|images?|stills?|beats?|notes?)\\b)|it(?=\\s*(?:$|[.,!?;\u2014\u2013-](?=$|\\s|[\"')\\]])|\\b(?:here|there|now|for\\s+(?:now|today|tonight)|right\\s+there|please|pls|plz)\\b))|this|that|everything|the\\s+(?:work|task|increment|pr|other|remaining|rest)))\\b",
  ].join(""),
  "iu",
);

const BLOCKER_OR_FAILURE_CONDITION = [
  "(?:you\\s+(?:are\\s+(?:blocked|stuck|unsure|uncertain)|get\\s+(?:blocked|stuck)|",
  "hit\\s+(?:a\\s+)?(?:blocker|wall|error|failure|issue|problem|limit)|",
  "run\\s+into\\s+(?:a\\s+)?(?:blocker|error|failure|issue|problem)|",
  "encounter\\s+(?:a\\s+)?(?:blocker|error|failure|issue|problem)|",
  "(?:cannot|can't)\\s+(?:proceed|continue|resolve|fix|verify|access|authenticate))|",
  "(?:you\\s+are\\s+)?(?:blocked|stuck)|something\\s+(?:breaks|fails|goes\\s+wrong)|",
  "(?:a\\s+|any\\s+|the\\s+)?(?:real\\s+|genuine\\s+|hard\\s+)?(?:blocker|error|failure)s?(?:\\s+(?:occurs?|happens?|blocks?))?|",
  "(?:a\\s+|any\\s+|the\\s+)?(?:unit\\s+|integration\\s+|e2e\\s+)?(?:tests?|checks?|builds?|lint(?:ing)?|typecheck|ci|jobs?|steps?|commands?|verification|verify|suites?|migrations?)\\s+(?:fails?|errors?|breaks?|(?:is|are)\\s+(?:failing|broken|red)))",
].join("");

const CONDITIONAL_STOP_ACTION =
  "(?:stop|pause|halt|wait)(?:\\s+(?:here|there|immediately|work(?:ing)?))?(?:\\s+and\\s+(?:report(?:\\s+back)?|ask(?:\\s+me)?|tell\\s+me|let\\s+me\\s+know|notify(?:\\s+me)?|ping(?:\\s+me)?|escalate|flag(?:\\s+it)?|explain|summarize|summarise|check\\s+(?:in\\s+)?with\\s+me|wait(?:\\s+for\\s+me)?))?";

const CONDITIONAL_BLOCKER_STOP_CLAUSE = new RegExp(
  [
    `(?:(?:^|[.!?;\\u2014\\u2013\\n]\\s*(?:[-*•·]\\s+)?|\\b(?:and|but)\\s+)(?:if|when)\\s+${BLOCKER_OR_FAILURE_CONDITION}(?:\\s+(?:on|by)\\s+(?:[a-z0-9_-]+\\s+){0,3}[a-z0-9_-]+)?(?:\\s*,\\s*|\\s+)(?:then\\s+)?(?:please\\s+)?\\b${CONDITIONAL_STOP_ACTION}(?:\\s+(?:the\\s+(?:error|failure|blocker|issue|problem)|it|to\\s+me|with\\s+me))?(?=$|[^\\p{L}\\p{N}_])|`,
    `(?:^|[.!?;\\u2014\\u2013\\n]\\s*(?:[-*•·]\\s+)?|\\b(?:and|but)\\s+)(?:please\\s+)?\\b${CONDITIONAL_STOP_ACTION}\\s+(?:only\\s+)?(?:if|when)\\s+${BLOCKER_OR_FAILURE_CONDITION}(?=$|[^\\p{L}\\p{N}_]))`,
  ].join(""),
  "giu",
);

const UI_OR_CODE_STOP_ACTION =
  /\b(?:(?:cancel(?:ing|ling)?|abort(?:ing)?|paus(?:e|ing)|stop(?:ping)?|halt(?:ing)?|freez(?:e|ing)|suspend(?:ing)?)\s+(?:the\s+|a\s+|an\s+|this\s+|that\s+|any\s+|in-?flight\s+|pending\s+|active\s+|current\s+)?(?:requests?|jobs?|uploads?|downloads?|streams?|animations?|timers?|intervals?|polls?|polling|subscriptions?|connections?|sockets?|fetches?|queries?|renders?|audio|video|playback|recording|notifications?|toasts?|modals?|dialogs?|banners?|buttons?|clicks?|events?)|(?:clicks?|clicking|press(?:es|ing)?|taps?|tapping|hits?|hitting|selects?|selecting|triggers?|triggering|calls?|calling|handles?|handling|supports?|supporting|adds?|adding|implements?|implementing|shows?|showing|renders?|rendering|displays?|displaying|tests?|testing|named|labeled|labelled)\s+(?:the\s+|a\s+|an\s+)?(?:stop|pause|halt|cancel|abort|hold|freeze|suspend))\b/giu;

const BUG_OR_BEHAVIOR_STOP_DESCRIPTION =
  /\b(?:bug|issue|case|regression|scenario|problem|behavior|behaviour|where|when\s+(?:a|an|the)\s+[a-z0-9_-]+)\b[^.!?;—–\n]{0,50}\b(?:stopped|paused|halted|cancel(?:l)?ed|aborted|frozen|suspended)\b/giu;

const UI_STOP_WORD_LIST_NOUN =
  /\b(?:start|play|stop|pause|halt|cancel|abort|resume|record|mute|retry|close|open|save|edit|delete|submit|reset|refresh|reload)(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|\/)\s+)(?:start|play|stop|pause|halt|cancel|abort|resume|record|mute|retry|close|open|save|edit|delete|submit|reset|refresh|reload))+\s+(?:buttons?|icons?|links?|tabs?|menus?|controls?|states?|events?|actions?|handlers?|signals?|flags?|toggles?|switches?|keys?|shortcuts?|endpoints?|(?:must|should|need\s+to)\s+(?:work|pass|succeed|render|function)|are\s+(?:broken|missing|disabled))\b/giu;

const INTERROGATIVE_STATUS_SENTENCE =
  /(?:^|[.!?\n]\s*)(?:why|how|what|when|where|did|have|has|had|were|was|are|is)\b[^.!?\n]*\?/giu;

const PRODUCT_SPEC_STOP_CLAUSE = new RegExp(
  [
    "(?:\\b(?:the|this|that|our|a|an)\\s+)?",
    "(?:app|application|worker|server|service|daemon|scheduler|orchestrator|runtime|engine|controller|client|browser|ui|system|module|component|feature|bot|cron|queue|monitor|watcher|handler|code|it)\\s+",
    "(?:must|should|will|shall|can|needs?\\s+to|has\\s+to|to)\\s+",
    "(?:stop|pause|halt|cancel|abort|freeze|suspend|defer|postpone)\\b[^.!?;—–\\n]{0,60}|",
    "\\b(?:suspend|pause|freeze|halt|cancel|abort|stop)(?:s|ing|ed)?\\s+",
    "(?:(?:the|a|an|this|that|any|all|every|their|its|our)\\s+)?",
    "(?:idle|stale|inactive|old|orphaned|zombie|background|in-?flight|pending|queued|active|running|failed|stuck|blocked|timed[- ]?out|long[- ]?running)\\s+",
    "(?:threads?|workers?|jobs?|tasks?|runs?|sessions?|processes?|connections?|requests?|tabs?|windows?|containers?|instances?|agents?|timers?|sync\\s+jobs?)\\b",
  ].join(""),
  "giu",
);

const PAST_CONTEXT_STOP_CLAUSE =
  /\b(?:the\s+|a\s+|an\s+|that\s+|this\s+)?(?:previous|prior|last|earlier|old|other|another|first|initial)\s+(?:worker|agent|thread|run|session|attempt|turn|job|build|deploy|release|step|pass|commit|pr|developer|engineer|user|process|script)\s+(?:stopped|paused|halted|cancel(?:l)?ed|aborted|froze|suspended|abandoned|shelved|postponed|deferred)\b[^.!?;—–\n]{0,60}/giu;

const STOP_AND_FIX_INSTRUCTION =
  /\b(?:stop|pause|halt)\s+and\s+(?:fix|repair|debug|resolve|diagnose|investigate|clean\s+up|patch|correct|address|handle|retry|re-?run)\b/giu;

const UI_OR_CODE_STOP_NOUN_GLOBAL = new RegExp(
  UI_OR_CODE_STOP_NOUN.source.replace(/^\^/, "\\b"),
  "giu",
);
const TECHNICAL_STOP_OBJECT_GLOBAL = new RegExp(
  TECHNICAL_STOP_OBJECT.source.replace(/^\^/, "\\b"),
  "giu",
);
const STOP_PRODUCT_BEHAVIOR_GERUND_GLOBAL = new RegExp(
  STOP_PRODUCT_BEHAVIOR_GERUND.source.replace(/^\^/, "\\b"),
  "giu",
);
const STOP_HABIT_OR_IMMEDIATE_RESUME_GLOBAL = new RegExp(
  STOP_HABIT_OR_IMMEDIATE_RESUME.source.replace(/^\^/, "\\b"),
  "giu",
);

export function hasUnnegatedStopPauseOrHoldWord(raw: string): boolean {
  const rawText = normalizePolicyText(raw);
  if (rawText.length === 0 || !UNNEGATED_STOP_PAUSE_OR_HOLD_WORD.test(rawText)) return false;
  const pubStripped = stripPublicationHoldClauses(rawText);
  if (pubStripped.hasPublicationHold && pubStripped.text.length === 0) return false;
  let cleaned = stripFinishLineThenStop(
    pubStripped.hasPublicationHold ? pubStripped.text : rawText,
  );
  if (ANY_INCREMENT_TASK_TOKEN.test(cleaned)) {
    for (const pattern of EXCLUDED_TASK_PATTERNS) {
      cleaned = cleaned.replace(pattern, " ");
    }
  }
  cleaned = cleaned
    .replace(INTERROGATIVE_STATUS_SENTENCE, " ")
    .replace(EXCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(NEGATED_STOP_WORD_PHRASE, " ")
    .replace(LIFT_STOP_OR_HOLD_PHRASE, " ")
    .replace(CONDITIONAL_BLOCKER_STOP_CLAUSE, " ")
    .replace(UI_STOP_WORD_LIST_NOUN, " ")
    .replace(UI_OR_CODE_STOP_ACTION, " ")
    .replace(PRODUCT_SPEC_STOP_CLAUSE, " ")
    .replace(PAST_CONTEXT_STOP_CLAUSE, " ")
    .replace(STOP_AND_FIX_INSTRUCTION, " ")
    .replace(BUG_OR_BEHAVIOR_STOP_DESCRIPTION, " ")
    .replace(UI_OR_CODE_STOP_NOUN_GLOBAL, " ")
    .replace(TECHNICAL_STOP_OBJECT_GLOBAL, " ")
    .replace(STOP_PRODUCT_BEHAVIOR_GERUND_GLOBAL, " ")
    .replace(STOP_HABIT_OR_IMMEDIATE_RESUME_GLOBAL, " ");
  return UNNEGATED_STOP_PAUSE_OR_HOLD_WORD.test(cleaned);
}

const UNRESOLVED_INITIAL_HOLD_CLAUSE =
  /\b(?:is|are|remains?)\s+(?:currently\s+|still\s+)?(?:on\s+hold|paused|held|deferred|postponed|shelved|parked|frozen|not\s+(?:yet\s+)?approved)\b/iu;

export function hasUnresolvedInitialHoldClause(raw: string): boolean {
  const rawText = normalizePolicyText(raw);
  if (rawText.length === 0 || !UNRESOLVED_INITIAL_HOLD_CLAUSE.test(rawText)) return false;
  const pubStripped = stripPublicationHoldClauses(rawText);
  if (pubStripped.hasPublicationHold && pubStripped.text.length === 0) return false;
  let cleaned = stripFinishLineThenStop(
    pubStripped.hasPublicationHold ? pubStripped.text : rawText,
  );
  if (ANY_INCREMENT_TASK_TOKEN.test(cleaned)) {
    for (const pattern of EXCLUDED_TASK_PATTERNS) {
      cleaned = cleaned.replace(pattern, " ");
    }
  }
  cleaned = cleaned
    .replace(INTERROGATIVE_STATUS_SENTENCE, " ")
    .replace(NEGATED_STOP_WORD_PHRASE, " ")
    .replace(LIFT_STOP_OR_HOLD_PHRASE, " ")
    .replace(CONDITIONAL_BLOCKER_STOP_CLAUSE, " ")
    .replace(PRODUCT_SPEC_STOP_CLAUSE, " ")
    .replace(PAST_CONTEXT_STOP_CLAUSE, " ")
    .replace(BUG_OR_BEHAVIOR_STOP_DESCRIPTION, " ");
  return UNRESOLVED_INITIAL_HOLD_CLAUSE.test(cleaned);
}
