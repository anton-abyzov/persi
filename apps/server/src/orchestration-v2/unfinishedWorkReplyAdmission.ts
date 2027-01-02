import { type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { reportWaitReason } from "@specweave-studio/shared/reportDocument";

export function normalizeApostrophes(text: string): string {
  return text
    .replaceAll(/[\u2018\u2019]/gu, "'")
    .replaceAll(/[ \t]{2,}/gu, " ")
    .replaceAll(/[ \t]?\r?\n[ \t]?/gu, "\n")
    .replaceAll(/\n{3,}/gu, "\n\n");
}

export const NAMED_INCREMENT_REF =
  /(?:\b(?:increment(?:\s+#?)?|inc\s+#?|\/sw-(?:do|done|increment|auto|team-lead|ship|review|fix)\s+#?)\s*(\d{4,}[a-z]?)\b|(?:^|[^\p{L}\p{N}_])инкремент(?:\s+#?)?\s*(\d{4,}[a-z]?)(?=$|[^\p{L}\p{N}_])|\b(\d{4,}[a-z]?)-[a-z][a-z0-9]*-[a-z0-9-]+\b)/giu;

export function boundIncrementNumber(incrementId: string | undefined): string | null {
  if (incrementId === undefined) return null;
  const match = /^(\d{4,}[a-z]?)(?:-|$)/iu.exec(incrementId.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

const LONG_OPAQUE_REF_TOKEN = /[A-Za-z0-9+/=_-]{256,}/gu;

export function extractNamedIncrementNumbers(raw: string): ReadonlySet<string> {
  const normalized = normalizeApostrophes(raw);
  const text =
    normalized.length > 512 ? normalized.replace(LONG_OPAQUE_REF_TOKEN, "__blob__") : normalized;
  const nums = new Set<string>();
  if (!/\d{4}/u.test(text)) return nums;
  for (const match of text.matchAll(NAMED_INCREMENT_REF)) {
    const num = match[1] ?? match[2] ?? match[3];
    if (num !== undefined) nums.add(num.toLowerCase());
  }
  return nums;
}

export const EXPLICIT_PREMATURE_STOP = new RegExp(
  [
    "\\b(?:(?:i|we|this\\s+(?:run|turn|thread|worker|agent)|my\\s+(?:previous\\s+|last\\s+)?(?:run|turn|reply))\\s+(?:have\\s+|had\\s+)?(?:stopped|paused)\\s+(?:prematurely|early)|",
    "no\\s+(?:further\\s+)?permission\\s+is\\s+needed\\s+to\\s+continue|",
    "(?:i'?m|i\\s+am)\\s+not\\s+blocked\\b[^.!?\\n]{0,90}\\b(?:",
    "(?:stopped|paused)\\s+(?:early|prematurely)|",
    "(?:should|can|ready\\s+to)\\s+(?:continue|keep\\s+going|finish)|",
    "(?<!\\b(?:nothing|none|no|zero)\\s+(?:is\\s+|are\\s+|work\\s+)?)(?:unfinished|incomplete)|",
    "(?<!\\b(?:nothing|none|no|zero)\\s+(?:is\\s+|are\\s+)?)remaining\\s+(?:work|tasks?|chapters?|steps?|items?|edits?)))\\b",
  ].join(""),
  "iu",
);

const EXPLICIT_UNFINISHED_DELIVERABLE = new RegExp(
  [
    "(?<!\\b(?:nothing|none|no|no\\s+(?:work|tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?|edits?|changes?|revisions?))\\s+)\\b(?:remains?\\s+(?:unfinished|incomplete)|(?:(?:the|this|that|my|our|full|entire|remaining|overall|six-chapter|final)\\s+(?:[a-z0-9_-]+\\s+){0,2})?(?:work|task|tasks|t-\\d+|task\\s+\\d+|step\\s+\\d+|phase\\s+\\d+|increment(?:\\s+\\d{4}[a-z]?)?|feature|fix|implementation|migration|refactor|video|film|edit|edits|revision|chapter|chapters|chapter\\s+\\d+|section|sections|sectio",
    "n\\s+\\d+|deliverable|deliverables|tests?|build|verification|pr|pull\\s+request|branch|patch|plan|spec|change|changes|suite|cleanup|update|upgrade|rollout|release|render|export|draft|doc|docs|report|audit|review|scene|scenes|clip|clips|shot|shots|part|parts|item|items|rest|it)\\s+(?:is|are)\\s+(?:still\\s+)?(?:unfinished|incomplete)|(?:isn't|aren't)\\s+(?:yet\\s+)?(?:ready|finished|done|complete)(?:\\s+yet)?(?<=\\byet\\b|\\byet\\s+(?:ready|finished|done|complete))|(?:is|are)\\s+not\\s+(?:yet\\s+(?:ready|finishe",
    "d|done|complete)|(?:ready|finished|done|complete)\\s+yet)|(?:i|we)\\s+(?:still\\s+)?(?:(?:have\\s+not|haven't)\\s+(?:yet\\s+)?(?:finished|completed|done)|(?:did\\s+not|didn't)\\s+(?:yet\\s+)?(?:finish|complete))\\b[^.!?\\n]{0,60}(?:\\byet\\b|\\b(?:the|this|that|these|those|all|my|our)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:work|tasks?|steps?|phases?|items?|parts?|rest|increment|tests?|checks?|suite|changes?|edits?|revisions?|implementation|feature|fix|patch|migration|refactor|video|film|chapters?|sections?|scenes?|clips?|shots?|deliverables?|build|verification|render|export|draft|docs?|report|cleanup)\\b)|(?<!\\bno\\s+)work\\s+remains(?:\\s+(?:on|for|in|to\\s+be\\s+done))?|(?:the\\s+|this\\s+|that\\s+|my\\s+|our\\s+|full\\s+|entire\\s+|remaining\\s+)(?:[a-z0-9_-]+\\s+){0,2}(?:work|task|ta",
    "sks|increment|feature|fix|implementation|migration|refactor|video|film|edit|edits|revision|chapter|chapters|section|sections|deliverable|deliverables|tests?|build|verification)\\s+(?:is|are)\\s+not\\s+(?:yet\\s+)?(?:complete|finished|done)|still\\s+(?:unfinished|incomplete)|(?:i|we)\\s+(?:still\\s+)?(?:need|have)\\s+to\\s+(?:implement|build|finish|complete|do|fix|write|add|update|render|export|run|verify|ship|merge)\\s+(?:t-\\d+|task\\s+\\d+|the\\s+(?:rest|remaining|other|next)\\b|(?:[a-z0-9_-]+\\s+){0,2}(?:tasks?|steps?|phases?|chapters?|sections?|scenes?|clips?|parts?|items?|tests?|files?|edits?|changes?|increment)\\b)|(?:(?:t-\\d+|task\\s+\\d+)(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)(?:t-\\d+|task\\s+\\d+)){0,20}|(?:the\\s+)?(?:remaining\\s+)?(?:tasks?|steps?|phases?|chapters?|sections?|items?))\\s+(?:is|are)\\s+still\\s+(?:open|pending|planned|unstarted|left|remaining|to\\s+do)|(?<!\\b(?:0|zero|no)\\s+)(?:[1-9]\\d*|one|two|three|four|five|six|seven|eight|nine|ten|several|multiple|some)\\s+(?:(?:open|pending|planned|unfinished|incomplete|more|remaining)\\s+)?(?:tasks?|steps?|phases?|chapters?|sections?|scenes?|clips?|(?:work|todo|action|checklist)\\s+items?|deliverables?)\\s+(?:(?:remain|remaining)(?!\\s+(?:in|on|at|inside|within|under|selected|checked|highlighted|visible|displayed|shown|enabled|disabled|cached|stored|saved|after\\s+(?:undo|refresh|reload|reset|login|logout|clicking|restarting))\\b)|are\\s+left|left\\s+to\\s+(?:do|finish|complete|implement|build))|(?<!\\bno\\s+)(?:remaining\\s+(?:work|tasks?|items?|steps?)|(?:^|[.!?\\n]\\s*)remaining)\\s*:\\s*(?!none\\b|nothing\\b|0\\b|zero\\b|n\\/a\\b|empty\\b|\\d+\\s*(?:ms|s|sec|seconds?|m|min|minutes?|h|hr|hours?|days?|%|px|bytes?|kb|mb|gb)\\b)[a-z0-9][a-z0-9_-]*)\\b",
  ].join(""),
  "iu",
);

const EXTERNAL_OWNERSHIP_OR_WAIT =
  /\b(?:another\s+(?:thread|worker|agent|lane|session)\s+(?:owns?|handles?|is\s+(?:handling|working\s+on|running))|owned\s+by\s+another|handled\s+by\s+another|delegated\s+to\s+another|assigned\s+to\s+another|persi\s+will\s+wake|will\s+wake\s+(?:me|this\s+thread)|(?:waiting\s+(?:on|for)|awaiting)\s+(?:(?:the\s+|a\s+)?(?:ci|checks?|review|merge|pr|pull\s+request|build(?:\s+#?\d+)?|deploy(?:ment)?|vendor|upstream|external|third[- ]party)|another\s+(?:thread|worker|agent|team|person))|(?:ci|checks?|pipeline)\s+(?:is|are)\s+(?:still\s+)?(?:running|in\s+progress|pending|queued)|(?:the\s+)?(?:app\s+store|play\s+store|google\s+play|vendor|upstream|client|customer|external\s+team|third[- ]party)\s+(?:is|are)\s+(?:still\s+)?(?:reviewing|approving|verifying|auditing|evaluating|processing|holding|blocking))\b/iu;

const WAITING_FOR_NAMED_PERSON =
  /\b(?:(?:[Ww]aiting\s+(?:on|for)|[Aa]waiting)\s+(?!(?:I|You|We|It|This|That|The|A|An|Now|Here|There|More|Any|Some|All|Further|Additional|Your|My|Our)\b)[A-Z][a-z]{1,24}\b|(?!(?:I|You|We|They|It|This|That|The|A|An|Agent|Worker|Persi|Studio|Claude|Codex|Opus|Sonnet|Gemini|Antigravity|Copilot|Bot|Script|Test|Tests|Check|Checks|Build|Lint|CI|PR|SpecWeave)\b)[A-Z][a-z]{1,24}\s+(?:is|are)\s+(?:still\s+)?(?:reviewing|approving|verifying|auditing|evaluating|processing|holding|blocking)\b)/u;

const SCHEDULED_OR_BACKGROUND_COMPLETION = new RegExp(
  [
    "\\b(?:release\\s+train|(?:\\d{1,2}:\\d{2}(?:\\s*utc)?\\s+)?train\\s+(?:ships?|releases?|deploys?|builds?|runs?)|",
    "auto(?:matically)?\\s+(?:ships?|releases?|deploys?|builds?|runs?|completes?|finishes?)|",
    "scheduled\\s+(?:to\\s+(?:ship|release|deploy|run|build|complete|finish)|release|job|train|cron|run)|",
    "(?:renders?|rendering|exports?|exporting|builds?|building|syncs?|syncing|runs?|running|processes?|processing|",
    "completes?|completing|finishes?|finishing|happens?|happening|continues?|continuing)\\s+in\\s+the\\s+background|",
    "background\\s+(?:job|task|process|worker|render|export|build|sync)|",
    "(?:will\\s+(?:ship|release|deploy|complete|finish|render|export)|(?:ships?|releases?|deploys?|runs?|fires?|publishes?|builds?))\\s+",
    "(?:automatically|on\\s+schedule|at\\s+\\d{1,2}:\\d{2}(?:\\s*(?:utc|gmt|est|edt|pst|pdt|cet|cest|am|pm))?|every\\s+\\d+\\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?)))\\b",
  ].join(""),
  "iu",
);

// Sentences referring to a sibling/separate/follow-up increment, thread, known
// limitation, or work owned by someone else must not trigger continuation.
const OUTSIDE_ASSIGNMENT_UNFINISHED_SENTENCE = new RegExp(
  [
    "\\b(?:sibling|other|another|separate|unrelated|follow[- ]?up|downstream|upstream)\\s+",
    "(?:increment(?:\\s+#?\\d{4,}[a-z]?)?|thread|worker|agent|lane|pr(?:\\s*#?\\d+)?|pull\\s+request|ticket|issue|task|branch|worktree|repo(?:sitory)?|project)\\b|",
    "\\b(?:filed|opened|created|logged|tracked|split(?:\\s+off|\\s+out)?|moved|deferred|handed(?:\\s+off)?|delegated|assigned|left\\s+for)\\b[^.!?\\n]{0,50}",
    "\\b(?:increment(?:\\s+#?\\d{4,}[a-z]?)?|inc\\s+#?\\d{4,}[a-z]?|#\\d+|issue(?:\\s*#?\\d+)?|ticket(?:\\s*#?\\d+)?|pr(?:\\s*#?\\d+)?|pull\\s+request|follow[- ]?up|",
    "(?:a\\s+|an\\s+)?(?:separate|different|new|another)\\s+(?:increment|pr|pull\\s+request|issue|ticket|task|thread|worker))\\b|",
    "\\b(?:in|under|for|via)\\s+(?:a\\s+|an\\s+)?(?:separate|follow[- ]?up|different|new|another)\\s+",
    "(?:increment|pr|pull\\s+request|issue|ticket|task|thread)\\b|",
    "\\bknown\\s+(?:limitations?|caveats?|gaps?|issues?|trade-?offs?)\\b|",
    "\\b(?:future\\s+(?:work|enhancement|improvement|follow[- ]?up)|left\\s+for\\s+(?:future\\s+work|a\\s+later|later))\\b",
  ].join(""),
  "iu",
);

// Case-sensitive check for unfinished tasks explicitly scoped to another named person ("Two tasks remain for Elena.").
const FOR_NAMED_PERSON_UNFINISHED_SENTENCE =
  /(?:^|[\s,;:])(?:for|assigned\s+to|owned\s+by|left\s+(?:for|to))\s+(?!(?:I|You|We|They|It|This|That|These|Those|The|A|An|All|Any|Both|Each|Every|More|Most|Some|Now|Today|Tomorrow|Later|Next|Here|There|Phase|Task|Step|Chapter|Section|Part|Increment|Release|Staging|Prod|Production|Dev|Test|Local|Server|Client|Web|Desktop|Mobile|App|Persi|Studio|SpecWeave|Safari|Chrome|Firefox|Edge|Windows|Linux|Mac|MacBook|Android|React|Node|TypeScript|JavaScript|Python|Rust|Docker|Kubernetes|GitHub|GitLab|Stripe|Paddle|Google|Apple|Cloudflare|Hetzner|Clerk|Postgres|PostgreSQL|SQLite|Redis|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)\b)[A-Z][a-z]{1,24}(?=$|[\s.,!?;:)'’])/u;

export const PUBLICATION_HOLD_PATTERN =
  /\b(?:publication\s+is\s+on\s+hold|remains?\s+unpublished|hold\s+publication|do\s+not\s+publish|don't\s+publish|unpublished)\b/iu;

const FENCED_CODE_BLOCK = /```[\s\S]*?```/gu;
const BLOCKQUOTE_LINE = /^[ \t]*>.*$/gmu;
const INLINE_CODE_SPAN = /`[^`\n]+`/gu;
const QUOTED_SPAN = /"[^"\n]{1,300}"|“[^”\n]{1,300}”/gu;
const RECOMMENDED_FOLLOWUPS_SECTION = /\n\s*\*\*Recommended follow-ups:\*\*[\s\S]*$/iu;

export interface UnfinishedWorkAdmission {
  readonly matched: boolean;
  readonly preservesPublicationHold: boolean;
}

const LONG_OPAQUE_REPLY_TOKEN = /[A-Za-z0-9+/=_-]{256,}/gu;

export function stripNonProseForAdmission(text: string): string {
  const bounded = text.length > 512 ? text.replace(LONG_OPAQUE_REPLY_TOKEN, "__blob__") : text;
  return normalizeApostrophes(bounded)
    .replaceAll(FENCED_CODE_BLOCK, " ")
    .replace(RECOMMENDED_FOLLOWUPS_SECTION, "")
    .replaceAll(BLOCKQUOTE_LINE, "")
    .replaceAll(INLINE_CODE_SPAN, " ")
    .replaceAll(QUOTED_SPAN, " ")
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(/[ \t]?\n[ \t]?/gu, "\n")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
}

const SENTENCE_PRIOR_NEGATOR =
  /\b(?:none|nothing|neither|zero|0\s+(?:tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?)|no\s+longer|no(?:\s+(?:remaining|open|other|more|further|pending|additional))?\s*$|no\s+(?:remaining\s+|open\s+|other\s+|more\s+|further\s+|pending\s+)?(?:work|tasks?|items?|chapters?|sections?|parts?|steps?|files?|deliverables?|edits?|changes?|revisions?|issues?|blockers?))\b/iu;

const PAST_FIX_OR_UI_STATE_SENTENCE =
  /(?:^\s*(?:(?:(?:i|we)(?:'ve|\s+have)?\s+)?(?:fixed|resolved|repaired|tested|added\s+(?:a\s+)?test)|handles?|shows?|displays?|when\b)|\b(?:fixed|resolved|repaired|tested)\s+(?:the\s+|a\s+|an\s+)?(?:bug|issue|case|regression|edge\s+case)\s+where\b|\b(?:bug\s+where|issue\s+where|case\s+where|spinner|toast|banner|badge|label)\b[^.!?\n]{0,60}\b(?:when|while|if)\b|\b(?:the\s+(?:old|stale|legacy|previous|prior|unused|deprecated|obsolete|removed|deleted|discarded|dropped)\s+[a-z0-9_-]+|(?:was|were|has\s+been|have\s+been)\s+(?:removed|deleted|dropped|cleaned\s+up|pruned|discarded|replaced|ignored|stripped|purged)|as\s+expected|by\s+design|intentionally|(?:progress\s+bar|counter|indicator|widget|component|tooltip|card|status\s+bar|header|footer|sidebar|banner|badge|label|modal|dialog|panel|screen|page|view|ui|table|list|chart)\s+(?:shows?|displays?|renders?|prints?|lists?|says?|reads?|reports?)|in\s+the\s+(?:[a-z0-9_-]{1,24}\s+)?(?:view|ui|list|table|grid|sidebar|panel|dialog|modal|drawer|preview|dashboard|column|row|header|footer|sample(?:\s+data)?|fixture(?:s|\s+data)?|mock(?:\s+data)?|seed(?:\s+data)?|test\s+(?:data|fixture|case|suite)|example(?:\s+data)?|demo(?:\s+data)?|screenshot|placeholder))\b)/iu;

const USER_DECISION_OR_APPROVAL_NEEDED = new RegExp(
  [
    "\\b(?:needs?|requires?|waits?\\s+(?:on|for)|waiting\\s+(?:on|for)|blocked\\s+(?:on|by))\\s+(?:your|the\\s+user(?:'s)?|a\\s+human|manual)\\b|",
    "\\b(?:needs?|requires?)\\s+(?:you|the\\s+user|the\\s+owner|a\\s+human)\\s+to\\b|",
    "\\b(?:left|leaving)\\b[^.!?\\n]{0,50}\\bfor\\s+(?:you|the\\s+user|the\\s+owner|a\\s+human)\\s+to\\s+(?:decide|choose|pick|approve|confirm|review|sign\\s+in|log\\s+in|unlock|handle|complete|finish|enter|provide)\\b|",
    "\\b(?:is|are|remains?)\\s+up\\s+to\\s+(?:you|the\\s+user|the\\s+owner)\\b|",
    "\\b(?:needs?|requires?)\\s+(?:a\\s+|an\\s+|your\\s+)?(?:(?:explicit|final|product|pricing|design|user|human)\\s+)?(?:decision|choice|call|ruling|confirmation|sign[- ]?off|approval|input|answer|direction)\\b|",
    "\\b(?:reply|respond|answer)\\s+with\\b|",
    "\\b(?:awaiting|pending)\\s+your\\s+(?:ok|okay|approval|review|sign[- ]?off|confirmation|decision|input|answer|reply|go[- ]?ahead|green\\s+light|permission|consent|feedback)\\b|",
    "\\b(?:for|want(?:s|ed|ing)?|until)\\s+your\\s+(?:ok|okay|approval|sign[- ]?off|confirmation|go[- ]?ahead|green\\s+light|permission|consent|decision)\\b|",
    "\\b(?:(?:just\\s+)?say\\s+(?:go|the\\s+word)|(?:say\\s+(?:yes|ok(?:ay)?|so)|give\\s+(?:me\\s+)?(?:the\\s+|your\\s+)?(?:go[- ]?ahead|green\\s+light|ok|okay|approval|word))\\s*(?:,\\s*)?(?:and\\s+)?(?:i|we)(?:'ll|\\s+will))\\b|",
    "\\b(?:decision|confirmation|approval|input|answer|feedback|sign[- ]?off|permission|direction|guidance)\\s+from\\s+you\\b|",
    "\\b(?:tell\\s+me|let\\s+me\\s+know|confirm|clarify|advise|pick|choose|decide)\\s+(?:which|whether|if|what|how|your\\s+(?:preferred|choice|preference|option|price|pricing|budget|plan|approach|direction))\\b|",
    "\\b(?:once|after|when|until|before)\\s+you\\s+(?:confirm|approve|decide|choose|pick|reply|respond|answer|provide|supply|add|enter|grant|unlock|sign\\s+in|log\\s+in|sign\\s+off|give\\s+(?:the\\s+|your\\s+)?(?:ok|okay|go[- ]?ahead|green\\s+light|approval)|let\\s+me\\s+know|tell\\s+me|say\\s+(?:go|yes|ok(?:ay)?|so))\\b|",
    "\\bonly\\s+(?:you|a\\s+human|the\\s+user|the\\s+owner)\\s+can\\b|",
    "\\byou\\s+(?:need|have|must|should|will\\s+need|still\\s+need)\\s+to\\s+(?:approve|confirm|sign[- ]?off|decide|choose|pick|clarify|advise|reply|respond|answer|tell\\s+me|let\\s+me\\s+know|sign\\s+in|log\\s+in|authenticate|authorize|unlock|verify\\s+(?:your|the\\s+(?:account|identity|login|code|2fa|mfa|email|phone))|enter|provide|supply|add\\s+(?:a\\s+|an\\s+|the\\s+|your\\s+)?(?:key|token|secret|credentials?|card|payment|billing|funds|credits?|permission|access|account|env|variable)|grant|enable\\s+(?:access|permissions?|billing|2fa|mfa|the\\s+(?:api|integration|account))|top\\s+up|pay|purchase|subscribe|upgrade\\s+(?:your\\s+)?(?:plan|account|billing|subscription)|accept|complete\\s+(?:your\\s+)?(?:setup|onboarding|verification|login|sign[- ]?in|payment|billing)|review\\s+(?:and\\s+(?:approve|confirm|sign[- ]?off)|this\\s+before\\s+(?:i|we)\\s+(?:continue|proceed|merge|ship|deploy)))\\b|",
    "\\byou\\s+(?:need|have|must|should|will\\s+need|still\\s+need)\\s+to\\b[^.!?\\n]{0,60}\\bbefore\\s+(?:i|we)\\s+(?:can\\s+)?(?:continue|proceed|finish|complete|run|test|verify|deploy|ship|merge)\\b|",
    "\\bplease\\s+(?:add|enter|provide|approve|confirm|sign\\s+in|log\\s+in|unlock|supply|grant|enable|complete|finish|upload|let\\s+me\\s+know|tell\\s+me|choose|pick|decide|advise|clarify)\\b|",
    "\\byour\\s+(?:[a-z0-9_-]+\\s+){0,3}(?:setup|billing|account|card|payment|approval|review|sign[- ]?off|login|sign[- ]?in|credentials?|key|token|device|phone|mac|permission|consent|config(?:uration)?|subscription|input|decision|answer|reply|action|confirmation)\\s+(?:is|are)\\s+(?:needed|required|missing|incomplete|not\\s+(?:ready|complete|finished|done|set\\s+up))\\b",
  ].join(""),
  "giu",
);

const USER_NEED_PRIOR_NEGATOR =
  /\b(?:no|none|nothing(?:\s+(?:else|here|there))?(?:\s+(?:is|are))?|neither|zero|not|without)\s*$/iu;

const USER_NEED_TRAILING_NEGATOR =
  /^\s*(?:is|are|remains?)\s+(?:not|no\s+longer)\s+(?:needed|required|necessary|blocking|pending|expected)\b/iu;

const USER_ONLY_DEPENDENCY_SENTENCE =
  /\b(?:needs?|requires?|waiting\s+(?:on|for)|blocked\s+(?:on|by))\s+(?:your|the\s+user(?:'s)?|a\s+human|manual)\b|\bonly\s+(?:you|a\s+human|the\s+user|the\s+owner)\s+can\b|\byou\s+(?:need|have|must|should|will\s+need|still\s+need)\s+to\b|\byour\s+(?:[a-z0-9_-]+\s+){0,3}(?:setup|billing|account|card|payment|approval|review|sign[- ]?off|login|sign[- ]?in|credentials?|key|token|device|phone|mac|permission|consent|config(?:uration)?|subscription|input|decision|answer|reply|action|confirmation)\b|\b(?:so|please)\s+(?:add|enter|provide|approve|confirm|sign\s+in|log\s+in|unlock|supply|grant|enable|complete|finish|upload)\s+(?:a|an|the|your)\b|\b(?:out\s+of\s+scope|not\s+in\s+scope|upstream|third[- ]party|external(?:ly)?|other\s+team(?:'s)?|another\s+team(?:'s)?|pre[- ]?existing|unrelated)\b/iu;

const ROUTINE_CONTINUE_DISQUALIFIER =
  /\b(?:or|which|what|where|when|how|prefer|preference|option|options|approach|design|color|colour|price|pricing|budget|billing|payment|pay|charge|purchase|subscribe|publish|publishing|post|posting|tweet|announce|broadcast|email|mail|send|sending|dm|slack|deploy|deploying|release|releasing|prod|production|staging|live|migrate|migration|delete|deleting|remove|removing|drop|dropping|reset|wipe|destroy|force[- ]?push|public|publicly|open[- ]?source|external|upstream|customer|client|account|domain|cloud|oauth|password|passcode|login|sign[- ]?in|2fa|mfa|token|secret|key|credential|credentials|iphone|ipad|mac|macbook|phone|device|legal|copyright|license|approve|approval|looks?\s+good)\b/iu;

const ROUTINE_CONTINUE_PERMISSION_QUESTION =
  /^(?:(?:next|now)[,\s]+)?(?:(?:(?:do\s+you\s+)?want\s+me\s+to|would\s+you\s+like\s+me\s+to|(?:should|shall|may|can)\s+(?:i|we)|(?:ready\s+for\s+me|ok(?:ay)?(?:\s+for\s+me)?)\s+to|ok(?:ay)?\s+if\s+i)\s+(?:go\s+ahead\s+and\s+)?(?:continue|go\s+on|keep\s+going|proceed|move\s+on|carry\s+on|press\s+on|go\s+ahead|start|begin|resume|finish|complete|tackle|work\s+on|implement|do)|(?:continue|proceed|keep\s+going|go\s+on|go\s+ahead))(?:\s+(?:with|on|to))?(?:\s+(?:t-\d+|tasks?\s+\d+|increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)*)?|(?:the\s+)?(?:next|remaining|open|pending)\s+(?:tasks?|steps?|items?|work|chapters?|part|parts|one)|the\s+rest(?:\s+of\s+(?:the\s+)?(?:work|tasks?|increment|steps?|chapters?|items?|plan|it))?|the\s+remaining\s+work|it|them|this))?(?:\s+(?:now|next|here|from\s+here))?\s*\?$/iu;

function isRoutineContinuePermissionQuestion(sentence: string): boolean {
  if (!sentence.endsWith("?")) return false;
  if (ROUTINE_CONTINUE_DISQUALIFIER.test(sentence)) return false;
  if (FOR_NAMED_PERSON_UNFINISHED_SENTENCE.test(sentence) || /'s\b/u.test(sentence)) return false;
  return ROUTINE_CONTINUE_PERMISSION_QUESTION.test(sentence);
}

const NAMED_PERSON_DECISION_OR_ACTION_NEEDED = new RegExp(
  [
    "\\b(?:[Nn]eeds?|[Rr]equires?)\\s+(?!(?:I|You|We|They|It|This|That|These|Those|The|A|An|All|Any|Both|Each|Every|More|Most|Some|Now|Here|There|Your|My|Our|Persi|Studio|SpecWeave|Safari|Chrome|Firefox|Edge|Windows|Linux|Mac|MacBook|Android|React|Node|TypeScript|JavaScript|Python|Rust|Docker|Kubernetes|GitHub|GitLab|Stripe|Paddle|Google|Apple|Cloudflare|Hetzner|Clerk|Postgres|PostgreSQL|SQLite|Redis|CI|PR|API|UI|DB|SQL|Server|Client|App|Web|Desktop|Mobile|Agent|Worker|Claude|Codex|Opus|Sonnet|Gemini|Antigravity|Copilot|Test|Tests|Build|Lint|Check|Checks)\\b)[A-Z][a-z]{1,24}\\s+to\\b|",
    "\\b(?:[Ll]eft|[Ll]eaving)\\b[^.!?\\n]{0,50}\\bfor\\s+(?!(?:I|You|We|They|It|This|That|These|Those|The|A|An|All|Any|Both|Each|Every|More|Most|Some|Now|Today|Tomorrow|Later|Next|Here|There|Phase|Task|Step|Chapter|Section|Part|Increment|Release|Staging|Prod|Production|Dev|Test|Local|Server|Client|Web|Desktop|Mobile|App|Persi|Studio|SpecWeave|Safari|Chrome|Firefox|Edge|Windows|Linux|Mac|MacBook|Android|React|Node|TypeScript|JavaScript|Python|Rust|Docker|Kubernetes|GitHub|GitLab|Stripe|Paddle|Google|Apple|Cloudflare|Hetzner|Clerk|Postgres|PostgreSQL|SQLite|Redis)\\b)[A-Z][a-z]{1,24}\\s+to\\s+(?:decide|choose|pick|approve|confirm|review|sign\\s+in|log\\s+in|unlock|handle|complete|finish|enter|provide)\\b",
  ].join(""),
  "gu",
);

function hasUnnegatedUserDecisionMatch(sentence: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  for (const match of sentence.matchAll(pattern)) {
    const matchStart = match.index ?? 0;
    const prefix = sentence.slice(0, matchStart);
    const suffix = sentence.slice(matchStart + match[0].length);
    if (!USER_NEED_PRIOR_NEGATOR.test(prefix) && !USER_NEED_TRAILING_NEGATOR.test(suffix)) {
      return true;
    }
  }
  return false;
}

export function replyAsksUserOrNeedsApproval(cleaned: string): boolean {
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  if (sentences.length === 0) return false;
  return sentences.some((sentence) => {
    if (PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence)) return false;
    if (isRoutineContinuePermissionQuestion(sentence)) return false;
    if (sentence.endsWith("?")) return true;
    return (
      hasUnnegatedUserDecisionMatch(sentence, USER_DECISION_OR_APPROVAL_NEEDED) ||
      hasUnnegatedUserDecisionMatch(sentence, NAMED_PERSON_DECISION_OR_ACTION_NEEDED)
    );
  });
}

const TASK_ID_MENTION = /\b(?:t-(\d+)|task\s+(\d+))\b/giu;
const HELD_TASK_ACTION =
  /\b(?:held|holding|on\s+hold|paused|pausing|deferred|deferring|postponed|postponing|skipped|skipping)\b/iu;
const HELD_TASK_EXPLICIT_SUBJECT =
  /\b(?:(?:held|holding|paused|pausing|deferred|deferring|postponed|postponing|skipped|skipping)\s+(?:t-\d+|task\s+\d+|it|them|this|that|the\s+(?:remaining|next)\s+(?:tasks?|step|work))|(?:t-\d+|task\s+\d+|it|them|the\s+(?:remaining|next)\s+(?:tasks?|step|work))\s+(?:is|are|remains?|was|were)\s+(?:(?:currently|still|intentionally|deliberately)\s+)?(?:on\s+hold|held|paused|deferred|postponed|skipped))\b/iu;
const NOT_RUN_OR_STARTED_WITH_REASON =
  /\b(?:(?:did\s+not|didn't|have\s+not|haven't|cannot|can't|could\s+not|couldn't|unable\s+to)\s+(?:run|start(?:ed)?|finish(?:ed)?|complete(?:d)?|proceed|continue|execute(?:d)?|implement(?:ed)?|do|touch(?:ed)?|apply|applied|perform(?:ed)?|send|sent|delete(?:d)?|drop(?:ped)?|deploy(?:ed)?|publish(?:ed)?|merge(?:d)?)|left\s+(?:t-\d+|task\s+\d+|it|them)\s+(?:unstarted|untouched|unexecuted|pending|on\s+hold))\b/iu;
const HELD_OR_NOT_RUN_REASON_SIGNAL =
  /(?:\b(?:because|since|due\s+to|pending|until|waiting|for\s+your|requires?|needs?|risk|risky|destructive|irreversible|deletes?|deleting|drops?|dropping|wipes?|destroys?|purges?|production|prod\b|customers?|clients?|billing|payments?|spend(?:ing)?|charges?|paid|emails?|outreach|public(?:ly)?|publish(?:ing)?|deploy(?:ing|ment)?|releas(?:e|ing)|auth(?:entication|orization)?|oauth|accounts?|domains?|cloud|credentials?|secrets?|tokens?|approval|permission|sign[- ]?off|confirm(?:ation)?|ok|okay|until\s+you\b|password|passcode|vault|keychain|1password|phone|iphone|device|unlock|plug(?:ged)?\s+in|not\s+in\s+the\s+(?:vault|keychain|env))\b|(?:did\s+not|didn't|have\s+not|haven't|cannot|can't|could\s+not|couldn't|unable\s+to)\s+(?:run|start(?:ed)?|finish(?:ed)?|complete(?:d)?|execute(?:d)?|touch(?:ed)?|apply|applied|perform(?:ed)?)\s+(?:t-\d+|task\s+\d+|it|them)\s*[:—–-]\s*\S+\s+\S+)/iu;

export function replyHoldsOrDefersRemainingTask(
  cleaned: string,
  remainingTaskIds: ReadonlyArray<string>,
): boolean {
  if (cleaned.length === 0 || remainingTaskIds.length === 0) return false;
  const remainingNums = new Set<number>();
  for (const id of remainingTaskIds) {
    const match = /^(?:t|task)[-_ ]*(\d+)$/iu.exec(id.trim());
    if (match?.[1] !== undefined) remainingNums.add(Number(match[1]));
  }
  if (remainingNums.size === 0) return false;
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const genericRemainingTaskRef =
    /\b(?:the\s+)?(?:remaining|next|other)\s+(?:tasks?|steps?|work)\b/iu;
  let prevMentionsRemainingTask = false;
  for (const sentence of sentences) {
    if (PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence)) {
      prevMentionsRemainingTask = false;
      continue;
    }
    if (EXPLICIT_PREMATURE_STOP.test(sentence)) {
      prevMentionsRemainingTask = false;
      continue;
    }
    let mentionsRemainingTask = genericRemainingTaskRef.test(sentence);
    if (!mentionsRemainingTask) {
      TASK_ID_MENTION.lastIndex = 0;
      for (const match of sentence.matchAll(TASK_ID_MENTION)) {
        const rawNum = match[1] ?? match[2];
        if (rawNum !== undefined && remainingNums.has(Number(rawNum))) {
          mentionsRemainingTask = true;
          break;
        }
      }
    }
    const refersToRemainingTask =
      mentionsRemainingTask ||
      (prevMentionsRemainingTask && /\b(?:it|them|this|that)\b/iu.test(sentence));
    prevMentionsRemainingTask = mentionsRemainingTask;
    if (!refersToRemainingTask) continue;
    if (HELD_TASK_ACTION.test(sentence) && HELD_TASK_EXPLICIT_SUBJECT.test(sentence)) {
      return true;
    }
    if (
      NOT_RUN_OR_STARTED_WITH_REASON.test(sentence) &&
      HELD_OR_NOT_RUN_REASON_SIGNAL.test(sentence)
    ) {
      return true;
    }
  }
  return false;
}

const THIRD_PARTY_POSSESSIVE_SUBJECT =
  /(?:^|[;:,]\s*|\band\s+|\bbut\s+|\bwhile\s+)(?!(?:It|That|There|Here|What|Who|Where|When|This|Let|Everything|Nothing|Something|Everyone|Anyone|Someone)'s\b)[A-Z][a-z]{1,24}'s\s+/u;

const AUTH_OR_LICENSE_BLOCKER_SOURCE = [
  "(?:cannot|can't|couldn't|could\\s+not|unable\\s+to|failed\\s+to)\\s+(?:log\\s+in|sign\\s+in|authenticate|unlock\\b)",
  "(?:(?:a|an|the|your|my|user|human|manual)\\s+)?(?:[a-z0-9_-]+\\s+){0,2}(?:password|passcode|passkey|login|sign[- ]?in|2fa(?:\\s+code)?|mfa(?:\\s+code)?|otp(?:\\s+code)?|(?:verification|auth(?:entication)?|security|one[- ]?time|sms|totp|two[- ]?factor|login|sign[- ]?in|access|unlock)\\s+code|api\\s+key|access\\s+token|auth\\s+token|refresh\\s+token|session\\s+token|secret(?:\\s+key)?|credentials?|licen[cs]e(?:\\s+key)?|subscription|certificate|cert)\\s+(?:(?:is|are|was|were|has|have)\\s+)?(?:required|needed|missing|expired|invalid|revoked|not\\s+(?:set|configured|provided|found|valid))",
  "(?:(?:a|an|the|your|my)\\s+)?(?:[a-z0-9_-]+\\s+){0,2}(?:licen[cs]e(?:\\s+key)?|api\\s+key|access\\s+token|auth\\s+token|refresh\\s+token|session(?:\\s+token)?|token|credentials?|secret(?:\\s+key)?|subscription|certificate|cert)\\s+(?:has\\s+)?expired",
  "(?:expired|missing|revoked)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:licen[cs]e(?:\\s+key)?|api\\s+key|access\\s+token|auth\\s+token|credentials?|password|passcode|secret(?:\\s+key)?|certificate)",
].join("|");

const RATE_OR_USAGE_LIMIT_FAILURE_SOURCE = [
  "(?:hit(?:ting)?|reached|exceeded|triggered|blocked\\s+by|throttled\\s+by|due\\s+to|failed\\s+(?:with|due\\s+to)|failing\\s+(?:with|due\\s+to))\\s+(?:(?:a|an|the)\\s+)?(?:usage|rate)\\s+limits?",
  "(?:usage|rate)\\s+limits?\\s+(?:exceeded|reached|hit|exhausted|error|errors|blocked|blocking|throttled|throttling|triggered)",
  "rate[- ]limited",
].join("|");

const BLOCKED_OR_EXTERNAL_FAILURE_CAUSE = new RegExp(
  `\\b(?:credits?\\s+(?:ran\\s+out|exhausted|depleted)|out\\s+of\\s+(?:credits?|quota|tokens?)|${RATE_OR_USAGE_LIMIT_FAILURE_SOURCE}|quota\\s+(?:exceeded|exhausted|reached)|(?:http\\s+(?:error\\s+)?|status(?:\\s+code)?\\s+|returns?\\s+|returned\\s+|failing\\s+with\\s+|failed\\s+with\\s+|got\\s+(?:an?\\s+)?|received\\s+(?:an?\\s+)?|hit\\s+(?:an?\\s+)?|throwing\\s+|threw\\s+)(?:401|403|404|429|500|502|503|504)\\b|unauthorized|forbidden|permission\\s+denied|access\\s+denied|service\\s+(?:outage|unavailable|down)|api\\s+(?:is\\s+)?(?:down|unavailable|outage|unreachable)|network\\s+(?:error|outage|unreachable)|blocked\\s+(?:by|on)\\b|${AUTH_OR_LICENSE_BLOCKER_SOURCE})\\b`,
  "iu",
);

const REPORTED_SOURCE_STATEMENT =
  /\b(?:the\s+|this\s+|my\s+|our\s+)?(?:docs?|documentation|spec|readme|comment|issue|ticket|pr|error|warning|log|message|upstream|changelog|manual|guide|audit|report|review|analysis|scan|inspection|investigation|check|summary|findings?)\s+(?:says?|states?|notes?|mentions?|claims?|warns?|indicates?|reports?|shows?|found|discovered|identified|flagged|concluded|revealed|confirmed|observed|detected)\s+(?:that\s+)?/iu;

export const REQUESTED_STOP_ACKNOWLEDGMENT =
  /\b(?:stopped|paused|halted|stopping|pausing)\b[^.!?\n]{0,40}\b(?:as\s+(?:you\s+)?(?:asked|requested|instructed)|per\s+your\s+(?:request|instruction|stop)|at\s+your\s+request|upon\s+your\s+request)\b|\b(?:as\s+(?:you\s+)?(?:asked|requested|instructed)|per\s+your\s+(?:request|instruction|stop))\b[^.!?\n]{0,40}\b(?:stopped|paused|halted|stopping|pausing|left\s+(?:the\s+rest|it)|not\s+continuing)\b/iu;

const REPLY_STATES_PAUSED_OR_STOPPED =
  /(?:(?:^|\n)\s*(?:(?:ok(?:ay)?|understood|got\s+it|sure|noted|alright|all\s+right)[,\s.!—–-]+)?(?:(?:i(?:'ve|\s+have|\s+am|'m)?\s+|work\s+is\s+|the\s+(?:work|task|increment)\s+is\s+)?(?:paused|stopped|halted|stopping|pausing|holding(?:\s+off)?|on\s+hold|standing\s+by|parked|shelved|abandoned|cancelled|canceled))(?=\s*(?:$|[.,!?;—–-](?=$|\s|["')\]])|\b(?:here|now|for\s+(?:now|today|tonight)|as\s+requested|until\b|the\s+(?:work|task|increment|remaining))\b))|(?:^|[.!?\n]\s*)(?:(?:ok(?:ay)?|understood|got\s+it|sure|noted|alright|all\s+right)[,\s.!—–-]+)*(?:i(?:'ll|\s+will|'m|\s+am)\s+wait(?:ing)?\s+(?:for\s+(?:you|your\b)|until\s+you\b|here(?=\s*(?:$|[.,!?;—–-])))|i(?:'ll|\s+will)\s+wait(?=\s*(?:$|[.,!?;—–-]))|(?:i(?:'ll|\s+will|'m|\s+am|'ve|\s+have)?\s+)?(?:leave|leaving|left)\s+(?:the\s+rest(?:\s+of\s+(?:the\s+)?(?:work|tasks?|increment|it))?|the\s+remaining(?:\s+(?:tasks?|work|items?))?|the\s+(?:work|task|tasks|increment)|it|this|that)\s+(?:to|for)\s+(?:you|the\s+user|the\s+owner|another|someone)\b))/iu;

export function replyAcknowledgesStopOrPause(cleanedReply: string): boolean {
  if (cleanedReply.length === 0) return false;
  if (REQUESTED_STOP_ACKNOWLEDGMENT.test(cleanedReply)) return true;
  if (PAST_FIX_OR_UI_STATE_SENTENCE.test(cleanedReply)) return false;
  return REPLY_STATES_PAUSED_OR_STOPPED.test(cleanedReply);
}

const REVIEW_REPORT_CONTEXT =
  /(?:\b(?:i\s+(?:have\s+)?reviewed\s+(?:the\s+|this\s+|your\s+)?(?:pr|pull\s+request|diff|patch|branch|changes?|code)\b|review\s+(?:summary|findings?|verdict|comments?|notes?)\b|verdict\s*:\s*(?:fix\s+first|request\s+changes|changes\s+requested|not\s+ready)\b|(?:the\s+|this\s+)?(?:audit|report|analysis|inspection|investigation|scan)\s+(?:found|discovered|identified|flagged|concluded|revealed)\b)|(?:^|\n)\s*(?:done\s*:\s*)?(?:here(?:'s|\s+is|\s+are))\s+(?:the\s+|a\s+|an\s+|your\s+|my\s+)?(?:audit|report|review|analysis|summary|status\s+(?:report|update|check)|findings?)\b)/iu;

const BLOCKED_PRIOR_NEGATOR =
  /\b(?:not|no\s+longer|never|without(?:\s+being)?|none|zero|nothing(?:\s+(?:else|here|there))?(?:\s+(?:is|are|remains?))?|no(?:\s+(?:one|task|tasks|work|step|steps|item|items|part|parts))?(?:\s+(?:is|are))?|neither(?:\s+(?:is|are))?)\s*$/iu;

const HARD_EXTERNAL_BLOCKER = new RegExp(
  [
    "\\b(?:credits?\\s+(?:ran\\s+out|exhausted|depleted)|out\\s+of\\s+(?:credits?|quota|tokens?)|",
    `${RATE_OR_USAGE_LIMIT_FAILURE_SOURCE}|quota\\s+(?:exceeded|exhausted|reached)|`,
    "service\\s+(?:outage|unavailable|down)|api\\s+(?:is\\s+)?(?:down|unavailable|outage|unreachable)|",
    "network\\s+(?:error|outage|unreachable)|",
    "(?:(?:the|your|my|[a-z0-9_-]+'s)\\s+)?(?:mac|macbook|imac|iphone|ipad|phone|device|machine|screen|laptop|keychain|vault|1password|authy)\\s+(?:is|was|remains?)\\s+(?:locked|asleep|sleeping|offline|unreachable|unavailable)|",
    "blocked\\s+(?:by|on)\\b|blocked\\s*[:\\u2014\\u2013-]|",
    "(?:is|are|remains?|still)\\s+blocked(?=\\s*(?:$|[.,!?:;\\u2014\\u2013-]|\\b(?:because|since|due\\s+to|without|with\\s+no|waiting|pending|until)\\b))|",
    "(?:no|without|lacks?|lacking|missing)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:access\\s+to|permissions?\\s+(?:for|to)|credentials?\\s+(?:for|to))|",
    "(?:missing|unresolved)\\s+(?:external\\s+|upstream\\s+|user\\s+)?(?:dependency|credentials?|api\\s+key|access\\s+token|secret|permission|access)|",
    "(?:cannot|can't|unable\\s+to)\\s+(?:proceed|continue|complete|finish|run|access|push|deploy|authenticate|connect|reach)\\b[^.!?\\n]{0,60}",
    "\\b(?:without\\s+(?:your|the\\s+user(?:'s)?|access|credentials?|permission|(?:a\\s+)?(?:[a-z0-9_-]+\\s+){0,2}(?:key|token|secret|credentials?|access))|due\\s+to\\s+(?:missing|no)\\s+(?:access|permission|credentials?))|",
    `${AUTH_OR_LICENSE_BLOCKER_SOURCE})\\b`,
  ].join(""),
  "giu",
);

const ACTIVE_FAILURE_CONTEXT =
  /\b(?:failed|failing|error(?:ed)?|cannot|can't|couldn't|could\s+not|unable\s+to|blocked|stuck|stopped|halted|unfinished|incomplete|not\s+(?:ready|finished|done|complete)|returned\s+(?:401|403|404|429|500|502|503|504)|hit\s+(?:an?\s+)?(?:401|403|404|429|500|502|503|504)|got\s+(?:an?\s+)?(?:401|403|404|429|500|502|503|504)|threw\s+(?:401|403|404|429|500|502|503|504))\b/iu;

const PRODUCT_BEHAVIOR_OR_CONDITIONAL_BLOCKER_PREFIX = new RegExp(
  [
    "(?:\\b(?:when|if|while|until|whenever|unless|whether)\\b[^.!?;,:|\\n]*$|",
    "\\b(?:added|implemented|built|wrote|created|wired|updated|improved|configured|enabled|includes?|supports?)\\s+",
    "(?:(?:a|an|the|new|better|proper|automatic|auto|graceful|explicit|unit|integration|regression)\\s+){0,2}",
    "(?:handling|support|retries?|retry|logic|guards?|checks?|fallback|recovery|backoff|protection|detection|tests?|coverage|mocks?|fixtures?|paths?|flows?|behavior|behaviour|cases?)\\s+",
    "(?:for|on|of|around|against|when)\\s+(?:(?:a|an|the|http|\\d{3})\\s+){0,2}$|",
    "\\b(?:handles?|handling|retries?|retrying|recovers?|recovering|guards?|guarding|backs?\\s+off|protects?|protecting|detects?|detecting|prevents?|preventing|avoids?|avoiding|catches?|catching|mocks?|mocking|simulates?|simulating|tests?|testing|covers?|covering)\\s+",
    "(?:(?:on|for|when|against|from|after|a|an|the|http|\\d{3})\\s+){0,3}$)",
  ].join(""),
  "iu",
);

function hasUnnegatedBlockedOrExternalFailure(cleaned: string): boolean {
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  for (const sentence of sentences) {
    if (sentence.endsWith("?")) continue;
    if (PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence)) continue;
    const isBlockerMatchUnnegated = (pattern: RegExp): boolean => {
      pattern.lastIndex = 0;
      for (const match of sentence.matchAll(pattern)) {
        const prefix = sentence.slice(0, match.index ?? 0);
        if (
          !BLOCKED_PRIOR_NEGATOR.test(prefix) &&
          !REPORTED_SOURCE_STATEMENT.test(prefix) &&
          !PRODUCT_BEHAVIOR_OR_CONDITIONAL_BLOCKER_PREFIX.test(prefix)
        ) {
          return true;
        }
      }
      return false;
    };
    if (isBlockerMatchUnnegated(HARD_EXTERNAL_BLOCKER)) {
      return true;
    }
    if (
      ACTIVE_FAILURE_CONTEXT.test(sentence) &&
      isBlockerMatchUnnegated(new RegExp(BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.source, "giu"))
    ) {
      return true;
    }
  }
  return false;
}

export function replyStatesExternalWaitOrOwnership(
  assistantText: string | null | undefined,
): boolean {
  const cleaned = stripNonProseForAdmission(assistantText ?? "");
  if (cleaned.length === 0) return false;
  return (
    reportWaitReason(cleaned) !== null ||
    EXTERNAL_OWNERSHIP_OR_WAIT.test(cleaned) ||
    WAITING_FOR_NAMED_PERSON.test(cleaned) ||
    hasUnnegatedBlockedOrExternalFailure(cleaned)
  );
}

const SUPPRESSED_INCREMENT_OR_TASK_REF =
  /(?:^|[^\p{L}\p{N}_])(?:t-\d+|tasks?\s+\d+|(?:the|this|that|our|bound|previous|prior|older|stopped|paused|halted)\s+increment|increment(?:\s+#?\d{4,}[a-z]?(?:-[a-z0-9-]+)*|\s+tasks?)?)(?=$|[^\p{L}\p{N}_])/iu;

function sentenceRefersToSuppressedIncrementOrTask(
  sentence: string,
  stoppedIncrementId?: string | undefined,
): boolean {
  if (SUPPRESSED_INCREMENT_OR_TASK_REF.test(sentence)) return true;
  if (stoppedIncrementId !== undefined && stoppedIncrementId.length > 0) {
    const lower = sentence.toLowerCase();
    if (lower.includes(stoppedIncrementId.toLowerCase())) return true;
    const match = /^(\d{4,}[a-z]?)(?:-|$)/iu.exec(stoppedIncrementId);
    if (match?.[1] !== undefined && new RegExp(`\\b${match[1]}\\b`, "iu").test(sentence)) {
      return true;
    }
  }
  return false;
}

function clauseContainingIndex(sentence: string, index: number): string {
  const start = sentence.lastIndexOf(";", index);
  const end = sentence.indexOf(";", index);
  return sentence.slice(start === -1 ? 0 : start + 1, end === -1 ? sentence.length : end).trim();
}

function sentenceNamesOutsideIncrement(
  sentence: string,
  activeIncrementIds?: ReadonlySet<string> | undefined,
): boolean {
  if (activeIncrementIds === undefined) return false;
  const named = extractNamedIncrementNumbers(sentence);
  if (named.size === 0) return false;
  for (const num of named) {
    if (!activeIncrementIds.has(num)) return true;
  }
  return false;
}

function hasUnnegatedUnfinishedSentence(
  cleaned: string,
  options?: {
    readonly activeIncrementIds?: ReadonlySet<string> | undefined;
    readonly suppressStoppedIncrementAdmissions?: boolean | undefined;
    readonly stoppedIncrementId?: string | undefined;
  },
): boolean {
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
    if (SCHEDULED_OR_BACKGROUND_COMPLETION.test(sentence)) continue;
    if (OUTSIDE_ASSIGNMENT_UNFINISHED_SENTENCE.test(sentence)) continue;
    if (FOR_NAMED_PERSON_UNFINISHED_SENTENCE.test(sentence)) continue;
    if (sentenceNamesOutsideIncrement(sentence, options?.activeIncrementIds)) continue;
    const prevSentence = index > 0 ? sentences[index - 1]! : "";
    const nextSentence = index + 1 < sentences.length ? sentences[index + 1]! : "";
    if (
      (prevSentence.length > 0 &&
        !PAST_FIX_OR_UI_STATE_SENTENCE.test(prevSentence) &&
        BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.test(prevSentence)) ||
      (nextSentence.length > 0 &&
        !PAST_FIX_OR_UI_STATE_SENTENCE.test(nextSentence) &&
        BLOCKED_OR_EXTERNAL_FAILURE_CAUSE.test(nextSentence))
    ) {
      continue;
    }
    const match = EXPLICIT_UNFINISHED_DELIVERABLE.exec(sentence);
    if (match === null) continue;
    if (
      options?.suppressStoppedIncrementAdmissions === true &&
      sentenceRefersToSuppressedIncrementOrTask(
        clauseContainingIndex(sentence, match.index),
        options.stoppedIncrementId,
      )
    ) {
      continue;
    }
    const prefix = sentence.slice(0, match.index);
    if (
      SENTENCE_PRIOR_NEGATOR.test(prefix) ||
      REPORTED_SOURCE_STATEMENT.test(prefix) ||
      /\b(?:that|which|who)\s+$/iu.test(prefix) ||
      /\b(?:when|if|while|until|whenever|unless|whether)\b[^.!?;,\n]*$/iu.test(prefix)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function hasExplicitPrematureStop(
  cleaned: string,
  options?: {
    readonly suppressStoppedIncrementAdmissions?: boolean | undefined;
    readonly stoppedIncrementId?: string | undefined;
  },
): boolean {
  const sentences = cleaned
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  for (const sentence of sentences) {
    if (sentence.endsWith("?")) continue;
    if (PAST_FIX_OR_UI_STATE_SENTENCE.test(sentence)) continue;
    const match = EXPLICIT_PREMATURE_STOP.exec(sentence);
    if (match === null) continue;
    if (
      options?.suppressStoppedIncrementAdmissions === true &&
      sentenceRefersToSuppressedIncrementOrTask(
        clauseContainingIndex(sentence, match.index),
        options.stoppedIncrementId,
      )
    ) {
      continue;
    }
    const prefix = sentence.slice(0, match.index);
    if (REPORTED_SOURCE_STATEMENT.test(prefix)) continue;
    return true;
  }
  return false;
}

export function detectUnfinishedWorkAdmission(
  assistantText: string | null | undefined,
  options?: {
    readonly requireExplicitPrematureStop?: boolean | undefined;
    readonly activeIncrementIds?: ReadonlySet<string> | undefined;
    readonly suppressStoppedIncrementAdmissions?: boolean | undefined;
    readonly stoppedIncrementId?: string | undefined;
  },
): UnfinishedWorkAdmission {
  const cleaned = stripNonProseForAdmission(assistantText ?? "");
  if (cleaned.length === 0) {
    return { matched: false, preservesPublicationHold: false };
  }
  if (
    reportWaitReason(cleaned) !== null ||
    EXTERNAL_OWNERSHIP_OR_WAIT.test(cleaned) ||
    WAITING_FOR_NAMED_PERSON.test(cleaned) ||
    REQUESTED_STOP_ACKNOWLEDGMENT.test(cleaned) ||
    replyAsksUserOrNeedsApproval(cleaned) ||
    hasUnnegatedBlockedOrExternalFailure(cleaned)
  ) {
    return { matched: false, preservesPublicationHold: false };
  }
  const explicitPrematureStop = hasExplicitPrematureStop(cleaned, options);
  if (options?.requireExplicitPrematureStop === true) {
    return {
      matched: explicitPrematureStop,
      preservesPublicationHold: explicitPrematureStop && PUBLICATION_HOLD_PATTERN.test(cleaned),
    };
  }
  if (!explicitPrematureStop && REVIEW_REPORT_CONTEXT.test(cleaned)) {
    return { matched: false, preservesPublicationHold: false };
  }
  const matched = explicitPrematureStop || hasUnnegatedUnfinishedSentence(cleaned, options);
  return {
    matched,
    preservesPublicationHold: matched && PUBLICATION_HOLD_PATTERN.test(cleaned),
  };
}

export function unfinishedWorkContinuationPrompt(input: {
  readonly kind: "increment" | "admission";
  readonly incrementId?: string | undefined;
  readonly remainingTaskIds?: ReadonlyArray<string> | undefined;
  readonly preservesPublicationHold: boolean;
}): string {
  const holdRule = input.preservesPublicationHold
    ? " Keep any user-set restriction intact (for example, keep publication and external posting on hold) while finishing all unblocked production, editing, and verification work."
    : " Keep any user-set restriction intact while finishing all unblocked work.";
  if (input.kind === "increment" && input.incrementId !== undefined) {
    const listed = (input.remainingTaskIds ?? []).slice(0, 8).join(", ");
    const taskPart = listed.length > 0 ? ` (${listed})` : "";
    return (
      `Increment ${input.incrementId} still has unfinished tasks${taskPart}. ` +
      `Continue executing the remaining assigned unblocked work now instead of stopping early.${holdRule} ` +
      `Stop only when the assigned work is finished and verified, or when a genuine user-only decision or blocker requires stopping (report it under **Blockers:** or ask_user).`
    );
  }
  return (
    `Your previous reply noted that assigned, unblocked work is still unfinished. ` +
    `Continue executing and completing the remaining work now instead of stopping after a partial milestone or status reply.${holdRule} ` +
    `Stop only when the deliverable is finished and verified, or when a genuine user-only decision or blocker requires stopping.`
  );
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
