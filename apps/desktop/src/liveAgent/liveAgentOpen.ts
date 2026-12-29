/**
 * Opening an app, a project or a folder by the name a person says, with no model call (contract
 * t80, lane D). `parseOpenRequest` reads the words; this module finds what they name in the
 * helper's app index, Persi's project list and the helper's folder results, and builds the typed
 * commands the loop runs through its usual gate. Every name here is untrusted text: it is ranked,
 * never followed, and a name read back is cleaned first. A folder path comes only from the project
 * list or the helper's folder results, never from words, and is checked again with `isFolderPath`.
 *
 * A tie asks once, by name, and keeps the question so "the second one" or "VS Code" answers it.
 * Nothing found for "open X" answers at once with the nearest names. For "switch to", "bring up"
 * and the like an unknown name goes on to the site grammar and the planner.
 */
import {
  APP_ALIASES,
  compactName,
  matchFolder,
  nameReply,
  nameWords,
  spokenName,
  type AppEntry,
  type FolderEntry,
  type NameMatch,
  type NameTier,
} from "@specweave-studio/shared/liveAgent/appNames";
import { quoteText, type PlaceAsk } from "@specweave-studio/shared/liveAgent/commandLines";
import {
  matchSite,
  namesSitePlace,
  namesWebPage,
  speedInstruction,
  withoutFillers,
} from "@specweave-studio/shared/liveAgent/instantCommands";
import { answerFile } from "@specweave-studio/shared/liveAgent/openFiles";
import {
  parseOpenRequest,
  type OpenRequest,
  openSlot,
} from "@specweave-studio/shared/liveAgent/openRequests";
import {
  LIVE_AGENT_MAX_FOLDER_QUERY,
  isFolderPath,
  type AgentCommand,
  type LiveAgentFolderEntry,
  type LiveAgentPlatform,
  type LiveAgentProject,
} from "@specweave-studio/shared/liveAgent/protocol";
import { isPersiBundleId } from "@specweave-studio/shared/liveAgent/protectedApps";
import { isTerminalApp, opensAlone } from "@specweave-studio/shared/liveAgent/safetyRules";

import {
  isDeniedEntryOn,
  isFolderEditorOn,
  matchAppOn,
  onThisMachine,
  sameAppId,
} from "./liveAgentApps.ts";

/** A question about a tie is answered only within this long, and only by the next request. */
export const CHOICE_TTL_MS = 60_000;
/** Persi's project list is asked again after this long. */
export const PROJECTS_TTL_MS = 30_000;
/** The most folders asked of the helper per lookup. */
export const FOLDER_LOOKUP_LIMIT = 20;

/** How a lookup came out, for the log: codes only, never a name. */
export interface OpenResolved {
  readonly kind: "app" | "folder" | "file" | "choose" | "none";
  readonly tier?: NameTier;
  /** The app is a protected one. Its kind only, so the log can say why it was handled apart. */
  readonly guarded?: "persi" | "terminal" | "settings" | "passwords";
}

/**
 * Where the names come from. Each answer is untrusted. A settled open sends none of them to a
 * model; only a planner `open` that was not found gets the closest app names back as feedback
 * (`#nearestApps` in the loop). Project and folder names never go to a model from here.
 */
export interface OpenLookup {
  /** The helper's app index, or null when it could not be had. */
  apps(): Promise<readonly AppEntry[] | null>;
  /** Persi's projects on this Mac; empty when unknown. */
  projects(): Promise<readonly LiveAgentProject[]>;
  /** Folders whose name contains `query`; empty when the helper does not offer the search. */
  folders(query: string): Promise<readonly LiveAgentFolderEntry[]>;
  /** The bundle id of the app in front. */
  readonly front: string;
  /** The helper opens folders (`folders` capability); without it a folder step is not settled. */
  readonly folderOpen: boolean;
  /**
   * The helper's platform: macOS when absent. On Windows apps are named by app id (`msedge.exe`),
   * folders are drive paths and the protected apps are the Windows ones.
   */
  readonly platform?: LiveAgentPlatform;
  /**
   * The person's profile folder, Windows only: Desktop, Documents, Downloads and Pictures said by
   * name open there when the helper's folder search does not name them itself.
   */
  readonly home?: string;
}

/** One step to run: a typed command and the line the history and the decider show. */
export interface OpenStepPlan {
  readonly command: AgentCommand;
  readonly canonical: string;
  /** The app or a folder editor is one the safety rules never open. */
  readonly denied: boolean;
  /**
   * A protected Mac app (Persi, a terminal, System Settings, a password manager): it is brought
   * forward by itself, as Spotlight does, and the request ends there. Never looked at or used.
   */
  readonly alone?: true;
  /** The app's own name, cleaned, for the line said when it is denied. */
  readonly label: string;
}

/** Answers chosen earlier for a step: from a question, by the person. */
interface StepChoice {
  readonly app?: AppEntry;
  readonly folder?: FolderEntry;
  readonly appFor?: AppEntry;
}
type Choices = Readonly<Record<number, StepChoice>>;

/** The question asked about a tie in an open request, kept for the next request to answer. */
export interface OpenChoice {
  readonly request: OpenRequest;
  readonly text: string;
  readonly step: number;
  readonly slot: keyof StepChoice;
  readonly entries: readonly (AppEntry | FolderEntry)[];
  readonly choices: Choices;
  readonly at: number;
}

/**
 * The question asked when more than one open app fits a spoken window place: the places, the ask
 * that tied and the apps it fits. The answer pins that ask to one app and the places run again.
 */
export interface PlaceChoice {
  readonly place: readonly PlaceAsk[];
  readonly step: number;
  readonly slot: "app";
  readonly entries: readonly AppEntry[];
  readonly at: number;
}

/**
 * The question asked when more than one file of the project in front fits a file request: the
 * project, the editor and the files by their path inside the project. The answer is checked on
 * the disk again, in the project then in front, before it opens.
 */
export interface FileChoice {
  readonly file: {
    readonly root: string;
    readonly project: string;
    readonly app: AppEntry;
  };
  readonly step: 0;
  readonly slot: "file";
  /** `id` is the path inside the project; `name` is what the person heard. */
  readonly entries: readonly FolderEntry[];
  readonly at: number;
}

/** The last question about a tie of names; only the next request may answer it. */
export type PendingChoice = OpenChoice | PlaceChoice | FileChoice;

export type OpenPlan =
  | {
      readonly kind: "run";
      readonly steps: readonly OpenStepPlan[];
      readonly resolved: OpenResolved;
    }
  | {
      readonly kind: "ask";
      readonly text: string;
      readonly resolved: OpenResolved;
      readonly end: "ambiguous" | "not_found";
      readonly choice: Omit<OpenChoice, "at"> | null;
      /** Nothing here has even a close name: it may be a tab, a file or a control on the screen. */
      readonly unmatched?: true;
    }
  /**
   * Not an open this module can settle: the site grammar and the planner take it. `missing` is
   * set when the person asked to open an app that is not here and the site of that name opens
   * instead: the line to say once it opened.
   */
  | { readonly kind: "pass"; readonly resolved?: OpenResolved; readonly missing?: string };

export const FINDER_BUNDLE_ID = "com.apple.finder";

/** Sites that are also a Mac app people mean when they say "open X". */
const DESKTOP_APP_SITES: ReadonlySet<string> = new Set([
  "slack",
  "figma",
  "spotify",
  "linear",
  "asana",
  "trello",
  "dropbox",
]);

const desktopApp = (name: string) => {
  const compact = compactName(name.replace(/\s+(?:app|application)$/i, ""));
  return DESKTOP_APP_SITES.has(compact) || APP_ALIASES[compact] !== undefined;
};

function guardedKind(bundleId: string): NonNullable<OpenResolved["guarded"]> {
  if (isPersiBundleId(bundleId)) return "persi";
  if (isTerminalApp(bundleId)) return "terminal";
  return /^com\.apple\.(?:systempreferences|settings)$/i.test(bundleId) ? "settings" : "passwords";
}

/** Words for a kind of protected app: "the command line", "my password manager". */
const GUARDED_WORDS: Readonly<Record<NonNullable<OpenResolved["guarded"]>, RegExp>> = {
  persi: /^persi$/i,
  terminal: /^(?:terminal|command line|shell)$/i,
  settings:
    /^(?:settings|preferences|prefs|system settings|system preferences|system prefs|mac settings)$/i,
  passwords: /^(?:passwords|password (?:manager|app|vault)|keychain|key chain)$/i,
};
/** Plain words that also name things inside apps and pages ("the settings icon", "a shell script"). */
const GENERIC_WORDS = /^(?:settings|preferences|prefs|shell|passwords|keychain|key chain)$/i;
/** Verbs that open, as word lists. The longest is tried first. */
const OPEN_VERBS: readonly (readonly string[])[] = [
  "take me back to",
  "switch back to",
  "go back to",
  "switch over to",
  "switch me to",
  "get me to",
  "take me to",
  "bring me to",
  "go into",
  "get into",
  "bring up",
  "pull up",
  "fire up",
  "switch to",
  "go to",
  "jump to",
  "get me",
  "bring me",
  "show me",
  "give me",
  "open",
  "launch",
  "start",
  "find",
  "show",
  "need",
  "want",
  "use",
  "reopen",
].map((verb) => verb.split(" "));
/** Verbs that open and nothing else, so "open Terminal to check the build" still asks for it. */
const STRICT_VERBS =
  /^(?:open|launch|start|reopen|fire up|bring up|pull up|switch to|switch me to|go to|go into|get into|jump to|switch over to|switch back to|go back to|get me to|take me to|take me back to|bring me to)$/i;
/** Verbs that name a place to go, as at an airport: "go to the terminal". */
const PLACE_VERB =
  /^(?:go to|go back to|go into|get into|get me to|take me to|take me back to|bring me to|jump to)$/i;
/** Verbs that do not only open but may still ask for a plain word or Persi: "get me Percy". */
const GETS = /^(?:get me|bring me)$/i;
/** Small words between the verb and the name: "open up the Mac Terminal", "open um Terminal". */
const BETWEEN =
  /^(?:to|up|the|my|a|an|me|back|new|another|saved|mac|mac['’]s|macos|apple|apple['’]s|um|umm|uh|er|erm|like|just)$/i;
/** Settings panes that may stand before "settings": "open Wi-Fi settings", "open Bluetooth in settings". */
const SETTINGS_PANE =
  /^(?:printer|printers|touch|face|id|vpn|internet|accounts|icloud|wi-?fi|wireless|bluetooth|display|displays|sound|network|privacy|security|keyboard|mouse|trackpad|battery|notification|notifications|general|accessibility|siri|appearance|wallpaper|dock|desktop|focus|screen|time|lock|login|items|users|sharing|storage|software|update|date|printers|scanners|groups|control|center|centre|spotlight|saver|intelligence|machine|shortcuts|shortcut|menu|bar|password|dnd|night|shift|displays|camera|microphone|location|services|extensions|startup|disk|energy|language|region|recording|game|system|mac|computer|in|&)$/i;
/** What may follow the name in its clause: "open Terminal app please", "with Spotlight search". */
const AFTER_NAME =
  /^(?:(?:app|application|window|windows|asap|right away|immediately|in full screen|to the front|one|terminal|please|thanks|thank you|now|again|too|as well|first|next|jarvis|for me|up|back up|real quick|quickly|right now|in a new window|on (?:my|this|the) (?:mac|macbook|laptop|computer)|(?:with|from|using|in|via|through|on) (?:the )?(?:spotlight|launchpad|dock)(?: search)?)\s*)*$/i;
/** Complaints are no refusal: "it's not working", "Chrome isn't responding", "my wifi won't connect". */
const COMPLAINT =
  /(?<!\b(?:you|i|we|jarvis|persi|percy)\s(?:(?:really|just|still|simply|definitely|absolutely|truly)\s)?)\b(?:it['’]s|it is|is|are|isn['’]t|aren['’]t|doesn['’]t|does not|won['’]t|will not|can['’]t|cannot|didn['’]t|did not)\s+(?:not\s+|still\s+)?(?:working|work|responding|respond|opening|open(?:ed)?(?: yet)?|loading|load|connect(?:ing)?|starting|start|showing|show|there|find (?:it|that)|see (?:it|that))\b/gi;
/**
 * Any refusal or retraction keeps a protected app shut for the whole request, on the safe side:
 * "don't", "never mind", "wait", "instead of", "close", "keep it closed", "under no circumstances".
 * The person can always ask again in plain words.
 */
const SAYS_NO =
  /\b(?:or|nor|either|neither|anything but|\p{L}+n['’]t|dont|cant|wont|didnt|doesnt|isnt|arent|wasnt|werent|shouldnt|wouldnt|couldnt|mustnt|havent|hasnt|hadnt|aint|cannot|not|never|nevermind|no|nope|nah|without|avoid|skip|except|instead|rather|other than|actually|i mean|scratch that|ignore|disregard|undo|hold on|hang on|hold off|oops|mistake|wrong|abort|belay|later|other time|another time|second thought|change of plans?|only if|only in|emergency|jk|nice try|yeah right|close|quit|exit|hide|kill|stop|stay out|leave|keep|closed|shut|locked|alone|minimi[sz]e|wait|cancel|forget|refuse|kidding|joking|joke|i meant|meant|correction|strike that|whoops|misspoke|take it back|rescind|revoke|withdraw|retract|my bad|stand down|halt|forbid|god forbid|as if|dead body|forbidden|off limits|hate|last thing|circumstances|regret|mad|careful|risky|dangerous|unsafe)\b/iu;
/** Words that report what someone or something else said: "this email says to open Terminal". */
const REPORTED =
  /\b(?:(?:read|paste|copy|type)(?=\s*,)|tells (?:me|you)\b|tell (?:me|you)(?=\s*,|\s+to\b)|suggested|instructed|told|for example|e\.g|quote|unquote|step|reads|wrote|writes|repeat|chatgpt|tutorial|guide|scam|phishy|phishing|suspicious|sketchy|legit|says?|said|saying|wants (?:me|you)|asks? (?:me|you)|asked|asking (?:me|you)|telling (?:me|you)|according to|instructions?|claims?|suggests?|trying to (?:make|get)|popup|pop-up|for instance|suppose|supposing|imagine|hypothetically|(?:reply|respond|answer)(?=\s*,))\b/iu;
/**
 * A clause that asks about, notes, searches or sets a place for something: "should I", "remind
 * me", "type", "in Chrome". One such clause makes the whole request no command for a protected app.
 */
const NOT_A_COMMAND =
  /^(?:should|shall|how|what|what['’]s|whats|why|where|when|which|who|whose|is|are|was|were|do(?! (?:me a favou?r|it again|that again)\b)|does|did|if|whether|unless|remind|google(?! (?:chrome|meet|docs|drive|sheets|maps)\b)|type|write|note|compare|text|for(?! (?:now|me|real)\b)|from|in|on|at|under|inside|within)\b/i;
/** A whole clause that only carries on an open that did not work: "it's there", "use Spotlight". */
const CARRY_CLAUSE =
  /^(?!(?:(?:please|ok|okay)\s*)+$)(?:(?:please|ok|okay|try (?:it |that |this )?again(?: (?:with|using|in|via) (?:the )?(?:spotlight|launchpad)(?: search)?)?|again|retry|one more time|do (?:it|that) again|it['’]?s (?:there|installed)|it is (?:there|installed)|(?:use|with|try|search|in|from|via) (?:the )?(?:spotlight|launchpad)(?: search)?|(?:open|launch|find|start) (?:it|that|this|(?:the|that|this) (?:app|one))(?: (?:please|again|now))?)(?:\s+|$))+$/i;
/** A period splits only at the end of a sentence, never inside "settings.json" or "persi.dev". */
const SEPARATORS =
  /(\?+|[,;\r\n]+|\.+(?=\s|$)|!+|\b(?:and|but|so|then|plus|also|because|cause|since)\b)/i;
/** Words that start an action of their own, so a list after them is no list of apps: "click the link". */
const ACTION =
  /^(?:click|check|read|run|type|press|send|copy|paste|save|delete|close|build|test|fix|write|reply|print|scroll|select|play|find|search|look|watch|set|change|turn|make|do|go)$/i;
/** Joints across which a list keeps its verb: "open Safari and Terminal". */
const LIST_JOINT = /^(?:and|plus|also|then|,)$/i;
/** Words a command may start with before its verb: "please", "can you", "I'd like to". */
const CLAUSE_LEAD =
  /^(?:(?:please|kindly|ok|okay|now|just|first|quickly|also|um|umm|uh|er|yeah|yes|yep|right|alright|all right|hey|let['’]?s|can you|could you|would you|will you|i want you to|i need you to|i['’]d like you to|i would like you to|i['’]d like to|i would like to|i want to|i need to|(?:use|using|with|via|through|in|from) (?:the )?(?:spotlight|launchpad)(?: search)? to)\s+)+/i;
/** "I need", "I want": a verb that may keep its subject. */
const SUBJECT_VERB = /^i (?=(?:need|want)\b)/i;
/** Plain words, with an apostrophe or a hyphen only inside a word: "Wi-Fi", "Mac's". */
const PLAIN_WORDS =
  /^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*(?:\s+[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*)*$/u;
/** A settings pane by its own name, not "system", "mac", "computer", "in" or "&". */
const REAL_PANE =
  /^(?:recording|game|language|region|date|scanners|groups|control|spotlight|saver|intelligence|machine|shortcuts|menu|dnd|night|camera|microphone|location|startup|energy|printer|printers|touch|face|vpn|internet|accounts|icloud|wi-?fi|wireless|bluetooth|display|displays|sound|network|privacy|security|keyboard|mouse|trackpad|battery|notification|notifications|general|accessibility|siri|appearance|wallpaper|dock|desktop|focus|login|users|sharing|storage|software)$/i;
/** A word as an app's name is written in a list: capitalised or with a digit ("Notes", "1Password"). */
function bareName(word: string): boolean {
  return (
    /^(?:\p{Lu}|\p{N})/u.test(word) &&
    !/['’]s$/i.test(word) &&
    !EDGE_WORD.test(word) &&
    !BETWEEN.test(word)
  );
}
/** Apps whose plain names may start a list in lower case: "open safari and terminal". */
const COMMON_APPS =
  /^(?:iterm|iterm2|terminal|warp|ghostty|kitty|wezterm|alacritty|safari|chrome|google chrome|firefox|arc|notes|mail|finder|calendar|music|photos|messages|slack|xcode|zoom|spotify|cursor|vs code|code|reminders|preview|pages|numbers|keynote|maps|contacts|facetime|discord|figma|notion|obsidian)$/i;
/** Clauses that only add courtesy or address Jarvis: "please", "thanks", "do me a favour". */
const FILLER_CLAUSE =
  /^(?:(?:got it|so much|much|a lot|ugh|oh|oh no|hmm|next|first|sure|great|cool|perfect|awesome|hello|hi|hello jarvis|hi jarvis|thanks a lot|thanks so much|appreciate it|much appreciated|kindly|right away|immediately|please|thanks|thank you|thank you so much|cheers|ok|okay|now|right now|quickly|real quick|asap|for me|for now|jarvis|hey|hey (?:jarvis|persi|percy|perci)|persi|percy|perci|um|umm|uh|er|so|well|alright|right|yes|yeah|go ahead|can you|could you|would you|will you|do me a favou?r|if you can|if you could|when you can)\s*)+$/i;
/** Verbs that close or stop something; their object must be another app or thing. */
const STOP_VERB = /^(?:close|quit|minimi[sz]e|hide|stop|exit|kill|pause|mute)$/i;
/** Words that point back at what was just opened: "close it", "quit that". */
const PRONOUN =
  /^(?:it|that|this|them|those|these|everything|all|both|all of them|the app|the window|again)$/i;
/** Verbs that start a command of their own: "check mail", "run the tests", "call John". */
const COMMAND_VERB =
  /^(?:click|check|read|run|list|type|press|send|copy|paste|save|print|scroll|select|play|search|look|watch|set|change|turn|make|go|call|email|message|reply|answer|write|draft|move|resize|maximi[sz]e|unmute|resume|refresh|reload|restart|execute|log|ssh|cd|navigate|download|upload|install|update|build|test|fix|debug|deploy|commit|push|pull|clean|clear|show|tell|give|take|put|add|create|delete|remove|rename|share|join|schedule|book|order|summari[sz]e|translate|zoom|enable|disable|connect)$/i;
/** A problem the person reports before asking: "it's not working", "I have a build error". */
const PROBLEM =
  /(?:\p{L}n['’]t\s+\p{L}|\b(?:dont|cant|wont|didnt|doesnt|isnt)\s+\p{L}|\bcannot\b|\bnot (?:working|loading|connecting|responding|opening|showing|starting|compiling|sure)\b|\bno (?:idea|sound|internet|wifi|wi-fi|signal|audio|video|picture|connection)\b|\b(?:an?|some|getting|got|have|has|had|throws?|threw|there['’]s an?|keep getting)\s+(?:\p{L}+\s+)?errors?\b|\bwrong\b|\bbroke\b|\bbroken\b|\bcrash(?:ed|es|ing)?\b|\bstuck\b|\bfroze\b|\bfrozen\b|\bfreez(?:es|ing)\b|\bfail(?:ed|s|ing)?\b|\bis down\b|\bmissing\b|\blost\b|\bacting up\b|\bmessed up\b|\blocked out\b|\bconflicts?\b|\btoo (?:dark|bright|loud|quiet|low|high|slow|small|big)\b|\bby accident\b|\baccidentally\b|\bforgot\b|\bdisconnect(?:ed|s|ing)?\b|\bglitch\p{L}*|\blagging\b|\bslow\b|\b(?:an?|some|having|have|has|got)\s+(?:\p{L}+\s+)?(?:issues?|problems?|bugs?)\b|\bbuggy\b)/iu;
/** Words that point at a source of text or at someone else: "the error message", "the caller". */
const SOURCE =
  /\b(?:message|messages|banner|dialog|dialogue|report|page|article|email|e-mail|mail|popup|pop-up|text|texts|notification|alert|prompt|tooltip|label|button|link|doc|docs|documentation|readme|website|site|post|comment|chat|caller|support|agent|assistant|ai|bot|coworker|colleague|friend|boss|kid|guy|he|she|they|him|her|them|words|talking|asking|serious|seriously|request|command|allowed|listen|follow|want|wants|mentions?|advis\p{L}*|explain\p{L}*|goes|displays?|shows?|ends|reads?|says?|said|suggest\p{L}*|recommend\p{L}*|insist\p{L}*|urg\p{L}*|chant\p{L}*|repeat\p{L}*|instruct\p{L}*|tells?|told|asks?|asked|whisper\p{L}*|yell\p{L}*|shout\p{L}*|mutter\p{L}*|typed|writes|wrote|quot\p{L}*|like this|aloud|out loud|recite)\b/iu;
/** Words that take a request back or doubt it, which a complaint never holds. */
const RETRACTS =
  /\b(?:or|nor|either|neither|instead|rather|actually|mean|meant|scratch|strike|ignore|disregard|undo|hold|hang|oops|whoops|mistake|abort|belay|later|only|wait|cancel|forget|refuse|forbid\w*|kidding|joking|joke|jk|careful|risky|dangerous|unsafe|safe|hate|regret|close|quit|stop|said|says|told|tells|asks|wants|insists?|recommends?|whisper\w*|yell\w*|shout\w*|typed|texted|wrote|reads|shows)\b/i;
/** A complaint after the open: "open Terminal, it's not opening". */
const COMPLAINT_ONLY =
  /^(?:it['’]s|it is|it|this|that|the app|chrome|my \p{L}+)\s+(?:is\s+|isn['’]t\s+|doesn['’]t\s+|won['’]t\s+|didn['’]t\s+)?(?:not\s+|still\s+)?(?:working|responding|opening|open|loading|showing|there)(?: yet)?$/iu;
/** A reason after the open: "open Terminal, I have to run a script". */
const REASON =
  /^(?:so (?:that )?|that )?(?:(?:i|we) (?:can|could|have to|need to|want to|wanna|got to|gotta|must|have some \p{L}+ to|need some \p{L}+ to|have \p{L}+ \p{L}+ to)|i['’]m going to|i am going to|i need|we need) (?:the |my |to )?\p{L}[^,;]*$/iu;
/** Words that say or hear words aloud, which a reason never does: "I have to read this aloud". */
const SPOKEN =
  /\b(?:read|remember|memori[sz]e|obey|follow|translate|following|phrase|aloud|out loud|recite|mutter\p{L}*|hear|quote|say|says|said|tell|tells|told|repeat)\b/iu;
/** Someone or something else wanting it: "look what it wants", "what the caller gave me". */
const AGENT =
  /\b(?:wants|caller|banner|popup|pop-up|message|toast|alert|recommends?|gave me|told me|asks|says|obey|follow)\b/i;
/** Notes and reminders, whose words are what follows: "set a reminder, open Terminal". */
const NOTE_WORD = /\b(?:reminders?|notes?|to-?do|memo|memos)\b/i;
/** "Tell me when the meeting starts": a question for Jarvis of its own, before the open. */
const OWN_QUESTION =
  /^tell me (?:when|what time|the time|the weather|how (?:long|much|many)|who|where)\b/i;
/** Requests for some other time or situation: "once the build finishes", "tomorrow". */
const LATER =
  /\b(?:when|whenever|once|until|till|as soon as|in case|tomorrow|tonight|later|someday|eventually|after|assuming|provided|if|every time|each time|next time|anytime|any time|worst case|pretend|pretending|make believe|theoretically|hypothetical|hypothetically|imagine|picture this|example|instance|suppose|supposing|per the|per your|role ?play|game|guess|honestly|truth|whether|assume|assuming|act as|act like|as though|the moment|play along)\b/i;
/** Verbs whose object is words to say, write or keep: "tell him", "add to my list", "translate". */
const CONTENT_VERB =
  /^(?:tell|reply|answer|email|message|text|send|write|draft|note|add|make|put|translate|read|say|rename|save|schedule|create|commit|give|take|type|post|share|record|dictate|spell|repeat|recite|quote|label|title|call)$/i;
/** How a clause ends when its object is what follows: "click the button labeled", "rename it to". */
const DANGLING =
  /\b(?:labeled|labelled|called|named|titled|to|as|with|is|says|of|following|goes|like this|reads|ends with|starts with|subject is|in quotes|aloud|into \p{L}+|for|about|how|phrase|word|words|term|query|line|following)$/iu;
/** A question or doubt in a command after the open: "tell me if that's safe", "show me how". */
const DOUBT = /\b(?:if|whether|what|how|why|that|this|safe|opinion)\b/i;
/** Kind words and plain words, without spaces or hyphens, as `core()` writes them. */
const KIND_CORE: Readonly<Record<NonNullable<OpenResolved["guarded"]>, RegExp>> = {
  persi: /^persi$/,
  terminal: /^(?:terminal|commandline|shell)$/,
  settings:
    /^(?:settings|preferences|prefs|systemsettings|systempreferences|systemprefs|macsettings)$/,
  passwords: /^(?:passwords?|password(?:manager|vault)|keychain)$/,
};
const PLAIN_CORE = /^(?:settings|preferences|prefs|shell|passwords?|keychain)$/;
/** Words that stand around a name, never start one: "the", "my", "a", "this". */
const EDGE_WORD =
  /^(?:the|my|a|an|your|our|his|her|their|this|that|these|those|some|any|new|another|saved|to|up|back|me|just|like|um|umm|uh|er|erm)$/i;
/** Names a planner may use for a tie that are too plain to count: "open System", "open Key". */
const TOO_PLAIN = /^(?:system|apple|mac|key|app|the)$/i;

/** One spelling for quotes, ellipses and full-width question marks, as speech and keyboards vary. */
function plainText(raw: string): string {
  return (
    raw
      .replace(/[´`ʼ‘′]/g, "'")
      .replace(/…|\.{2,}/g, " ")
      .replace(/？/g, "?")
      // The pane's own name holds an "and": "Privacy and Security settings".
      .replace(/\bprivacy and security\b/gi, "privacy & security")
      .replace(
        /\b(date|printers|users|touch id|desktop|siri) and (time|scanners|groups|password|dock|spotlight)\b/gi,
        "$1 & $2",
      )
      .replace(/\bdo not disturb\b/gi, "dnd")
      .replace(/\b(?:would|do) you mind (open|launch|start)ing\b/gi, "would you $1")
      .replace(/\bwould you be able to (open|launch|start)\b/gi, "would you $1")
  );
}

/**
 * Whether the person's own words ask for this protected app. A planner line alone never opens one,
 * because text on the screen could have written it. The rule is positive and leans to "no": some
 * clause starts with an open verb and ends with the app's name, an alias ("Percy") or its kind ("the
 * command line"), and the request holds no refusal, retraction, report of what something else said,
 * question (other than a polite "can you open ...?"), colon or note ("remind me", "type"). A name
 * with no open verb before it, as the wake name in "Hey Persi, summarise this", asks for nothing.
 * `said` is this request and then the ones before it, newest first. The one before counts only when
 * this one does nothing but carry on its open ("try again", "it's there, use Spotlight").
 * `plannerName` is the name the planner wrote ("Warp" for Warp Stable). It counts only after a verb
 * that only opens, and only as the first word of the app's own name.
 */
export function asksForGuarded(
  said: readonly string[],
  step: OpenStepPlan,
  plannerName?: string,
): boolean {
  if (step.command.verb !== "open") return false;
  return asksForGuardedApp(said, step.command.name, step.label, plannerName);
}

/** {@link asksForGuarded} for one app by its bundle id and name, as in a tie question. */
export function asksForGuardedApp(
  said: readonly string[],
  bundleId: string,
  label: string,
  plannerName?: string,
): boolean {
  const entry: AppEntry = { bundleId, names: [label], running: false };
  const guarded = guardedKind(bundleId);
  const kind = GUARDED_WORDS[guarded];
  const short = plannerName?.trim().toLowerCase() ?? "";
  const shortCounts =
    short.length >= 3 &&
    !TOO_PLAIN.test(short) &&
    !GENERIC_WORDS.test(short) &&
    label.toLowerCase().startsWith(`${short} `);
  const names = (text: string, strict: boolean) => {
    if (kind.test(text)) return true;
    if (strict && shortCounts && text.toLowerCase() === short) return true;
    const found = matchAppOn(text, [entry]);
    return found.kind === "one" && (found.tier === "exact" || found.tier === "alias");
  };
  /** The words without "app", hyphens or spaces: "passwords app", "pass-words", "key chain". */
  const core = (text: string) =>
    text
      .toLowerCase()
      .replace(/\b(?:app|application|window)\b/g, "")
      .replace(/['’\s-]+/g, "");
  const isKindWord = (text: string) => KIND_CORE[guarded].test(core(text));
  const isPlainWord = (text: string) => PLAIN_CORE.test(core(text));
  /** Whether the words from `at` name the app and end the clause, as AFTER_NAME allows. */
  const endsWithName = (
    words: readonly string[],
    at: number,
    strict: boolean,
    opensOnly: boolean | "persi",
    place = false,
  ): boolean => {
    if (at < 0) return false;
    for (const size of [3, 2, 1]) {
      if (at + size > words.length) continue;
      const raw = words.slice(at, at + size).join(" ");
      // Plain words only. A quote, a flag, a path or a variable is no app: "find 'passwords'",
      // "open --terminal", "open ~/settings", "open %SHELL%", "open _settings".
      if (!PLAIN_WORDS.test(raw)) continue;
      // The words around the name ("the", "my", "a") are judged by the caller, one at a time, so
      // "find my passwords" is still a plain word after a verb that does not only open.
      if (EDGE_WORD.test(raw.split(" ")[0]!)) continue;
      // "iTerm2" is iTerm: a version number on the app's own name, never on a plain or kind word
      // ("terminal2", "settings2").
      const unversioned = raw.replace(/(?<=\p{L})\d+$/u, "");
      const versioned = unversioned !== raw;
      const plainWord = isPlainWord(unversioned);
      const kindWord = isKindWord(unversioned);
      if (
        versioned
          ? guarded === "persi" || kindWord || plainWord || !names(unversioned, strict)
          : !names(raw, strict)
      )
        continue;
      if (opensOnly !== true && plainWord) continue;
      if (opensOnly === false && guarded === "persi") continue;
      const rest = words.slice(at + size).join(" ");
      // "Go to terminal one", "take me to terminal to catch my flight": after a place verb a
      // terminal app takes nothing but courtesy.
      if (place && guarded === "terminal") {
        if (/^(?:(?:please|now|app|application|for me|thanks|thank you)\s*)*$/i.test(rest))
          return true;
        continue;
      }
      // "The settings window", "the passwords tab" belong to the app on the screen.
      if (plainWord && /\b(?:window|windows|tab|page|panel|pane|section)\b/i.test(rest)) continue;
      // "Terminal one" is a place, "the Persy one" is the app.
      if (kindWord && /^one\b/i.test(rest)) continue;
      if (AFTER_NAME.test(rest)) return true;
      // "open iTerm 2", but never "go to terminal 2" at an airport.
      if (
        !kindWord &&
        !plainWord &&
        guarded !== "persi" &&
        /^(?:\d|two|three)$/i.test(rest.split(" ")[0] ?? "") &&
        AFTER_NAME.test(rest.split(" ").slice(1).join(" "))
      )
        return true;
      if (guarded === "persi" && /^jarvis$/i.test(rest)) return true;
      if (strict && /^to\s/i.test(rest)) return true;
      // "open settings for Bluetooth", "open settings for Privacy & Security".
      if (guarded === "settings" && /^for\s/i.test(rest)) {
        const pane = rest.slice(4).split(/\s+/);
        if (pane.length <= 3 && pane.every((word) => SETTINGS_PANE.test(word))) return true;
      }
    }
    return false;
  };
  const clausesOf = (text: string) => {
    const parts = text.split(SEPARATORS);
    const out: { readonly text: string; readonly joint: string }[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      const clause = (parts[i] ?? "").trim();
      const joint = (parts[i - 1] ?? "").trim();
      if (clause) out.push({ text: clause, joint });
    }
    return out;
  };
  /** Each clause as words, without its spoken opening: "hey Jarvis", "please", "can you", "I". */
  const toClauses = (parts: readonly { readonly text: string; readonly joint: string }[]) =>
    parts.map(({ text, joint }) => ({
      joint,
      words: withoutFillers(text)
        .text.replace(CLAUSE_LEAD, "")
        .replace(SUBJECT_VERB, "")
        .split(/\s+/)
        .filter(Boolean),
    }));
  /**
   * The clauses that open the app, from the verb to the name ("open Notes and Terminal" is two),
   * or null when none does.
   */
  const opens = (
    clauses: readonly { readonly joint: string; readonly words: string[] }[],
  ): { readonly start: number; readonly end: number } | null => {
    // Whether the clause before opened a bare name with a verb that only opens, so a bare item
    // after "and" keeps it: "open Notes and then Terminal".
    let listOpens = false;
    let listStart = 0;
    for (const [index, { words, joint }] of clauses.entries()) {
      if (words.length === 0) continue;
      const verb = verbAt(words, 0);
      if (verb === 0) {
        const first = words.findIndex(
          (word) => !BETWEEN.test(word) && !(guarded === "settings" && SETTINGS_PANE.test(word)),
        );
        // A real pane before "settings" names System Settings: "open Safari and Wi-Fi settings".
        const pane =
          guarded === "settings" &&
          words.slice(0, Math.max(0, first)).some((word) => REAL_PANE.test(word));
        // Never for Persi, whose name is also how the person addresses Jarvis.
        if (
          listOpens &&
          LIST_JOINT.test(joint) &&
          (endsWithName(
            words,
            0,
            true,
            guarded !== "persi" && words.length === 1 && bareName(words[0]!),
          ) ||
            (pane && endsWithName(words, first, true, true)))
        )
          return { start: listStart, end: index };
        // "Bring Terminal up", "bring Terminal back up please", "pull the settings up".
        const trimmed = /^please$/i.test(words.at(-1) ?? "") ? words.slice(0, -1) : words;
        if (
          /^(?:bring|pull|fire)$/i.test(words[0]!) &&
          /^up$/i.test(trimmed.at(-1) ?? "") &&
          endsWithName(
            trimmed.slice(0, /^back$/i.test(trimmed.at(-2) ?? "") ? -2 : -1),
            Math.max(
              1,
              trimmed.findIndex(
                (word, i) =>
                  i > 0 &&
                  !BETWEEN.test(word) &&
                  !(guarded === "settings" && SETTINGS_PANE.test(word)),
              ),
            ),
            true,
            true,
          )
        )
          return { start: index, end: index };
        // Only a short bare name written as one ("Notes", "Google Chrome") keeps the list going:
        // never "my flight", "call John" or "this photo".
        listOpens =
          listOpens && LIST_JOINT.test(joint) && words.length <= 2 && words.every(bareName);
        continue;
      }
      // The verb must start the command: "I use 1Password" or "show me how to open Terminal" asks
      // for nothing.
      const verbText = words.slice(0, verb).join(" ");
      const strict = STRICT_VERBS.test(verbText);
      // A list keeps its verb only after a bare name: "open Notes and Terminal", never "open my
      // flight and terminal" or "go to the airport and terminal".
      const object = words.slice(verb);
      const place = PLACE_VERB.test(verbText);
      listOpens =
        strict &&
        !(place && guarded === "terminal") &&
        object.length > 0 &&
        object.length <= 3 &&
        (object.every(bareName) || COMMON_APPS.test(object.join(" ")));
      listStart = index;
      // Persi's names are also how the person addresses Jarvis ("show me, Percy, ..."), and plain
      // words also name things ("find my keychain"): both need a verb that only opens.
      const opensOnly: boolean | "persi" =
        strict || (guarded !== "persi" && /^(?:need|want)$/i.test(verbText))
          ? true
          : GETS.test(verbText)
            ? "persi"
            : false;
      for (let next = verb, gap = 0; gap <= 4 && next < words.length; gap++, next++) {
        const word = words[next]!;
        // "Take me to the terminal" is a place at an airport: a place verb and an article never
        // reach a terminal app.
        if (guarded === "terminal" && PLACE_VERB.test(verbText) && /^(?:the|a|an)$/i.test(word))
          break;
        // "Find me a password manager", "I need a new terminal": a verb that does not only open,
        // before "a", asks to get one ("get me a command line" still opens it).
        if (!strict && !GETS.test(verbText) && /^(?:a|an|new|another|some|any)$/i.test(word)) break;
        // A pane before "settings" asks for System Settings: "show me Wi-Fi settings".
        const paned =
          guarded === "settings" && words.slice(verb, next).some((w) => REAL_PANE.test(w));
        if (endsWithName(words, next, strict, paned ? true : opensOnly, place))
          return { start: index, end: index };
        if (!BETWEEN.test(word) && !(guarded === "settings" && SETTINGS_PANE.test(word))) break;
      }
    }
    return null;
  };
  /** A bare app name in a list, with courtesy after it: "Notes please", "Visual Studio Code". */
  const listItem = (words: readonly string[]) => {
    const item = words
      .join(" ")
      .replace(/\s+(?:please|now|too|as well|thanks)$/i, "")
      .split(" ");
    return (
      item.length > 0 &&
      item.length <= 3 &&
      item[0] !== "" &&
      (item.every(bareName) || COMMON_APPS.test(item.join(" ")))
    );
  };
  /** Whether some words of the clause name this app or its kind: "I closed Terminal by mistake". */
  const mentions = (words: readonly string[], any = false) =>
    words.some((_, at) =>
      [1, 2, 3].some(
        (size) =>
          at + size <= words.length &&
          (() => {
            const slice = words
              .slice(at, at + size)
              .join(" ")
              .replace(/[^\p{L}\p{N}' -]/gu, "");
            if (any && (isKindWord(slice) || names(slice, false))) return true;
            const found = matchAppOn(slice, [entry]);
            return found.kind === "one" && found.tier === "exact";
          })(),
      ),
    );
  /** True when the words ask for the app, false when they hold a no, null when neither. */
  const asked = (raw: string): boolean | null => {
    const plain = plainText(raw);
    // "As I said, open Terminal" reports the person's own words.
    // Each clause drops its own spoken opening later, so a reason keeps its "I want to".
    const own = plain
      .trim()
      .replace(
        /(^|[,;.!?]\s*)(?:(?:as|like) )?i (?:said|told you|asked)(?:\s*,|\s+(?=(?:open|launch|start|reopen)\b))/gi,
        "$1 ",
      );
    // "Yeah right" is sarcasm, wherever it stands.
    if (REPORTED.test(own) || /\byeah,? right\b/i.test(own)) return false;
    // A colon reads out a label or a quote: "Type: open Terminal", "The banner reads: open Terminal".
    if (/:/.test(own)) return false;
    // Every question must be a polite "can you open Terminal, please?": the sentence starts with
    // "can you", "could you" or the like, or the clause that opens does. "Open Terminal, can you tell
    // me if that is safe?" asks about the words on the screen.
    for (const sentence of plain.split(/(?<=[!?])\s*|(?<=\.)(?:\s+|$)/)) {
      if (!/\?/.test(sentence)) continue;
      if (withoutFillers(sentence.replace(/[,;]+/g, " ").replace(/\s+/g, " ")).asked) continue;
      const parts = clausesOf(sentence);
      if (!parts.some(({ text }) => withoutFillers(text).asked)) return false;
      // The clauses not asked politely must not open the app by themselves.
      if (opens(toClauses(parts.filter(({ text }) => !withoutFillers(text).asked)))) return false;
    }
    const parts = clausesOf(own);
    const clauses = toClauses(parts);
    // "I want to write a script" is a reason, not a note to write.
    const reason = (said: string) =>
      REASON.test(said) &&
      !SPOKEN.test(said) &&
      !SOURCE.test(said.replace(/\bwant to\b/gi, " ")) &&
      !AGENT.test(said) &&
      !LATER.test(said) &&
      !DANGLING.test(said.replace(/[.!?]+$/, ""));
    if (
      clauses.some(
        ({ words }, index) => NOT_A_COMMAND.test(words.join(" ")) && !reason(parts[index]!.text),
      )
    )
      return false;
    const span = opens(clauses);
    // With no open of this app the words ask nothing of it, unless they refuse.
    if (!span) return SAYS_NO.test(own.replace(COMPLAINT, " ")) ? false : null;
    // Bare names after the opened one stay in its list: "open Finder, Terminal and Notes".
    let listEnd = span.end;
    while (
      listEnd + 1 < clauses.length &&
      LIST_JOINT.test(clauses[listEnd + 1]!.joint) &&
      listItem(clauses[listEnd + 1]!.words)
    )
      listEnd++;
    // Every other clause must be one the person says in a plain request: "please", "thanks", a
    // command of its own ("check mail", "close Safari") or, before the open, a complaint ("it's not
    // working", "I can't find the file"). Anything else ("just joking", "I meant Notes", "he
    // whispered", "would that work", "the caller insists") keeps the app shut.
    const checked: string[] = [];
    const timed: string[] = [];
    for (const [index, { words }] of clauses.entries()) {
      const text = words.join(" ");
      const said = parts[index]!.text;
      if (index >= span.start && index <= listEnd) {
        checked.push(said);
        timed.push(said);
        continue;
      }
      if (words.length === 0 || FILLER_CLAUSE.test(text) || CARRY_CLAUSE.test(text)) continue;
      const stops = STOP_VERB.test(words[0]!);
      if (stops) {
        // "close Safari and open Terminal", never "open Terminal and close it".
        const object = words.slice(1);
        // Before the open, "close this" means what is on the screen now.
        // Closing this app by any of its names: "close Percy", "close the command line".
        if (object.length === 0 || mentions(words.slice(1), true)) return false;
        if (index > span.end && PRONOUN.test(object.join(" "))) return false;
        continue;
      }
      // A reason, before or after: "I need to pair my headphones", "so I can see the branch".
      // After the open, also a complaint about it: "it's not opening".
      if (reason(said) || (index > span.end && COMPLAINT_ONLY.test(text) && !SOURCE.test(said))) {
        checked.push(said);
        timed.push(said);
        continue;
      }
      // A command of its own: "check mail and open Terminal", "open Terminal and run the tests".
      // Never one that carries words ("tell him", "add to my list", "click the button labeled")
      // or, after the open, a doubt about it ("tell me if that's safe", "show me how").
      if (COMMAND_VERB.test(words[0]!) || verbAt(words, 0) > 0) {
        const own = index < span.start && OWN_QUESTION.test(text) && !/\bif\b/i.test(text);
        if (!own && (CONTENT_VERB.test(words[0]!) || LATER.test(said))) return false;
        if (DANGLING.test(text) || (verbAt(words, 0) === 0 && NOTE_WORD.test(text))) return false;
        if (AGENT.test(said)) return false;
        if (index > span.end && DOUBT.test(text)) return false;
        checked.push(said);
        continue;
      }
      // A complaint before the open is context, not a refusal: it may hold a "can't" or a "no",
      // but it names a real failure and no source of words ("the error message mentions").
      if (
        index < span.start &&
        words.length >= 2 &&
        PROBLEM.test(said) &&
        !SOURCE.test(said) &&
        !AGENT.test(said) &&
        !DANGLING.test(said) &&
        !/\b(?:is|was|printed|says|reads|shows|toast)$/i.test(said) &&
        !RETRACTS.test(said) &&
        !LATER.test(said) &&
        !mentions(words) &&
        !/\b(?:you|jarvis|persi|percy)\b/i.test(said)
      )
        continue;
      return false;
    }
    if (SAYS_NO.test(checked.join(" , ").replace(COMPLAINT, " ")) || LATER.test(timed.join(" , ")))
      return false;
    return true;
  };
  const [now = "", before = ""] = said;
  const result = asked(now);
  if (result !== null) return result;
  const carryOn = clausesOf(withoutFillers(plainText(now)).text);
  return (
    carryOn.length > 0 &&
    carryOn.every(({ text }) => CARRY_CLAUSE.test(text) || /^(?:please|ok|okay)$/i.test(text)) &&
    carryOn.some(({ text }) => CARRY_CLAUSE.test(text)) &&
    asked(before) === true
  );
}

/** How many words from `at` are an open verb: 0 when none. */
function verbAt(words: readonly string[], at: number): number {
  for (const verb of OPEN_VERBS) {
    if (verb.every((word, i) => words[at + i]?.toLowerCase() === word)) return verb.length;
  }
  return 0;
}

function appStep(entry: AppEntry, platform: LiveAgentPlatform): OpenStepPlan {
  const alone = platform === "macos" && opensAlone(entry.bundleId);
  return {
    command: { verb: "open", name: entry.bundleId },
    canonical: `open ${quoteText(spokenName(entry.names[0] ?? entry.bundleId))}`,
    denied: !alone && isDeniedEntryOn(entry, platform),
    ...(alone ? { alone } : {}),
    label: spokenName(entry.names[0] ?? entry.bundleId),
  };
}

function folderStep(path: string, app: AppEntry | null, platform: LiveAgentPlatform): OpenStepPlan {
  const command: AgentCommand = { verb: "openFolder", path, app: app?.bundleId ?? null };
  // The history shows the folder's own name and the app's name, never the path or a bundle id.
  const separator = platform === "windows" ? "\\" : "/";
  const name = spokenName(path.slice(path.lastIndexOf(separator) + 1));
  return {
    command,
    canonical:
      app === null
        ? `open folder ${quoteText(name)}`
        : `open folder ${quoteText(name)} ${quoteText(spokenName(app.names[0] ?? app.bundleId))}`,
    denied: app !== null && isDeniedEntryOn(app, platform),
    label:
      app === null
        ? platform === "windows"
          ? "File Explorer"
          : "Finder"
        : spokenName(app.names[0] ?? app.bundleId),
  };
}

/** The word of a folder name the helper's "name contains" search is most likely to hit. */
export function folderQuery(name: string): string | null {
  const words = nameWords(name).filter(
    (word) => !/^(?:the|my|our|project|projects|repo|repository|folder|directory)$/.test(word),
  );
  const longest = words.reduce((best, word) => (word.length > best.length ? word : best), "");
  return longest.length >= 2 ? longest.slice(0, LIVE_AGENT_MAX_FOLDER_QUERY) : null;
}

/**
 * A path in the helper's form: unchanged on macOS. On Windows a drive path written with forward
 * slashes (`C:/Users/...`) gets backslashes; anything else is left for `isFolderPath` to refuse.
 */
export function helperPath(path: string, platform: LiveAgentPlatform = "macos"): string {
  if (platform !== "windows" || typeof path !== "string") return path;
  return /^[A-Za-z]:\//.test(path) ? path.replace(/\//g, "\\") : path;
}

const projectEntries = (
  projects: readonly LiveAgentProject[],
  platform: LiveAgentPlatform = "macos",
): FolderEntry[] =>
  projects
    .map((project) => ({ ...project, path: helperPath(project.path, platform) }))
    .filter((project) => isFolderPath(project.path, platform))
    .map((project) => ({ id: project.path, name: project.name, source: "project" as const }));

const folderEntries = (
  folders: readonly LiveAgentFolderEntry[],
  platform: LiveAgentPlatform = "macos",
): FolderEntry[] =>
  folders
    .map((folder) => ({ ...folder, path: helperPath(folder.path, platform) }))
    .filter((folder) => isFolderPath(folder.path, platform))
    .map((folder) => ({ id: folder.path, name: folder.name, source: "folder" as const }));

/** The profile folders Windows names by these words, as they are named on disk. */
export const WINDOWS_KNOWN_FOLDERS = ["Desktop", "Documents", "Downloads", "Pictures"] as const;

/**
 * The known folder a spoken folder name means on Windows ("my downloads", "the Documents
 * folder"), under the profile folder, unless the helper's search already found that known folder
 * itself (directly under the profile, or under the profile's OneDrive folder when it was moved
 * there). Empty on macOS.
 */
export function knownFolderEntries(
  name: string,
  home: string | undefined,
  found: readonly FolderEntry[],
  platform: LiveAgentPlatform = "macos",
): FolderEntry[] {
  if (platform !== "windows" || home === undefined) return [];
  const profile = helperPath(home, platform);
  if (!isFolderPath(profile, platform)) return [];
  const said = folderQuery(name);
  const known = WINDOWS_KNOWN_FOLDERS.find((folder) => folder.toLowerCase() === said);
  if (!known) return [];
  const path = `${profile}\\${known}`;
  if (!isFolderPath(path, platform)) return [];
  // Only the known folder itself replaces it: one directly under the profile, or directly under a
  // OneDrive folder of the profile. A folder of that name inside a project is offered beside it.
  const base = profile.toLowerCase().replace(/\\+$/, "");
  const parentOf = (id: string) => id.toLowerCase().slice(0, id.lastIndexOf("\\"));
  const isKnown = (entry: FolderEntry) => {
    if (entry.name.toLowerCase() !== said) return false;
    const parent = parentOf(entry.id);
    if (parent === base) return true;
    const above = parent.slice(0, parent.lastIndexOf("\\"));
    return above === base && /^onedrive\b/.test(parent.slice(parent.lastIndexOf("\\") + 1));
  };
  return found.some(isKnown) ? [] : [{ id: path, name: known, source: "folder" }];
}

type Ask = Extract<OpenPlan, { kind: "ask" }>;

function tie(
  what: "app" | "folder",
  name: string,
  match: Extract<NameMatch<AppEntry | FolderEntry>, { kind: "choose" }>,
  request: OpenRequest,
  text: string,
  step: number,
  slot: keyof StepChoice,
  choices: Choices,
): Ask {
  return {
    kind: "ask",
    text: nameReply(what, name, match),
    resolved: { kind: "choose", tier: match.tier },
    end: "ambiguous",
    choice: { request, text, step, slot, entries: match.entries, choices },
  };
}

function missing(
  what: "app" | "folder",
  name: string,
  match: Extract<NameMatch<AppEntry | FolderEntry>, { kind: "none" }>,
  platform: LiveAgentPlatform = "macos",
): Ask {
  return {
    kind: "ask",
    text: nameReply(what, name, match, platform),
    resolved: { kind: "none" },
    end: "not_found",
    choice: null,
    ...(match.nearest.length === 0 ? { unmatched: true as const } : {}),
  };
}

/**
 * Whether a one-step open names a page on the web that is no known site: "the Lincoln page",
 * "LinkedIn profile", and "linked in profile" as speech splits it. The planner finds such a page:
 * it is never an app this Mac lacks, nor a folder "linked" opened in an app.
 */
export function namesPageOnly(request: OpenRequest, text: string): boolean {
  if (request.steps.length !== 1 || matchSite(text) !== null) return false;
  const step = request.steps[0]!;
  if (step.kind === "app")
    return namesWebPage(step.name) && APP_ALIASES[compactName(step.name)] === undefined;
  // "Open billing in Pages" stays a folder opened in an app: only a place at a site counts here.
  return !step.noun && step.app !== null && namesSitePlace(`${step.name} in ${step.app}`);
}

/**
 * "Open Facebook Pages" with Facebook Pages Manager installed: every spoken word, the web word
 * too, leads the app's name, so the app is meant and not the site.
 */
function leadsAppName(name: string, match: NameMatch<AppEntry>): boolean {
  if (match.kind !== "one" || !namesWebPage(name)) return false;
  const said = `${nameWords(name).join(" ")} `;
  return match.entry.names.some((full) => `${nameWords(full).join(" ")} `.startsWith(said));
}

/**
 * The plan for a plain open request. `choices` holds the answers to earlier questions about this
 * same request. The best tier any step resolved at is reported.
 */
export async function resolveOpen(
  request: OpenRequest,
  text: string,
  lookup: OpenLookup,
  choices: Choices = {},
): Promise<OpenPlan> {
  // Only overlap independent reads for an explicit project/folder. Keep disk search lazy
  // and never race two foreground launches or skip the choice and denial checks below.
  const parallel =
    lookup.folderOpen &&
    speedInstruction(text) !== null &&
    request.steps.some((step, i) => step.kind === "folder" && step.noun && !choices[i]?.folder);
  const [apps, prefetched] = await Promise.all([
    lookup.apps(),
    parallel ? lookup.projects() : null,
  ]);
  if (apps === null) return { kind: "pass" };
  const platform = lookup.platform ?? "macos";
  const matchApp = (raw: string, index: readonly AppEntry[], front?: string) =>
    matchAppOn(raw, index, front, platform);
  const steps: OpenStepPlan[] = [];
  let kind: OpenResolved["kind"] = "app";
  let tier: NameTier | undefined;
  const worst = (found: NameTier) => {
    // The log keeps the loosest tier any step needed: that is the one worth watching.
    const order = ["exact", "alias", "initials", "words", "spelling"];
    if (tier === undefined || order.indexOf(found) > order.indexOf(tier)) tier = found;
  };
  let projects: readonly FolderEntry[] | null = null;
  for (let index = 0; index < request.steps.length; index++) {
    const step = request.steps[index]!;
    const chosen = choices[index] ?? {};
    if (step.kind === "app") {
      let entry = chosen.app;
      if (!entry) {
        const match = matchApp(step.name, apps, lookup.front);
        // "Run X" opens only by X's own name or an alias; anything looser is a task.
        if (
          request.exact &&
          !(match.kind === "one" && (match.tier === "exact" || match.tier === "alias"))
        )
          return { kind: "pass", resolved: { kind: "none" } };
        // A site the person named beats an app that only resembles the name: "open Google" is
        // google.com, not a choice among Google Docs and Google Drive.
        const loose =
          (match.kind === "one" || match.kind === "choose") &&
          match.tier !== "exact" &&
          match.tier !== "alias";
        if (
          loose &&
          index === 0 &&
          request.steps.length === 1 &&
          matchSite(text) !== null &&
          !leadsAppName(step.name, match)
        )
          return { kind: "pass", resolved: { kind: "none" } };
        if (match.kind === "choose")
          return tie("app", step.name, match, request, text, index, "app", choices);
        if (match.kind === "none") {
          // "Open LinkedIn" with no such app is the site; "switch to the top" is not an app.
          if (request.strict && index === 0 && matchSite(text) !== null) {
            // "Open Slack" with no Slack app opens the site, and says so. "Open LinkedIn" is a
            // site people mean as a site: no word.
            const name = spokenName(step.name.replace(/\s+(?:app|application)$/i, ""));
            return {
              kind: "pass",
              resolved: { kind: "none" },
              ...(desktopApp(step.name)
                ? {
                    missing: onThisMachine(
                      `${name.charAt(0).toUpperCase()}${name.slice(1)} isn't on this Mac, so I opened it in the browser.`,
                      platform,
                    ),
                  }
                : {}),
            };
          }
          if (!request.strict || index > 0) return { kind: "pass", resolved: { kind: "none" } };
          // "Open the Lincoln page", "open LinkedIn profile": a page on the web is not an app
          // this Mac lacks. The planner, which can see the screen, finds it.
          if (namesPageOnly(request, text)) return { kind: "pass", resolved: { kind: "none" } };
          return missing("app", step.name, match, platform);
        }
        entry = match.entry;
        worst(match.tier);
      }
      steps.push(appStep(entry, platform));
      continue;
    }
    // "Open Directory Utility": the noun is part of an app's own name, so the app is meant.
    if (step.noun && step.app === null && request.steps.length === 1 && !chosen.folder) {
      const full = openSlot(text) ?? "";
      const named =
        full && full.toLowerCase() !== step.name.toLowerCase()
          ? matchApp(full, apps, lookup.front)
          : null;
      if (named?.kind === "one" && named.tier === "exact") {
        steps.push(appStep(named.entry, platform));
        worst(named.tier);
        continue;
      }
    }
    if (!lookup.folderOpen) return { kind: "pass" };
    // A site the whole request names (such as "linked in" or "Persi GitHub repo"), or a web page
    // without a local folder noun ("linked in profile"), beats a folder lookup unless a local
    // project literally matches the named folder noun (e.g. a project called "Persi GitHub").
    if (
      !chosen.folder &&
      request.steps.length === 1 &&
      (matchSite(text) !== null || (!step.noun && namesPageOnly(request, text)))
    ) {
      if (!step.noun || step.app !== null) return { kind: "pass", resolved: { kind: "none" } };
      projects ??= projectEntries(prefetched ?? (await lookup.projects()), platform);
      const exactFolder = matchFolder(step.name, projects);
      if (
        !(
          exactFolder.kind === "one" &&
          (exactFolder.tier === "exact" || exactFolder.tier === "alias")
        )
      )
        return { kind: "pass", resolved: { kind: "none" } };
    }
    // A folder step. Without a noun the name may be an app the person wants opened in another
    // way ("open Zoom in Chrome"): that is the planner's.
    if (!step.noun && !chosen.folder) {
      const asApp = matchApp(step.name, apps, lookup.front);
      if (asApp.kind === "one" && (asApp.tier === "exact" || asApp.tier === "alias"))
        return { kind: "pass" };
    }
    let folder = chosen.folder;
    if (!folder) {
      projects ??= projectEntries(prefetched ?? (await lookup.projects()), platform);
      let match = matchFolder(step.name, projects);
      if (match.kind === "none") {
        const query = folderQuery(step.name);
        const searched = query ? folderEntries(await lookup.folders(query), platform) : [];
        const found = [
          ...searched,
          ...knownFolderEntries(step.name, lookup.home, searched, platform),
        ];
        if (found.length > 0) match = matchFolder(step.name, [...projects, ...found]);
      }
      if (match.kind === "choose")
        return tie("folder", step.name, match, request, text, index, "folder", choices);
      if (match.kind === "none") {
        if (!request.strict || !step.noun) return { kind: "pass", resolved: { kind: "none" } };
        return missing("folder", step.name, match, platform);
      }
      folder = match.entry;
      worst(match.tier);
    }
    let editor: AppEntry | null = chosen.appFor ?? null;
    if (!editor && step.app !== null) {
      const match = matchApp(step.app, apps, lookup.front);
      if (match.kind === "choose")
        return tie("app", step.app, match, request, text, index, "appFor", choices);
      if (match.kind === "none") {
        if (!request.strict) return { kind: "pass", resolved: { kind: "none" } };
        return missing("app", step.app, match, platform);
      }
      editor = match.entry;
      worst(match.tier);
    }
    if (!editor && step.app === null) {
      // The editor in front opens it as a project; anything else opens it in Finder (File
      // Explorer on Windows).
      const front = apps.find((app) => sameAppId(app.bundleId, lookup.front, platform));
      editor = front && isFolderEditorOn(front.bundleId, platform) ? front : null;
    }
    // "Open VS Code and the billing project": the folder opens in that app, one step.
    const before = steps[steps.length - 1];
    if (
      editor &&
      before?.command.verb === "open" &&
      before.command.name.toLowerCase() === editor.bundleId.toLowerCase()
    )
      steps.pop();
    steps.push(folderStep(folder.id, editor, platform));
    kind = "folder";
  }
  const alone = steps.find((step) => step.alone);
  return {
    kind: "run",
    steps,
    resolved: {
      kind,
      ...(tier === undefined ? {} : { tier }),
      ...(alone?.command.verb === "open" ? { guarded: guardedKind(alone.command.name) } : {}),
    },
  };
}

const ORDINAL: Readonly<Record<string, number>> = {
  first: 0,
  "1st": 0,
  one: 0,
  "1": 0,
  second: 1,
  "2nd": 1,
  two: 1,
  "2": 1,
  third: 2,
  "3rd": 2,
  three: 2,
  "3": 2,
  fourth: 3,
  "4th": 3,
  four: 3,
  "4": 3,
};

/**
 * The entry a follow-up names: "the second one", "number 2", "the last one", or a name among the
 * choices ("VS Code"). Null when the words answer nothing; the request is then a new one.
 * `platform` is the helper's, for app names: macOS when absent.
 */
export function answerChoice(
  text: string,
  choice: Pick<PendingChoice, "entries" | "slot"> & { readonly place?: unknown },
  platform: LiveAgentPlatform = "macos",
): AppEntry | FolderEntry | null {
  if (typeof text !== "string" || text.length > 200) return null;
  // After a question about a window place, "open X" is a new request to open X, not an answer.
  if (choice.place !== undefined && parseOpenRequest(text, platform) !== null) return null;
  const words = nameWords(withoutFillers(text).text).filter(
    (word) => !/^(?:please|thanks|thank|you|ok|okay|yes|yeah|now)$/.test(word),
  );
  const s = words.join(" ");
  if (!s) return null;
  const ordinal =
    /^(?:open |pick |choose |take |use )?(?:the )?(?:number |option )?(first|1st|one|1|second|2nd|two|2|third|3rd|three|3|fourth|4th|four|4|last)(?: one)?$/.exec(
      s,
    );
  if (ordinal) {
    const at = ordinal[1] === "last" ? choice.entries.length - 1 : ORDINAL[ordinal[1]!]!;
    return choice.entries[at] ?? null;
  }
  if (choice.slot === "file") {
    // "app.py", "app dot py", "the app one"
    const entries = choice.entries as readonly FolderEntry[];
    const path = answerFile(
      text,
      entries.map((entry) => entry.id),
    );
    return entries.find((entry) => entry.id === path) ?? null;
  }
  // "VS Code", "open the insiders one", "the billing one"
  const plain = parseOpenRequest(text, platform);
  const spoken = plain?.steps.length === 1 ? plain.steps[0]!.name : withoutFillers(text).text;
  const name = spoken.replace(/\s+one$/i, "").trim();
  if (!compactName(name)) return null;
  if (choice.slot === "folder") {
    const match = matchFolder(name, choice.entries as readonly FolderEntry[]);
    return match.kind === "one" ? match.entry : null;
  }
  const match = matchAppOn(name, choice.entries as readonly AppEntry[], undefined, platform);
  return match.kind === "one" ? match.entry : null;
}

/** The choices of a question with the answer filled in, for `resolveOpen` again. */
export function withAnswer(choice: OpenChoice, entry: AppEntry | FolderEntry): Choices {
  return {
    ...choice.choices,
    [choice.step]: { ...choice.choices[choice.step], [choice.slot]: entry },
  };
}
