/**
 * Decides when to start planning on partial speech and how to settle it with the final transcript.
 * Pure: the caller feeds partials, finals, ticks, mute and speaking changes with its own monotonic
 * clock and carries out the returned actions.
 *
 * - plan: a partial of at least `minWords` words, unchanged for `stableMs`, starts a speculative
 *   plan bound to `{utterance, revision}`. Phrases the instant grammar covers wait for the final,
 *   and so do words that end mid-phrase ("open the"). Each dropped plan doubles the quiet the
 *   next one needs, and an utterance gets at most `maxPlans` of them: a cancelled call is billed
 *   in full, and words that keep changing are better planned from the final.
 *   A speculative plan may only fly the companion and draw.
 * - drop: the plan bound to that revision is void (the words changed, a newer utterance started,
 *   the person muted, Persi started speaking, or the final came back empty). Drop its held lines.
 * - promote: the final reads the planned text, sign, digits and punctuation included (`planKey`);
 *   held lines may now be assessed as final.
 * - replace: the final differs; drop the plan and run the final text.
 * - run: a final with no plan.
 * - stop: a stop word as the whole final or as the first word of a partial. It is emitted once,
 *   at once, and latches: no plan starts from the rest of that utterance.
 * - afterStop: the final of a stopped utterance goes on past the stop words and may ask for
 *   something ("stop the music"). The caller knows whether the stop ended a task, so it decides
 *   with `requestAfterStop`, and says so when the words start nothing.
 * - missed: an utterance with words was open when Persi started speaking and was cut off there. It
 *   comes with the utterance's final, which the helper sends empty, and never runs.
 *
 * Every utterance at or below the retired high-water mark is closed, so a replayed, repeated or
 * late final never runs. Speech heard while muted, while Persi speaks or within the tail after it
 * retires its utterance.
 *
 * Revisions: the helper raises the revision on every changed partial, and a final's revision is at
 * least the last partial's. A plan is bound to `{utterance, revision}` and a revision is planned at
 * most once, so words that change without a new revision never revive an old plan's id. A final
 * older than the last partial closes the utterance without running it.
 */
import { matchInstant, namedControl, onlyLaunches, withoutFillers } from "./instantCommands.ts";
import { mayBeFileRequest, parseFileRequest } from "./openFiles.ts";
import { parseOpenRequest } from "./openRequests.ts";
import { parseRunTests } from "./runTests.ts";

export const VOICE_STABLE_MS = 350;
export const VOICE_MIN_WORDS = 3;
export const VOICE_SPEAKING_TAIL_MS = 600;
export const VOICE_MAX_PLANS = 2;
/**
 * New speech that starts this soon after a request's final may finish that request's sentence
 * when it stopped mid-phrase: the recognizer ends an utterance after half a second of silence,
 * often mid-thought. Speech that opens by carrying on ("and ...") needs no limit.
 */
export const VOICE_CONTINUE_MS = 2_000;
export const VOICE_STOP_PHRASES: readonly string[] = [
  "stop",
  "cancel",
  "no",
  "wait",
  "never mind",
  "nevermind",
  "hold on",
  "actually no",
  "actually wait",
  // The local model sometimes writes a spoken "Stop" in Cyrillic.
  "стоп",
];

export type VoiceAction =
  | {
      readonly type: "plan";
      readonly utterance: number;
      readonly revision: number;
      readonly text: string;
      readonly speculative: true;
    }
  | { readonly type: "drop"; readonly utterance: number; readonly revision: number }
  /** `revision` is the plan's; the final read the same words. */
  | {
      readonly type: "promote";
      readonly utterance: number;
      readonly revision: number;
      readonly text: string;
    }
  | {
      readonly type: "replace";
      readonly utterance: number;
      /** The final's revision. */
      readonly revision: number;
      readonly planRevision: number;
      readonly text: string;
    }
  | {
      readonly type: "run";
      readonly utterance: number;
      readonly revision: number;
      readonly text: string;
    }
  | { readonly type: "stop"; readonly utterance: number }
  | { readonly type: "afterStop"; readonly utterance: number; readonly text: string }
  | { readonly type: "missed"; readonly utterance: number; readonly text: string };

export interface VoiceIntentOptions {
  readonly stableMs?: number;
  readonly minWords?: number;
  /** Speech within this long after Persi stops speaking is treated as echo. */
  readonly speakingTailMs?: number;
  /** Whether a phrase belongs to the instant grammar; those never plan on a partial. */
  readonly isInstant?: (text: string) => boolean;
  /** Speculative plans one utterance may start. */
  readonly maxPlans?: number;
}

/**
 * Words that leave a phrase open: a plan on "open the", "search for" or "what is" is a plan on a
 * fragment.
 */
const OPEN_ENDING =
  /\b(?:and|or|but|the|a|an|to|of|in|on|at|for|with|from|into|onto|then|my|your|our|their|is|are|was|were|what|which|whats|what's|um|uh|erm)$/;

/** The words without the wake name and spoken courtesy ("hey Persi, please"). */
const spoken = (text: string): string => normalizeUtterance(withoutFillers(text).text);

/** Whether the words stop mid-phrase, so more speech is coming. */
export function endsOpen(text: string): boolean {
  return OPEN_ENDING.test(spoken(text));
}

/** Openings that start over instead of finishing the sentence before. */
const STARTS_OVER =
  /^(?:actually|instead|rather|sorry|i mean|scratch that|forget (?:that|it)|start over|new request|different (?:thing|request))\b/;

/** Words that take something back, anywhere in the request: "quit, no, don't", "leave it open". */
const DECLINES =
  /\b(?:no|not|don't|dont|do not|never|nevermind|never mind|leave it|keep it|cancel|stop|wait|hold on)\b|(?:^| )стоп(?: |$)/u;

/** Whether the words take back or refuse something anywhere, not only at the start. */
export function declines(text: string): boolean {
  return DECLINES.test(normalizeUtterance(text));
}

/** Openings that plainly carry on the sentence before: "and show my notifications". */
const CARRIES_ON =
  /^(?:and|or|but|then|also|plus|with|without|to|in|on|at|for|from|of|into|onto|by|that|which|so that|because|after that)\b/;

/**
 * Whether new speech may finish the sentence of the request before it. A correction, a fresh
 * start, a stop word, a refusal or a Guide lesson command is a request of its own.
 */
export function continuesRequest(text: string): boolean {
  const words = normalizeUtterance(text);
  return (
    words !== "" && !takesBack(text) && stopPhrase(text) === null && lessonCommand(text) === null
  );
}

/**
 * Whether `text` finishes the sentence `before` began: it may continue a request, and either
 * `before` stopped mid-phrase or `text` opens with a word that carries on. A complete request
 * ("which application is this") is never glued to the next one ("open a new tab").
 */
export function finishesSentence(before: string, text: string): boolean {
  return continuesRequest(text) && (endsOpen(before) || CARRIES_ON.test(spoken(text)));
}

/** Words about a step that was not wanted: "leave that alone", "that's the wrong one", "undo that". */
const REGRET = [
  String.raw`\bleave (?:it|that|this|them|those|these|everything)(?: (?:alone|be|as (?:it|that) is))\b`,
  String.raw`\b(?:that|this|it|that one|this one)(?:'s| is| was|s) (?:just )?(?:the |a |all )?(?:wrong|incorrect|mistake)\b`,
  String.raw`\b(?:the )?wrong (?:one|button|window|tab|app|page|place|thing|link|field|file|spot|key)\b`,
  String.raw`^(?:oh |oops |ah )?wrong\b`,
  String.raw`^(?:oh |oops |ah )?(?:undo (?:that|it|this)|take (?:that|it) back|hang on)\b`,
  String.raw`\b(?:i|you|we) (?:didn't|didnt|did not|shouldn't|should not|wouldn't) (?:\S+ )?(?:mean|want|ask|say|press|click|touch|do|have)\b`,
  // Only as the remark itself: "pick one that isn't expensive" is a detail.
  String.raw`^(?:(?:and|but|or|oh|well) )?(?:that|this|it)(?: one)? (?:isn't|isnt|wasn't|wasnt)\b`,
  String.raw`\bchanged my mind\b`,
].join("|");
const REGRETS = new RegExp(REGRET);
/**
 * Such words as the content of a message: "say it wasn't ready", "tell her I didn't have time".
 * They follow the verb of saying directly, so a refusal later in the sentence is still heard.
 */
const REPORTED = new RegExp(
  String.raw`\b(?:(?:tell|ask|remind|email|message|text)(?: (?!(?:it|this|that|why|if)\b)\S+){1,2}?|let \S+ know|say(?:ing)?(?: sorry)?|ask|mention|explain|write|reply)(?: (?:that|why|if|whether|because))? (?:${REGRET})`,
  "g",
);

/** Words that take back or correct what runs: "don't send that", "actually, the blue one". */
export function takesBack(text: string): boolean {
  const words = normalizeUtterance(text);
  if (declines(text) || STARTS_OVER.test(words)) return true;
  const said = spoken(text);
  // Only a carried-on detail ("and say it wasn't ready") brings content for the running request.
  return REGRETS.test(CARRIES_ON.test(said) ? said.replace(REPORTED, " ") : said);
}

/** Sounds, greetings and thanks: words that ask for nothing while a request runs. */
const FILLER_ONLY =
  /^(?:(?:um+|uh+|erm?|hmm*|mm+|mhm|ah|oh|ok|okay|yeah|yes|yep|sure|right|cool|great|good|nice|perfect|thanks|thank you|please|hello|hi|hey|persi|jarvis)(?: |$))+$/;

/** The words as said, for telling a repeat: signs and inner punctuation still count. */
const saidAs = (text: string): string =>
  withoutFillers(text)
    .text.toLowerCase()
    .replace(/[.,!?;:\u2026]+(?=\s|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** A view is enough for the grammar: only whether it matches is read, never the lines. */
const ANY_VIEW = {
  pointer: { x: 0, y: 0 },
  frame: { width: 1, height: 1 },
  nowMs: 0,
  lastScroll: { dy: 1, atMs: 0 },
} as const;

/**
 * What new final words are to the request `before` that still runs. A refusal or a correction is
 * always `new`, and so is a repeated scroll or key press: "scroll down" twice means two scrolls.
 */
export function relatesTo(before: string, text: string): "repeat" | "filler" | "detail" | "new" {
  if (takesBack(text) || stopPhrase(text) !== null || lessonCommand(text) !== null) return "new";
  if (FILLER_ONLY.test(normalizeUtterance(text))) return "filler";
  if (saidAs(text) !== "" && saidAs(before) === saidAs(text))
    return matchInstant(text, ANY_VIEW) !== null && !onlyLaunches(text) ? "new" : "repeat";
  return finishesSentence(before, text) ? "detail" : "new";
}

/** Whether the words an utterance was cut off with are mostly the reply's own words. */
export function echoesReply(text: string, reply: string): boolean {
  const heard = normalizeUtterance(text).split(" ").filter(Boolean);
  const said = new Set(normalizeUtterance(reply).split(" "));
  return heard.length > 0 && heard.filter((word) => said.has(word)).length / heard.length >= 0.7;
}

const ASKS =
  /^(?:what|whats|what's|where|wheres|where's|how|why|who|whose|which|when|is|are|am|was|were|does|did|do (?:you|i|we|they)|should|shall|has|have|tell me|explain|describe|show|find|point|highlight|locate|look at|read|help me (?:find|see|understand))\b/;
const COURTESY =
  /^(?:(?:please|can|could|would|will|you|hey|ok|okay|now|then|and|just|also|so|go ahead and|i want to|i want you to|i'd like you to|let's)\s+)*/;
const ACTION_VERB =
  /^(?:open|close|quit|launch|start|go|visit|navigate|browse|click|double click|press|tap|hit|push|type|write|enter|fill|put|paste|copy|cut|select|choose|pick|check|uncheck|tick|toggle|turn|switch|enable|disable|mute|unmute|play|pause|resume|skip|scroll|swipe|move|drag|resize|maximize|minimize|zoom|search|google|look up|send|reply|forward|post|share|submit|save|download|upload|delete|remove|clear|empty|add|create|make|compose|draft|rename|sign|log|accept|decline|approve|reject|join|leave|call|dial|sort|filter|refresh|reload|undo|redo|print|install|update|bookmark|subscribe|follow|like|mark|archive|star|pin|set|change|edit|insert|format|do|try|run|use|bring|take|increase|decrease|expand|collapse|minimise|maximise)\b/;

/**
 * Whether the words ask for something to be done on screen. A question, or a request to show,
 * find or explain, is answered by talking or pointing, so a turn that only talks is fine there.
 */
export function wantsAction(text: string): boolean {
  const words = spoken(text);
  if (ASKS.test(words)) return false;
  const rest = words.replace(COURTESY, "");
  return !ASKS.test(rest) && ACTION_VERB.test(rest);
}

/** An app or a page by name, or an act that only a screen has. */
const SCREEN_WORK =
  /\b(?:(?:in|on|using|with) (?:my |the )?(?:google )?(?:chrome|safari|firefox|edge|arc|brave|browser|finder|numbers|excel|sheets|keynote|powerpoint|pages|word|notes|textedit|maps|calendar|calculator|spotify|music|youtube|wikipedia|screen)|open (?!source\b)\S+|go to \S+|visit \S+|fill (?:in|out)|scroll|click|[\w-]+\.(?:com|org|net|dev|io|gov|edu))\b/;
/** Work that is Persi's: the person names it, or it is about code or many files. */
const FOR_PERSI =
  /\b(?:persi|threads?|agents?|codex|claude|code|repo(?:sitory)?|pull requests?|commits?|branch|script|codebase|bug|(?:all|every|each|my|these) (?:files?|documents?|folders?))\b/;

/**
 * Whether a request plainly is work on this screen: "in Chrome, fill in the form". A planner that
 * wants to hand such a request to Persi is told once to do it here.
 */
export const doneOnScreen = (text: string): boolean => {
  const words = normalizeUtterance(text);
  return SCREEN_WORK.test(words) && !FOR_PERSI.test(words);
};

/**
 * Lower case, spaces collapsed, punctuation removed unless it sits between two letters or digits:
 * "Find the weather." equals "find the weather", but "A-B" differs from "A B" and "1,000" from
 * "1000". A typeset apostrophe is a plain one, or "don’t" would not read as a refusal.
 */
export function normalizeUtterance(text: string): string {
  return tidy(text.toLowerCase());
}

/** `normalizeUtterance` with the case kept, for telling a name from a word. */
const tidy = (text: string): string =>
  text
    .replace(/\u2019/g, "'")
    .replace(/(?<![\p{L}\p{N}])\p{P}+|\p{P}+(?![\p{L}\p{N}])/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The words as a plan reads them: spacing, the case of the first letter and one trailing full stop
 * or exclamation mark ignored, nothing else. Inner case, signs, a decimal point, commas, quotes, a
 * question mark and identifiers all count, so "Set the value to -1" never promotes a plan made for
 * "Set the value to 1", and "type ABC123" never promotes a plan made for "type abc123".
 */
export function planKey(text: string): string {
  const words = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*[.!]$/u, "")
    .trim();
  return words.charAt(0).toLowerCase() + words.slice(1);
}

/** Courtesy, the assistant's name and fillers in front of a stop. */
const BEFORE_STOP =
  /^(?:(?:please|ok|okay|just|can you|could you|hey|persi|jarvis|um+|uh+|oh)(?: |$))+/;

/** The same in the words as they were written down. */
const SPOKEN_BEFORE_STOP =
  /^(?:(?:please|ok|okay|just|can you|could you|hey|persi|jarvis|um+|uh+|oh)(?:[\s,.!]+|$))+/i;

/**
 * Whether the words stop the running task: `whole` when they are only stop words ("no", "stop
 * stop"), `first` when a stop word opens them ("wait, not that one"), otherwise null.
 */
export function stopPhrase(text: string): "whole" | "first" | null {
  const said = normalizeUtterance(text);
  const bare = said.replace(BEFORE_STOP, "");
  // "Please stop" and "Jarvis, stop" are only a stop. "Please stop the music" is a request.
  if (bare !== said) return stopPhrase(bare) === "whole" ? "whole" : null;
  const words = said.split(" ").filter(Boolean);
  if (words.length === 0) return null;
  const at = (i: number): number => {
    for (const phrase of VOICE_STOP_PHRASES) {
      const parts = phrase.split(" ");
      if (parts.every((part, k) => words[i + k] === part)) return parts.length;
    }
    return 0;
  };
  const first = at(0);
  if (first === 0) return null;
  for (let i = first; i < words.length;) {
    const n = at(i);
    if (n === 0) return "first";
    i += n;
  }
  return "whole";
}

/**
 * Whether the words may be a "no" that answers an open question: "no", "no, only April". Another
 * stop word right after it ("no, stop", "no, wait") still stops.
 */
export function opensWithNo(text: string): boolean {
  const words = normalizeUtterance(text).split(" ");
  return words[0] === "no" && stopPhrase(words.slice(1).join(" ")) === null;
}

/** Stop words that only ever stop: what follows them is never run as a new request. */
const HARD_STOP_WORDS = new Set(["stop", "cancel", "never", "nevermind", "стоп"]);

/** The shapes a correction must take: "X instead", "it was X not Y", "I meant X". */
const CORRECTION_SHAPE =
  /(?:^| )instead(?: |$)|^(?:it was|it's|its|it is|i meant|i mean|that was|that's|thats|make it|it should be) .+ not .+|^(?:i meant|i mean|it should be) .+/;

/**
 * The correction after a stop word ("no, d4 instead", "wait, it was 18.90 not 18.40"), or null
 * when the words only stop ("wait, not that one", "stop", "no no"). This alone decides for a typed
 * line; `requestAfterStop` holds speech to a narrower shape.
 * t101: a line that opens with "stop" or "cancel" only stops, and the rest runs only in an
 * explicit correction shape, so "wait, don't close that tab" never becomes a new action.
 */
export function correctionAfterStop(text: string): string | null {
  if (stopPhrase(text) !== "first") return null;
  const words = normalizeUtterance(text).split(" ").filter(Boolean);
  if (words.length === 0 || HARD_STOP_WORDS.has(words[0]!)) return null;
  let i = 0;
  for (;;) {
    let n = 0;
    for (const phrase of VOICE_STOP_PHRASES) {
      const parts = phrase.split(" ");
      if (parts.every((part, k) => words[i + k] === part)) n = Math.max(n, parts.length);
    }
    if (n === 0) break;
    if (words.slice(i, i + n).some((word) => HARD_STOP_WORDS.has(word))) return null;
    i += n;
  }
  const rest = words.slice(i).join(" ");
  return words.length - i >= 2 && CORRECTION_SHAPE.test(rest) ? rest : null;
}

/** One stop phrase at the start of the words, with the pause after it. */
const STOP_OPENING =
  /^[\s\p{P}]*(stop|cancel|no|wait|actually[\s\p{P}]+(?:no|wait)|never\s+mind|nevermind|hold\s+on|стоп)(?![\p{L}\p{N}]|['’-][\p{L}\p{N}])([\s.,!?;:\u2026\u2013\u2014]*)/iu;

/** "hold on a second, then ...": the pause itself asks for nothing. */
const PAUSE_WORDS =
  /^(?:just\s+)?(?:a|one)\s+(?:second|sec|moment|minute|bit)\b[\s.,!?;:\u2026\u2013\u2014]*(?:(?:and|then)\s+)*/i;

/** The words past the stop words. `verb`: the "stop" or "cancel" they are the object of. */
function pastStop(text: string): { readonly rest: string; readonly verb: string | null } {
  let rest = text.trim();
  let verb: string | null = null;
  for (let m = STOP_OPENING.exec(rest); m; m = STOP_OPENING.exec(rest)) {
    verb = /^(?:stop|cancel)$/i.test(m[1]!) && /^\s+$/.test(m[2]!) ? rest : null;
    rest = rest.slice(m[0].length);
  }
  return { rest: verb === null ? rest.replace(PAUSE_WORDS, "") : rest, verb };
}

/** Words that add nothing to a stop: "stop it right now", "cancel that", "no, I said stop". */
const BARE_STOP =
  /(?<!\S)(?:i said (?:stop|no|wait)|doing (?:it|that|this)|right (?:now|there)|(?:just )?(?:a|one) (?:second|sec|moment|minute|bit)|it|that|this|everything|now|already|just|enough|stop|cancel|no|wait|hold on)(?!\S)/g;
/** One plain refusal of the step: "don't press that", "not the red one", "leave it". */
const REFUSAL =
  /^(?:please )?(?:(?:don't|dont|do not)(?: (?!stop\b)\S+(?: (?:the|my|that|this))?(?: (?!the\b|my\b|that\b|this\b)\S+)?)?|not(?: (?:the|my|that|this)(?: \S+)?(?: (?!the\b|my\b|that\b|this\b)\S+)?)?|(?:leave|forget) (?:it|that|this)(?: alone)?)(?: (?:now|yet|please|again))*$/;

/** Whether the final words only stop: no more than a pause, thanks or one refusal follows. */
export function onlyStops(text: string): boolean {
  const words = normalizeUtterance(pastStop(text).rest);
  const more = words.replace(BARE_STOP, " ").replace(/\s+/g, " ").trim();
  return more === "" || FILLER_ONLY.test(more) || REFUSAL.test(words);
}

/** What a person stops or cancels on a computer. */
const STOPPABLE =
  "(?:music|songs?|tracks?|videos?|movies?|playback|podcasts?|radio|timers?|alarms?|(?:screen )?(?:recording|sharing)|screen ?share|downloads?|meetings?|events?|appointments?)";
/** "stop the music that's playing", "cancel my 3 pm meeting with Bob", and no other object. */
const STOP_REQUEST = new RegExp(
  String.raw`^(?:stop|cancel) (?:(?:sharing|recording) (?:my|the|this) screen|(?:playing )?(?:(?:all )?(?:the|my|our|this|that|these|those|next|all|(?!(?:that|it|there)'s)\S+'s) (?:(?!(?:the|my|this|that|on|in|to|of|and)\b)\S+ ){0,3})?${STOPPABLE})(?: that's)?(?: (?:playing|running|ringing|at|on|in|with|from|for|about|called|now|right|please|today|tonight|tomorrow|later|this|next)(?: \S+){0,6})?$`,
);

/** Words that tell what happened or who acts, so the sentence is no request. */
const TELLS =
  /\b(?:i|you|he|she|we|they|is|are|was|were|will|would|can|can't|could|should|has|had|did|does|let|went|sent|sends|took|takes|goes|skips|loses|opens|closes|wrong|mistake|myself|nothing|\p{L}{3,}(?<!e)ed)\b/u;
/** The words in lower case, with a description ("the tab that is open") made one word. */
const described = (words: string): string =>
  words.toLowerCase().replace(/ (?:(?:that|which) (?:is|are|was)|which's|i have)(?= )/g, " that's");

/** Names and numbers: "Safari", "Google Chrome", "d4", "18.90", "3 pm", "page 3". */
const NAME =
  /^(?:(?:page|number|option|row|line|slide) (?=\d))?(?:\p{Lu}[\p{L}\p{N}'.&-]*|[$€£]?\p{L}?\d\S*)(?: (?:\p{Lu}[\p{L}\p{N}'.&-]*|\d\S*|[ap]\.?m|percent|dollars|euros)){0,3}$/u;
/** A choice: "blue", "the left", "the second one". */
const CHOICE =
  /^(?:(?:the )?(?:red|green|blue|yellow|orange|purple|pink|black|white|gr[ae]y|left|right|top|bottom|first|second|third|last|next|previous|other|today|tomorrow)|(?:the|this|that)(?: (?!the\b|my\b)\S+){0,2} one)$/;
/** Something on the screen: "the other window", "my last email", "the one on the left". */
const ON_SCREEN = new RegExp(
  String.raw`^(?:(?:the|my) (?:(?!(?:the|my)\b)\S+ ){0,2}|this |that )(?:one|button|tab|window|link|file|folder|page|app|field|box|menu|icon|row|column|line|slide|message|e-?mail|document|invoice|report|note|list|chat|project|photo|picture|image|account|number|date|name|${STOPPABLE})(?: (?:on|at|in|from) (?:(?:the|my) )?\S+)?$`,
);
const isValue = (words: string): boolean => NAME.test(words) || CHOICE.test(words.toLowerCase());
const isThing = (words: string): boolean => isValue(words) || ON_SCREEN.test(words.toLowerCase());

const LEAD_IN =
  /^(?:(?:actually|oh|sorry|well|please|hey|ok|okay|now|then|and|just|(?:can|could|would|will) you|i want you to|i'd like you to) )+/i;
/** Verbs that open as many remarks ("quit clicking", "call my boss") as requests. */
const LOOSE_VERB = /^(?:quit|call|check|do|leave|like|mark|take|try) /i;

const DOES = new RegExp(String.raw`${ACTION_VERB.source}|^(?:show|find|get|read)\b`, "i");

/** Whether the words name what should have been done: "d4 instead", "I meant the blue one". */
function corrects(rest: string): boolean {
  const words = tidy(rest)
    .replace(LEAD_IN, "")
    .replace(/ please$/i, "");
  const fits = (parts: readonly string[], of: (part: string) => boolean): boolean =>
    parts.every((part) => !TELLS.test(described(part)) && !declines(part) && of(part));
  const meant = /^i (meant|mean) (?:to say )?(.+?)(?: not (.+))?$/i.exec(words);
  // "I mean the kids" is as often said to somebody else.
  if (meant)
    return fits(meant.slice(2).filter(Boolean), /^mean$/i.test(meant[1]!) ? isValue : isThing);
  const swap = /^(it was|it's|its|it is|it should be|make it) (.+?) not (.+)$/i.exec(words);
  if (swap) return fits(swap.slice(2), /^make/i.test(swap[1]!) ? () => true : isValue);
  const instead = /^(?:instead (.+)|(.+?) instead(?: of (.+))?)$/i.exec(words);
  if (!instead) return false;
  const named = (instead[1] ?? instead[2]!).replace(LEAD_IN, "");
  const asked = !LOOSE_VERB.test(named) && DOES.test(named);
  return (
    fits([instead[3] ?? ""], (part) => part.split(" ").length <= 6) &&
    fits([named], (part) =>
      asked ? /^\S+(?: \S+){1,11}$/.test(part) : isThing(part.replace(LOOSE_VERB, "")),
    )
  );
}

/**
 * What the final words of a stopped utterance still ask for, or null when they start nothing: a
 * second press is worse than asking once more. After "no", "wait" or "hold on" only an explicit
 * correction runs ("the blue one instead", "I meant Safari", "it was 18.90 not 18.40"). "stop" and
 * "cancel" only ever stop the task that ran (`stopped`); with none they may be the request itself,
 * for the few things a person stops on a computer ("stop the music"). The answer has no stop word:
 * the caller keeps the original words for every safety check.
 */
export function requestAfterStop(text: string, stopped: boolean): string | null {
  // The first partial read as a stop word and the final did not.
  if (stopPhrase(text) === null) {
    // "Please stop" went on as "please stop the music".
    const bare = text.trim().replace(SPOKEN_BEFORE_STOP, "");
    if (bare !== text.trim() && stopPhrase(bare) === "first")
      return requestAfterStop(bare, stopped);
    return stopped || declines(text) ? null : text.trim() || null;
  }
  const { rest, verb } = pastStop(text);
  if (verb !== null) {
    const words = described(normalizeUtterance(verb));
    const asks = !stopped && !declines(rest) && !TELLS.test(words) && STOP_REQUEST.test(words);
    return asks ? verb : null;
  }
  if (correctionAfterStop(text) === null || !corrects(rest)) return null;
  // "Open Safari instead" is a plain request once the first one is over.
  return DOES.test(tidy(rest).replace(LEAD_IN, ""))
    ? rest.replace(/,?\s+instead\s*[.!]*$/i, "")
    : rest;
}

const LESSON_REPEAT = new Set([
  "repeat",
  "repeat that",
  "repeat the step",
  "repeat the last step",
  "repeat this step",
  "say that again",
  "say it again",
  "show me again",
  "show that again",
  "again",
  "one more time",
]);

const LESSON_BACK = new Set([
  "back",
  "go back",
  "step back",
  "go back a step",
  "go back one step",
  "back one step",
  "previous step",
  "the previous step",
  "show the previous step",
]);

/**
 * A Guide lesson command, matched as whole words only: `repeat` shows the current step again,
 * `back` the one before it. A longer request ("go back to the inbox") is not one.
 */
export function lessonCommand(text: string): "repeat" | "back" | null {
  const words = normalizeUtterance(text)
    .replace(/^please /, "")
    .replace(/ please$/, "");
  if (LESSON_REPEAT.has(words)) return "repeat";
  if (LESSON_BACK.has(words)) return "back";
  return null;
}

/** A bare answer by place, as `answerChoice` reads it: "the second one", "number two", "the last". */
const TIE_ANSWER =
  /^(?:the )?(?:number |option )?(?:first|1st|one|1|second|2nd|two|2|third|3rd|three|3|fourth|4th|four|4|last)(?: one)?$/i;

/** The instant grammar and the lesson commands never plan on a partial. */
const instantByDefault = (heard: string): boolean =>
  isInstantPhrase(withoutFillers(heard).text) || isInstantPhrase(heard);

const isInstantPhrase = (text: string): boolean =>
  lessonCommand(text) !== null ||
  // A plain open ("open the billing project in VS Code") is settled on this Mac with no model,
  // from the final words: a plan on its partial would be a model call for nothing.
  parseOpenRequest(text) !== null ||
  // "Run the test" is a local routine in the editor in front, also settled with no model.
  parseRunTests(text) !== null ||
  // "Open the entry file of this project", "show me main.py": a file of the project in front is
  // found on this Mac with no model, and so is the start of one ("open the main", "show me main
  // dot"). A plan on its partial would send the screen to a model for nothing.
  parseFileRequest(text) !== null ||
  mayBeFileRequest(text) ||
  // "The second one": the answer to a question about a tie (two files, two apps) is settled on
  // this Mac, with the question it answers. Alone it asks nothing a model could plan.
  TIE_ANSWER.test(text.trim().replace(/[\s.!?]+$/, "")) ||
  namedControl(text) !== null ||
  // "Put Safari and Notes" may still become a local split, and "maximize" a window step. Wait
  // for the complete phrase.
  /^(?:please\s+)?(?:(?:put|tile|snap|split|arrange|switch to|bring up)\s|move (?:the window|this|it)\b|maximi[sz]e\b|maxim(?:um)? (?:eyes|ice)\b|(?:go |make it |exit |leave )?full[ -]?screen\b|fill the\b)/i.test(
    text.trim(),
  ) ||
  // "Open a Google Chrome tab and open LinkedIn" may still become a local site visit: an opening
  // that so far names only a browser, a tab or courtesy words waits for the complete phrase.
  /^(?:(?:please|can|could|would|will|you|hey|ok|okay)\s+)*(?:open|go to|visit|launch)(?:\s+(?:a|the|new|google|chrome|safari|firefox|arc|brave|edge|microsoft|browser|tab|window|in|on|and|then|with|to|for|open|go|visit))*[\s.!?]*$/i.test(
    text.trim(),
  ) ||
  // A prior scroll is only needed at dispatch. Defer every possible repeat until the final.
  matchInstant(text, ANY_VIEW) !== null;

interface Utterance {
  readonly id: number;
  revision: number;
  text: string;
  normalized: string;
  /** `planKey` of the words: what a plan is bound to and compared with. */
  key: string;
  changedAt: number;
  plan: { readonly revision: number; readonly key: string } | null;
  /** The highest revision a plan was bound to; a new plan needs a higher one. */
  planned: number;
  /** Speculative plans started for this utterance. */
  plans: number;
  stopped: boolean;
}

export class VoiceIntent {
  readonly #stableMs: number;
  readonly #minWords: number;
  readonly #tailMs: number;
  readonly #isInstant: (text: string) => boolean;
  readonly #maxPlans: number;
  #current: Utterance | null = null;
  #retired = 0;
  #latched = false;
  #muted = false;
  #speaking = false;
  #quietUntil = Number.NEGATIVE_INFINITY;
  /** The words of the utterance Persi's voice cut off; reported once, with its final. */
  #unheard: { readonly utterance: number; readonly text: string } | null = null;

  constructor(options: VoiceIntentOptions = {}) {
    this.#stableMs = options.stableMs ?? VOICE_STABLE_MS;
    this.#minWords = options.minWords ?? VOICE_MIN_WORDS;
    this.#tailMs = options.speakingTailMs ?? VOICE_SPEAKING_TAIL_MS;
    this.#maxPlans = options.maxPlans ?? VOICE_MAX_PLANS;
    // Overrides can add local commands but cannot make the fixed grammar speculative.
    this.#isInstant = options.isInstant
      ? (text) => instantByDefault(text) || options.isInstant!(text)
      : instantByDefault;
  }

  /** The open utterance, or null. */
  get utterance(): number | null {
    return this.#current?.id ?? null;
  }

  /** Every utterance at or below this is closed. */
  get retired(): number {
    return this.#retired;
  }

  /** The words heard so far in the open utterance, or "". */
  get heard(): string {
    return this.#current?.text ?? "";
  }

  /** Whether the open utterance's words stood still long enough to act on them. */
  stable(nowMs: number): boolean {
    return this.#current !== null && nowMs - this.#current.changedAt >= this.#stableMs;
  }

  /** A stop word was heard and no newer utterance has started. */
  get latched(): boolean {
    return this.#latched;
  }

  /** Whether the plan bound to `{utterance, revision}` is still live. Check before each effect. */
  isLive(utterance: number, revision: number): boolean {
    const u = this.#current;
    return !!u && u.id === utterance && !u.stopped && u.plan?.revision === revision;
  }

  #deaf(nowMs: number): boolean {
    return this.#muted || this.#speaking || nowMs < this.#quietUntil;
  }

  /** Closes the open utterance; its live plan is dropped. */
  #retire(): VoiceAction[] {
    const u = this.#current;
    if (!u) return [];
    this.#current = null;
    this.#retired = Math.max(this.#retired, u.id);
    return u.plan ? [{ type: "drop", utterance: u.id, revision: u.plan.revision }] : [];
  }

  /** The utterance this event belongs to, opening it if it is new; null when it is closed. */
  #open(utterance: number, revision: number, nowMs: number, out: VoiceAction[]): Utterance | null {
    if (!Number.isInteger(utterance) || utterance <= this.#retired) return null;
    const known = this.#current;
    if (known && utterance < known.id) return null;
    if (known && utterance === known.id) return known;
    out.push(...this.#retire());
    this.#latched = false;
    const next: Utterance = {
      id: utterance,
      revision,
      text: "",
      normalized: "",
      key: "",
      changedAt: nowMs,
      plan: null,
      planned: 0,
      plans: 0,
      stopped: false,
    };
    this.#current = next;
    return next;
  }

  #stop(u: Utterance): VoiceAction[] {
    const out: VoiceAction[] = u.plan
      ? [{ type: "drop", utterance: u.id, revision: u.plan.revision }]
      : [];
    u.plan = null;
    u.stopped = true;
    this.#latched = true;
    out.push({ type: "stop", utterance: u.id });
    return out;
  }

  /** `answers`: these words answer an open question, so a "no" in front of them is no stop. */
  onPartial(
    utterance: number,
    revision: number,
    text: string,
    nowMs: number,
    answers = false,
  ): VoiceAction[] {
    if (this.#deaf(nowMs)) return this.#ignore(utterance);
    const out: VoiceAction[] = [];
    const u = this.#open(utterance, revision, nowMs, out);
    if (!u || u.stopped || revision < u.revision) return out;
    const normalized = normalizeUtterance(text);
    const key = planKey(text);
    if (!answers && stopPhrase(text) !== null) return [...out, ...this.#stop(u)];
    u.revision = revision;
    if (key !== u.key) {
      u.normalized = normalized;
      u.key = key;
      u.text = text.trim();
      u.changedAt = nowMs;
      if (u.plan && u.plan.key !== key) {
        out.push({ type: "drop", utterance: u.id, revision: u.plan.revision });
        u.plan = null;
      }
    }
    return [...out, ...this.#evaluate(nowMs)];
  }

  onTick(nowMs: number): VoiceAction[] {
    return this.#evaluate(nowMs);
  }

  /**
   * Fix 4: the helper heard the first quiet after `revision` of `utterance`. Only for the words
   * now held: it skips the stability wait and nothing else, and the deaf window is judged on the
   * real clock, so Persi's own speech never starts a plan.
   */
  onQuiet(utterance: number, revision: number, nowMs: number): VoiceAction[] {
    const u = this.#current;
    if (!u || u.id !== utterance || u.revision !== revision) return [];
    return this.#evaluate(nowMs, true);
  }

  #evaluate(nowMs: number, quiet = false): VoiceAction[] {
    const u = this.#current;
    if (!u || u.stopped || u.plan || this.#deaf(nowMs)) return [];
    if (u.plans >= this.#maxPlans) return [];
    if (!quiet && nowMs - u.changedAt < this.#stableMs * 2 ** u.plans) return [];
    const words = u.normalized ? u.normalized.split(" ").length : 0;
    if (words < this.#minWords || this.#isInstant(u.text) || endsOpen(u.text)) return [];
    // A "no" held as a possible answer waits for its final words, even if the question closes.
    if (stopPhrase(u.text) !== null) return [];
    if (u.revision <= u.planned) return [];
    u.plan = { revision: u.revision, key: u.key };
    u.planned = u.revision;
    u.plans++;
    return [
      { type: "plan", utterance: u.id, revision: u.revision, text: u.text, speculative: true },
    ];
  }

  onFinal(
    utterance: number,
    revision: number,
    text: string,
    nowMs: number,
    answers = false,
  ): VoiceAction[] {
    if (this.#deaf(nowMs)) return [...this.#ignore(utterance), ...this.#missed(utterance)];
    const out: VoiceAction[] = [];
    const u = this.#open(utterance, revision, nowMs, out);
    if (!u) return [...out, ...this.#missed(utterance)];
    if (revision < u.revision) return [...out, ...this.#retire()];
    const plan = u.plan;
    const stopped = u.stopped;
    u.plan = null;
    this.#current = null;
    this.#retired = Math.max(this.#retired, u.id);
    if (stopped) return [...out, ...this.#afterStop(u.id, text)];
    const normalized = normalizeUtterance(text);
    if (!answers && stopPhrase(text) !== null) {
      this.#latched = true;
      if (plan) out.push({ type: "drop", utterance: u.id, revision: plan.revision });
      out.push({ type: "stop", utterance: u.id });
      return [...out, ...this.#afterStop(u.id, text)];
    }
    if (!plan)
      return normalized
        ? [...out, { type: "run", utterance: u.id, revision, text: text.trim() }]
        : out;
    if (!normalized) return [...out, { type: "drop", utterance: u.id, revision: plan.revision }];
    // Promotion compares the plan's exact words: a dropped sign or comma means a new plan.
    // Direct finals always re-read the current view and run the local grammar.
    // A normalized text match alone cannot authorize a speculative target.
    return !this.#isInstant(text) && planKey(text) === plan.key
      ? [...out, { type: "promote", utterance: u.id, revision: plan.revision, text: text.trim() }]
      : [
          ...out,
          {
            type: "replace",
            utterance: u.id,
            revision,
            planRevision: plan.revision,
            text: text.trim(),
          },
        ];
  }

  #afterStop(utterance: number, text: string): VoiceAction[] {
    return onlyStops(text) ? [] : [{ type: "afterStop", utterance, text: text.trim() }];
  }

  #missed(utterance: number): VoiceAction[] {
    const cut = this.#unheard;
    if (cut?.utterance !== utterance) return [];
    this.#unheard = null;
    return [{ type: "missed", ...cut }];
  }

  /** Speech while deaf retires its utterance, so its later final never runs either. */
  #ignore(utterance: number): VoiceAction[] {
    if (!Number.isInteger(utterance) || utterance <= this.#retired) return [];
    const out = this.#current && this.#current.id <= utterance ? this.#retire() : [];
    this.#retired = Math.max(this.#retired, utterance);
    return out;
  }

  /**
   * Closes the open utterance: its plan is dropped and its later partials and final never run.
   * Call it for a typed request before running the typed text, which has no utterance of its own.
   */
  retire(): VoiceAction[] {
    this.#unheard = null;
    return this.#retire();
  }

  /** Mute stops listening without ending the session; the open utterance is dropped. */
  onMute(on: boolean): VoiceAction[] {
    this.#muted = on;
    this.#unheard = null;
    return on ? this.#retire() : [];
  }

  /** Persi started or stopped speaking. Listening resumes `speakingTailMs` after it stops. */
  onSpeaking(on: boolean, nowMs: number): VoiceAction[] {
    if (on) {
      this.#speaking = true;
      // The helper stops listening now and ends this utterance with an empty final. Its stop words
      // already acted; the rest of a stopped utterance is not worth a repeat.
      const u = this.#current;
      if (u && !u.stopped && u.normalized) this.#unheard = { utterance: u.id, text: u.text };
      return this.#retire();
    }
    if (this.#speaking) this.#quietUntil = nowMs + this.#tailMs;
    this.#speaking = false;
    return [];
  }
}
