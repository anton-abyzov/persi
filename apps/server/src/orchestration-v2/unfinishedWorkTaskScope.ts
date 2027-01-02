import { normalizeApostrophes } from "./unfinishedWorkReplyAdmission.ts";

// Pure increment task-ID scope parsing: assigned tasks, excluded tasks,
// upper bounds, unclassified task-ID detection, and text normalization
// shared by `unfinishedWorkStopPolicy.ts` and `unfinishedWorkContinuation.ts`.

export const LONG_OPAQUE_TOKEN = /[A-Za-z0-9+/=_-]{256,}/gu;

export function normalizePolicyText(raw: string): string {
  const trimmed = normalizeApostrophes(raw.trim());
  if (trimmed.length <= 512) return trimmed;
  return trimmed.replace(LONG_OPAQUE_TOKEN, "__blob__");
}

export const ANY_INCREMENT_TASK_TOKEN = /\b(?:t-\d+|tasks?\s+\d+)\b/iu;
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

export const EXCLUSIVE_TASK_UPPER_BOUND =
  /\b(?:stop|pause|halt|hold(?:\s+off)?|wait|end|finish|complete)\s+before\s+(?:t-(\d+)|task\s+(\d+))\b/giu;
const INCLUSIVE_TASK_UPPER_BOUND =
  /\b(?:up\s+to(?:\s+and\s+including)?|until|till|(?<!\b(?:t-\d+|task\s+\d+|work|working|go|going|run|running|walk|walking|step|stepping|get|getting|read|reading|look|looking|check|checking|iterate|iterating|cycle|cycling|proceed|proceeding|move|moving|push|pushing|power|powering|plow|plowing|burn|burning|grind|grinding|follow|following)\s+)(?:through|thru)(?!\s+(?:t-\d+|task\s+\d+)\s*(?:\.\.|[-–—]|to|through|thru|until)\s*(?:t-|tasks?\s+)?\d+\b)|(?:do\s+not|don'?t|never)\s+go\s+(?:beyond|past)|no\s+further\s+than|nothing\s+(?:beyond|past|after))\s+(?:t-(\d+)|task\s+(\d+))\b/giu;
const FIRST_N_TASKS_LIMIT =
  /\b(?:implement|do|finish|complete|work\s+on|handle|fix|run|tackle|take|build|start|begin|only|just)\s+(?:the\s+)?first\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+tasks?\b(?!\s+(?:are|were|have\s+been|is|was)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified)\b)/giu;
const FIRST_SINGLE_TASK_LIMIT =
  /\b(?:implement|do|finish|complete|work\s+on|handle|fix|run|tackle|take|build|start|begin|only|just)\s+(?:the\s+)?first\s+(?:task|step|phase)\b(?!\s+(?:is|was|has\s+been)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified)\b)/giu;

export const OTHER_OWNER_TASK_CLAUSE =
  /(?:^|[.,!?;—–-]\s*|\b(?:and|but|while)\s+)(?:another|other|a\s+different|the\s+other|a\s+separate|a\s+sibling)\s+(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\s+(?:takes?|owns?|handles?|has|is\s+(?:taking|owning|handling|doing|working\s+on)|will\s+(?:take|own|handle|do|work\s+on))[^.!?;—–\n]*/giu;

const COMPLETED_STATUS_TASK_CLAUSE =
  /(?:^|[\n.,!?;—–-]\s*|\b(?:and|but|while|since|now\s+that|after)\s+)(?:(?:t-\d+|task\s+\d+)(?:(?:\s*,\s*(?:(?:and|or|nor)\s+)?|\s+(?:and|or|nor)\s+|\s*&\s*)(?:t-\d+|task\s+\d+)){0,60}\s+(?:is|are|was|were|has\s+been|have\s+been)\s+(?:already\s+)?(?:done|finished|complete|completed|merged|shipped|closed|verified|skipped|blocked|cancelled|canceled|in\s+review)|(?:already\s+)?(?:finished|completed|done\s+with|merged|shipped|closed|verified)\s+(?:t-\d+|task\s+\d+)(?:(?:\s*,\s*(?:(?:and|or|nor)\s+)?|\s+(?:and|or|nor)\s+|\s*&\s*)(?:t-\d+|task\s+\d+)){0,60})/giu;

// Task exclusions and handoffs: "except T-03", "but not T-03", "Skip T-03",
// "Please leave T-03 to me", "T-03 is mine", "I will do T-02 and T-03 myself",
// "Another worker takes T-02 and T-03".
export interface HintGuardedPattern {
  readonly hint: RegExp;
  readonly pattern: RegExp;
}
export const EXCLUDED_TASK_PATTERNS: ReadonlyArray<HintGuardedPattern> = [
  {
    hint: /\b(?:except|other\s+than|not|excluding|without)\b/iu,
    pattern: new RegExp(
      `(?:\\b(?:except(?:\\s+for)?|other\\s+than|but\\s+not|not\\s+including|excluding|without)\\s+|(?:,\\s*|\\b(?:and|but)\\s+)not\\s+)(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:skip|leave|ignore|drop|omit|defer|postpone|delay|shelve|park|push\s+back|put\s+off|hold|do\s+not|don't|never|avoid|without|stop)\b/iu,
    pattern: new RegExp(
      `\\b(?:skip|leave|ignore|drop|omit|defer|postpone|delay|shelve|park|push\\s+back|put\\s+off|hold(?:\\s+off\\s+on)?|(?:do\\s+not|don't|never|avoid|without|stop)\\s+(?:touch|start|begin|do|implement|work\\s+(?:on|through)|(?:go|run|step|push)\\s+through|run|handle|tackle|take(?:\\s+on)?|pick\\s+up|build|fix|add|focus\\s+on|continue(?:\\s+with)?|resume(?:\\s+with)?|proceed(?:\\s+with)?|finish|complete|edit|modify|change))\\s+(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:mine|for\s+me|on\s+me|my\s+|taken|handled\s+by|owned\s+by)\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:is|are)\\s+(?:mine|for\\s+me|on\\s+me|my\\s+(?:tasks?|work|part|job)|taken|handled\\s+by\\s+(?:me|another|someone)|owned\\s+by\\s+(?:me|another|someone))\\b`,
      "giu",
    ),
  },
  {
    hint: /\b(?:hold|paused|held|deferred|postponed|shelved|parked|blocked|skipped|frozen|scope|needed|required|wanted|descoped|dropped|cut|moved|moving|approved|ready|started|part)\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:is|are|remains?)\\s+(?:currently\\s+|still\\s+)?(?:on\\s+hold|paused|held|deferred|postponed|shelved|parked|blocked|skipped|frozen|out\\s+of\\s+scope|no\\s+longer\\s+(?:in\\s+scope|needed|required|wanted|part\\s+of\\s+this)|descoped|dropped|cut\\s+from\\s+(?:scope|this|the\\s+increment)|(?:moved|moving)\\s+to\\b|not\\s+(?:yet\\s+)?(?:approved|ready|in\\s+scope|started|part\\s+of\\s+this))\\b`,
      "giu",
    ),
  },
  {
    hint: /\b(?:i(?:'ll|\s+will|'m|\s+am|'ve|\s+have|\s+got)|let\s+me)\b/iu,
    pattern: new RegExp(
      `\\b(?:i(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to|'m\\s+taking|\\s+am\\s+taking|'ve\\s+got|\\s+have\\s+got|\\s+got)|let\\s+me)\\s+(?:(?:do|take|handle|finish|complete|work\\s+on|implement|tackle|own|cover|pick\\s+up|take\\s+care\\s+of)\\s+)?(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\b/iu,
    pattern: new RegExp(
      `\\b(?:another|other|a\\s+different|the\\s+other|a\\s+separate|a\\s+sibling)\\s+(?:worker|thread|agent|lane|person|dev|developer|engineer|team|session)\\s+(?:takes?|owns?|handles?|has|is\\s+(?:taking|owning|handling|doing|working\\s+on)|will\\s+(?:take|own|handle|do|work\\s+on))\\s+(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:keep|save|reserve)\b/iu,
    pattern: new RegExp(
      `\\b(?:keep|save|reserve)\\s+(${TASK_LIST_PATTERN})\\s+(?:for|to)\\s+(?:me|myself|another|someone|[a-z]+)\\b`,
      "giu",
    ),
  },
  {
    hint: /\b(?:belongs?\s+to|(?:owned|handled|taken|claimed|assigned|covered|worked\s+on)\s+by|(?:is|are)\s+for)\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:belongs?\\s+to|(?:is|are)\\s+(?:owned|handled|taken|claimed|assigned|covered|worked\\s+on)\\s+by|(?:is|are)\\s+for)\\s+(?!you\\b|this\\s+thread\\b|us\\b)(?:me|myself|another|someone|[a-z][a-z0-9_-]{1,24})\\b`,
      "giu",
    ),
  },
  {
    hint: /'s\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:is|are)\\s+(?!(?:your|our|this|that|it|what|who|there|here)'s\\b)[a-z][a-z0-9_-]{1,24}'s\\b`,
      "giu",
    ),
  },
  {
    hint: /\b(?:waits?|waiting|needs?|requires?|depends?\s+on|blocked)\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:waits?\\s+(?:for|on)|(?:is|are)\\s+waiting\\s+(?:for|on)|must\\s+wait\\s+(?:for|on)|needs?|requires?|depends?\\s+on|(?:is|are)\\s+blocked\\s+(?:on|by))\\s+(?:me\\b|my\\b|the\\s+user(?:'s)?\\b|a\\s+human\\b|human\\b|manual\\b|(?:(?:our|the\\s+(?:team|owner|client|customer|manager|reviewer|designer|user)'s|legal|security|product|design|external|client|customer|manager|owner|team|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+)(?:decision|approval|review|sign[- ]?off|design|input|feedback|confirmation|ok|okay|go[- ]?ahead|green\\s+light)\\b)`,
      "giu",
    ),
  },
  {
    hint: /\bonly\s+(?:after|when|once)\b/iu,
    pattern: new RegExp(
      `(?:(?:start|begin|do|implement|run|tackle|take(?:\\s+on)?|pick\\s+up|work\\s+on|build|execute|proceed\\s+with|continue\\s+with|resume\\s+with|finish|complete)\\s+)?(${TASK_LIST_PATTERN})[^.!?\\n]{0,40}\\bonly\\s+(?:after|when|once)\\s+(?:(?:i|we|the\\s+user|a\\s+human|the\\s+owner|the\\s+team)\\b|(?:my|our|user|human|manual|external|legal|security|product|design|client|customer|manager|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b|(?!(?:t-\\d+|task|the|this|that|it|a|an|all|tests?|checks?|builds?|ci|lint|pr|prs|code|deploy|migration)\\b)[a-z][a-z0-9_-]{1,24}\\s+(?:approves?|signs?\\s+off|reviews?|confirms?|says?|gives?\\s+(?:the\\s+)?(?:ok|okay|go[- ]?ahead|green\\s+light)|agrees?|oks?|okays?))`,
      "giu",
    ),
  },
  {
    hint: /\bonly\b/iu,
    pattern: new RegExp(
      `\\bonly\\s+(?:start|begin|do|implement|run|tackle|take(?:\\s+on)?|pick\\s+up|work\\s+on|build|execute|proceed\\s+with|continue\\s+with|resume\\s+with|finish|complete)\\s+(${TASK_LIST_PATTERN})\\s+(?:after|when|once)\\s+(?:(?:i|we|the\\s+user|a\\s+human|the\\s+owner|the\\s+team)\\b|(?:my|our|user|human|manual|external|legal|security|product|design|client|customer|manager|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b|(?!(?:t-\\d+|task|the|this|that|it|a|an|all|tests?|checks?|builds?|ci|lint|pr|prs|code|deploy|migration)\\b)[a-z][a-z0-9_-]{1,24}\\s+(?:approves?|signs?\\s+off|reviews?|confirms?|says?|gives?\\s+(?:the\\s+)?(?:ok|okay|go[- ]?ahead|green\\s+light)|agrees?|oks?|okays?))`,
      "giu",
    ),
  },
  {
    hint: /\b(?:wait|hold|pause|stop)\b/iu,
    pattern: new RegExp(
      `\\b(?:wait|hold(?:\\s+off)?|pause|stop)\\s+(?:for|on)\\s+(?:me\\b|my\\b|the\\s+user(?:'s)?\\b|a\\s+human\\b|(?:(?:our|the\\s+(?:team|owner|client|customer|manager|reviewer|designer|user)'s|legal|security|product|design|external|client|customer|manager|owner|team|(?!(?:your|this|that|it|its|t-\\d+|task)'s\\b)[a-z][a-z0-9_-]{1,24}'s)\\s+)(?:approval|sign[- ]?off|review|ok|okay|go[- ]?ahead|confirmation|decision|input|feedback|green\\s+light)\\b)[^.!?\\n]{0,40}\\bbefore\\s+(?:(?:starting|beginning|doing|implementing|working\\s+on|running|touching)\\s+)?(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:owns?|own|takes?|take|handles?|handle|claims?|claimed|claim|does|do|finishes?|finish|completes?|complete|picks?|pick|has|doing|taking|owning|handling|working|finishing|completing|picking)\b/u,
    pattern: new RegExp(
      `\\b(?!(?:I|You|We|They|It|This|That|The|A|An|Please|Also|Now|Then|Next|Only|Just|Implement|Do|Finish|Complete|Build|Fix|Run|Start|Begin|Continue|Resume|Proceed|Take|Own|Handle|Tackle|Work|Skip|Leave|Drop|Keep|Save|Add|Plus|Note|Here|There|Increment|Task|Tasks|Step|Steps|Phase|Phases)\\b)[A-Z][A-Za-z0-9_-]{1,24}\\s+(?:(?:will|'ll|can|is\\s+going\\s+to|'s\\s+going\\s+to)\\s+)?(?:owns?|own|takes?(?:\\s+over)?|take(?:\\s+over)?|handles?|handle|claims?|claimed|claim|does|do|finishes?|finish|completes?|complete|picks?\\s+up|pick\\s+up|has|is\\s+(?:doing|taking|owning|handling|working\\s+on|finishing|completing|picking\\s+up)|'s\\s+(?:doing|taking|owning|handling|working\\s+on|finishing|completing|picking\\s+up))\\s+(${TASK_LIST_PATTERN.replaceAll("t-", "[Tt]-").replaceAll("tasks?", "[Tt]asks?").replaceAll("task", "[Tt]ask")})`,
      "gu",
    ),
  },
  {
    hint: /\b(?:later|tomorrow|tonight|next|another|monday|tuesday|wednesday|thursday|friday|saturday|sunday|after|separately)\b/iu,
    pattern: new RegExp(
      `(${TASK_LIST_PATTERN})\\s+(?:(?:can\\s+wait\\s+)?(?:for\\s+|until\\s+)?)?(?:later|tomorrow|tonight|next\\s+(?:week|sprint|session|time|pr|increment|month)|another\\s+(?:day|time|session)|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|after\\s+(?:lunch|dinner|the\\s+meeting|this\\s+meeting|i\\s+(?:return|get\\s+back|review|approve|check))|afterwards?|separately)\\b`,
      "giu",
    ),
  },
  {
    hint: /\b(?:later|tomorrow|tonight|next)\b/iu,
    pattern: new RegExp(
      `(?<!\\b(?:by|before)\\s+)\\b(?:later|tomorrow|tonight|next\\s+(?:week|sprint|session|time))\\s*,?\\s*(?:(?:we(?:'ll|\\s+will|\\s+can)|let's|lets|i(?:'ll|\\s+will))\\s+)?(?:do|finish|complete|implement|continue(?:\\s+with)?|resume(?:\\s+with)?|work\\s+on|pick\\s+up|tackle|handle|start|build)\\s+(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
];

// Explicit task assignments where the task IDs are the object of a work/scope verb
// (never incidental reference mentions like "Use the schema from T-03").
const ASSIGNED_TASK_PATTERNS: ReadonlyArray<HintGuardedPattern> = [
  {
    hint: /\b(?:implement|do|finish|complete|work|go|run|step|push|handle|fix|tackle|take|build|start|begin|continue|resume|proceed|pick|add|also|plus|focus|scope|scoped|assign|assigned|tasks?|lane|part|slice|assignment)\b/iu,
    pattern: new RegExp(
      `(?<!\\b(?:do\\s+not|don't|never|not|avoid|without|stop|no\\s+need\\s+to)\\s+)\\b(?:implement|do|finish|complete|work\\s+(?:on|through)|(?:go|run|step|push)\\s+through|handle|fix|run|tackle|take(?:\\s+on)?|build|start|begin|continue(?:\\s+with)?|resume(?:\\s+with)?|proceed(?:\\s+with)?|pick\\s+up|add|also|plus|focus\\s+on|scope(?:d)?\\s+to|assign(?:ed)?\\s+to|(?:your|my|this\\s+thread(?:'s)?)\\s+(?:tasks?|scope|lane|part|slice|assignment)\\s+(?:is|are))\\s+(?:(?:only|just)\\s+)?(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b\d{4,}[a-z]?\b/iu,
    pattern: new RegExp(
      `\\b(?:(?:increment|inc)\\s+#?\\d{4,}[a-z]?(?:-[a-z0-9-]+)*|\\d{4,}[a-z]?-[a-z0-9-]+|(?:implement|do|finish|complete|work\\s+on|handle|fix|run|tackle|take|build|start|begin|continue|resume|proceed\\s+with|pick\\s+up)\\s+#?\\d{4,}[a-z]?)(?:\\s*[:,—–-]\\s*|\\s*[(\\[]\\s*|\\s*,\\s*|\\s+)(?:(?:only|just|scope(?:d)?\\s+to|for|covering|including|specifically|namely|targeting|tasks?|items?)\\s*[:,—–-]?\\s*)*(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:tasks?|scope|items?)\s*[:—–-]/iu,
    pattern: new RegExp(
      `(?:^|[\\n.!?;—–-]\\s*)(?:(?:assigned|your|my\\s+assigned|target|in[- ]scope|active|selected)\\s+)?(?:tasks?|scope|items?)\\s*[:—–-]\\s*(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  {
    hint: /\b(?:just|only)\b/iu,
    pattern: new RegExp(
      `\\b(?:just|only)\\s+(${TASK_LIST_PATTERN})\\b(?!\\s+(?:is|are|was|were|has|have|had|needs?|requires?|uses?|touches?|changes?|modifies?|adds?|affects?|depends?|includes?|contains?|involves?|calls?|runs?|breaks?|fails?|passes?|can|will|should|must|may|might|could|would)\\b)`,
      "giu",
    ),
  },
  {
    hint: /[а-яё]/iu,
    pattern: new RegExp(
      `(?:^|[^\\p{L}\\p{N}_])(?:сделай(?:те)?|выполни(?:те)?|реализуй(?:те)?|закончи(?:те)?|заверши(?:те)?|почини(?:те)?|исправь(?:те)?|возьми(?:те)?|только)\\s+(?:(?:только|задач[уаи])\\s+)?(${TASK_LIST_PATTERN})`,
      "giu",
    ),
  },
  { hint: /\bonly\b/iu, pattern: new RegExp(`(${TASK_LIST_PATTERN})\\s+only\\b`, "giu") },
  {
    hint: ANY_INCREMENT_TASK_TOKEN,
    pattern: new RegExp(
      `(?:^|[\\n.!?;—–-][ \\t]*)(?:(?:ok(?:ay)?|alright|sure|great|now|next|then|please)[ \\t,!.:—–-]+)*(${TASK_LIST_PATTERN})(?=[ \\t]*(?:$|\\n|[.,!?;—–-](?=$|\\s|["')\\]])|\\b(?:of\\s+increment|next|now|please)\\b))`,
      "giu",
    ),
  },
];
export function stripGuardedPatterns(
  text: string,
  entries: ReadonlyArray<HintGuardedPattern>,
): string {
  let result = text;
  for (const entry of entries) {
    if (entry.hint.test(result)) result = result.replace(entry.pattern, " ");
  }
  return result;
}

const ADDITIVE_TASK_ASSIGNMENT =
  /^(?:(?:ok(?:ay)?|alright|sure|great|now|then|and|please)[\s,!.:—–-]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:also|plus|additionally|as\s+well)\b/iu;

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
  for (const entry of EXCLUDED_TASK_PATTERNS) {
    if (!entry.hint.test(text)) continue;
    for (const match of text.matchAll(entry.pattern)) {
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
  text = stripGuardedPatterns(text, EXCLUDED_TASK_PATTERNS)
    .replace(OTHER_OWNER_TASK_CLAUSE, " ")
    .replace(COMPLETED_STATUS_TASK_CLAUSE, " ");
  const upperBound = extractUpperBoundMaxTask(text);
  const textWithoutBounds = text
    .replace(EXCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(INCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(FIRST_N_TASKS_LIMIT, " ")
    .replace(FIRST_SINGLE_TASK_LIMIT, " ");
  const keys = new Set<string>();
  for (const entry of ASSIGNED_TASK_PATTERNS) {
    if (!entry.hint.test(textWithoutBounds)) continue;
    for (const match of textWithoutBounds.matchAll(entry.pattern)) {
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
  text = stripGuardedPatterns(text, EXCLUDED_TASK_PATTERNS)
    .replace(OTHER_OWNER_TASK_CLAUSE, " ")
    .replace(COMPLETED_STATUS_TASK_CLAUSE, " ")
    .replace(INCIDENTAL_REFERENCE_TASK_CLAUSE, " ")
    .replace(DESCRIPTIVE_TASK_SUBJECT_CLAUSE, " ")
    .replace(EXCLUSIVE_TASK_UPPER_BOUND, " ")
    .replace(INCLUSIVE_TASK_UPPER_BOUND, " ");
  text = stripGuardedPatterns(text, ASSIGNED_TASK_PATTERNS);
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
