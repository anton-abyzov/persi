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
import {
  LIVE_AGENT_SPOKEN_FIRST,
  LIVE_AGENT_SPOKEN_SECOND,
} from "@specweave-studio/shared/liveAgent/names";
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

/**
 * The plain open grammar for protected apps (increment 2077, AC-02). A planner line alone never
 * opens Persi, a terminal, System Settings or a password app, because text on the screen could
 * have written it. The person's own request must be, as a whole, one plain open of that app:
 *
 *   [greeting] [can you | could you | would you | will you] [please] VERB [the | my] NAME
 *   [app | application] [courtesy]
 *
 * or, for System Settings, VERB [the] PANE settings and VERB settings for PANE, with PANE from a
 * fixed list. Nothing else may stand in the request: no second step, condition, refusal, report,
 * question tag or other word, and no character but letters, digits, spaces, commas, "-" and "&".
 * "Use Spotlight to open X", "search Spotlight for X and open it" and "open X from Launchpad" are
 * the same open (AC-03). A carry-on request ("try again") counts only when it is nothing else and
 * the request just before it, whatever ran it, passes this grammar. The rule leans to "no": a refused open says which app to ask for, and the
 * person asks again in plain words.
 */
/** Words a request may start with: a greeting or the agent's own name ("hey Jarvis", "Percy"). */
const GREETINGS: ReadonlySet<string> = new Set([
  "hey",
  "hi",
  "hello",
  "please",
  ...LIVE_AGENT_SPOKEN_FIRST,
  ...LIVE_AGENT_SPOKEN_SECOND,
]);
/** A polite opener, after which the request may end with "?": "can you open Terminal?". */
const POLITE = /^(?:can|could|would|will) you$/;
/** How a verb may name the app. `place` verbs ("go to") never take a kind word for a terminal. */
type VerbKind = "opens" | "place" | "gets" | "needs";
/** Open verbs, longest first. */
const GRAMMAR_VERBS: readonly (readonly [string, VerbKind])[] = [
  ["switch to", "opens"],
  ["bring up", "opens"],
  ["pull up", "opens"],
  ["fire up", "opens"],
  ["open up", "opens"],
  ["go to", "place"],
  ["show me", "gets"],
  ["get me", "gets"],
  ["i need", "needs"],
  ["i want", "needs"],
  ["open", "opens"],
  ["launch", "opens"],
  ["start", "opens"],
  ["reopen", "opens"],
];
/** Words that may end a request: "please", "thank you", "for me", "with Spotlight". */
const COURTESY: readonly string[] = [
  "with spotlight search",
  "with spotlight",
  "using spotlight",
  "from spotlight",
  "from launchpad",
  "thank you",
  "right now",
  "for me",
  "please",
  "thanks",
  "now",
  ...LIVE_AGENT_SPOKEN_FIRST,
  ...LIVE_AGENT_SPOKEN_SECOND,
];
/** Words for a kind of protected app: "the command line", "my password manager". */
const KIND_NAMES: Readonly<Record<NonNullable<OpenResolved["guarded"]>, ReadonlySet<string>>> = {
  persi: new Set(),
  terminal: new Set(["terminal", "command line"]),
  settings: new Set(["system settings", "system preferences", "system prefs", "mac settings"]),
  passwords: new Set(["password manager", "password app", "password vault"]),
};
/**
 * Plain words that also name other things ("a shell script", "my passwords"): only after "open"
 * and the like, and only for the one app they name. "Keychain" is Keychain Access, never 1Password.
 */
function plainNames(guarded: NonNullable<OpenResolved["guarded"]>, bundleId: string): Set<string> {
  if (guarded === "terminal") return new Set(["shell"]);
  if (guarded === "settings") return new Set(["settings", "preferences", "prefs"]);
  if (/^com\.apple\.passwords$/i.test(bundleId)) return new Set(["passwords"]);
  if (/^com\.apple\.keychainaccess$/i.test(bundleId)) return new Set(["keychain"]);
  return new Set();
}
/** System Settings panes as words, "&" written "and": "open Privacy & Security settings". */
const SETTINGS_PANES: ReadonlySet<string> = new Set([
  "wi-fi",
  "wifi",
  "bluetooth",
  "network",
  "vpn",
  "sound",
  "display",
  "displays",
  "battery",
  "energy",
  "general",
  "appearance",
  "accessibility",
  "notifications",
  "focus",
  "screen time",
  "privacy and security",
  "privacy",
  "security",
  "touch id and password",
  "login password",
  "users and groups",
  "passwords",
  "internet accounts",
  "keyboard",
  "trackpad",
  "mouse",
  "printers and scanners",
  "desktop and dock",
  "control center",
  "lock screen",
  "login items",
  "siri",
  "spotlight",
  "siri and spotlight",
  "apple intelligence and siri",
  "wallpaper",
  "screen saver",
  "software update",
  "storage",
  "sharing",
  "time machine",
  "date and time",
  "language and region",
  "camera",
  "microphone",
  "extensions",
  "icloud",
]);
/** Names too plain to count when the planner shortens an app's name: "System", "Key". */
const TOO_PLAIN = /^(?:system|apple|mac|key|app|the)$/;
/** A request that only carries on the one before: "try again", "retry". */
const CARRY_ON = /^(?:try again|try it again|retry|one more time)$/;

/** The request as plain lower-case words, or null when it holds anything but plain words. */
function grammarWords(raw: string): { words: string[]; question: boolean } | null {
  const text = raw.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const ending = /[.!?]+$/.exec(text)?.[0] ?? "";
  const body = text.slice(0, text.length - ending.length).trim();
  // A hyphen only inside a word: "Wi-Fi", never "--terminal" or "Terminal-".
  if (!PLAIN_CHARS.test(body) || /(?:^|[\s,&])-|-(?:$|[\s,&])|--/.test(body)) return null;
  // A comma only between words: never ",,, open Terminal".
  if (/^\s*,|,\s*,|,\s*$/.test(body)) return null;
  const words = body.replace(/&/g, " and ").replace(/,/g, " , ").split(" ").filter(Boolean);
  return { words, question: ending.includes("?") };
}
/** Characters a plain request may hold: letters, digits, spaces, commas, "-" and "&". */
const PLAIN_CHARS = /^[a-z0-9 ,&-]*$/;

/** How many words from `at` are one of `phrases`: 0 when none. The longest is tried first. */
function phraseAt(words: readonly string[], at: number, phrases: readonly string[]): number {
  let best = 0;
  for (const phrase of phrases) {
    const parts = phrase.split(" ");
    if (parts.length > best && parts.every((part, i) => words[at + i] === part))
      best = parts.length;
  }
  return best;
}

/**
 * Whether the person's own words ask for this protected app, by the plain open grammar above.
 * `said` is this request and then the ones before it, newest first. `plannerName` is the name the
 * planner wrote ("Warp" for Warp Stable): it counts only after "open" and the like, and only as
 * the first word of the app's own name.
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
  const guarded = guardedKind(bundleId);
  /** Words as the grammar compares them: lower case, one space apart, never glued together. */
  const spaced = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  // The app's own names, word for word: its label, the label without a version ("1Password 7"),
  // the one-word aliases that point at this bundle id, and for Persi how speech writes it.
  const name = spaced(label);
  const own = new Set<string>([name]);
  const unversioned = spaced(label.replace(/\s*\d+$/, ""));
  if (unversioned.length >= 3) own.add(unversioned);
  for (const [alias, ids] of Object.entries(APP_ALIASES)) {
    if (ids.some((id) => id.toLowerCase() === bundleId.toLowerCase())) own.add(alias);
  }
  if (guarded === "persi") for (const spoken of LIVE_AGENT_SPOKEN_FIRST) own.add(spoken);
  // The bundle id's last part may add a version to a one-word name: "iterm2" for iTerm, never
  // "desktop" for Bitwarden.
  const idName = (bundleId.split(".").at(-1) ?? "").toLowerCase();
  if (!/\s/.test(unversioned) && idName !== unversioned && /^[a-z]+\d+$/.test(idName)) {
    if (idName.replace(/\d+$/, "") === unversioned) own.add(idName);
  }
  const short = spaced(plannerName ?? "");
  const kinds = KIND_NAMES[guarded];
  const plains = plainNames(guarded, bundleId);
  const shortCounts =
    short.length >= 3 &&
    !/\s/.test(short) &&
    !TOO_PLAIN.test(short) &&
    !plains.has(short) &&
    name.split(" ")[0] === short &&
    name.includes(" ");

  /** Whether `words` from `at` to the end are only courtesy. */
  const courtesyFrom = (words: readonly string[], at: number) => {
    let i = at;
    while (i < words.length) {
      if (words[i] === ",") {
        i++;
        continue;
      }
      const size = phraseAt(words, i, COURTESY);
      if (size === 0) return false;
      i += size;
    }
    return true;
  };
  /** Whether the words from `at` name the app for this verb, then end in courtesy. */
  const namesApp = (
    words: readonly string[],
    at: number,
    kind: VerbKind,
    verb: string,
    courtesy = true,
  ): boolean => {
    let i = at;
    const article = words[i] === "the" || words[i] === "my";
    // Only "open" and the like take an article: "show me the terminal" asks where it is, "go to
    // the terminal" is a place at an airport, "I need my keychain" is a thing in a pocket.
    if (article && kind !== "opens") return false;
    if (article) i++;
    for (const size of [3, 2, 1]) {
      if (i + size > words.length) continue;
      const said = words.slice(i, i + size).join(" ");
      if (said.includes(",")) continue;
      // "Open iTerm 2": the version the bundle id names, spoken apart from the name.
      const glued = size === 2 && /^\d+$/.test(words[i + 1] ?? "") ? said.replace(" ", "") : "";
      const isOwn =
        own.has(said) ||
        (glued !== "" && glued === idName && own.has(glued)) ||
        (kind === "opens" && shortCounts && said === short);
      const isKind = kinds.has(said);
      const isPlain = plains.has(said);
      if (!isOwn && !isKind && !isPlain) continue;
      // A kind word needs a verb that opens ("show me command line" asks where it is), and after
      // a place verb a terminal app takes only its own name ("go to shell").
      if (!isOwn && isKind && (kind === "gets" || kind === "needs")) continue;
      // Persi's names also address Jarvis: "show me, Percy, ..." needs a verb that gets it.
      if (guarded === "persi" && verb === "show me") continue;
      // A plain word needs a verb that opens even when it is the app's name: "I need passwords".
      if (isPlain && kind !== "opens" && !(kind === "place" && guarded !== "terminal")) continue;
      if (!isOwn && kind === "place" && guarded === "terminal") continue;
      let end = i + size;
      if (words[end] === "app" || words[end] === "application") end++;
      if (courtesy ? courtesyFrom(words, end) : end === words.length) return true;
    }
    return false;
  };
  /** "Open Wi-Fi settings", "open the Privacy & Security settings", "open settings for Sound". */
  const namesPane = (words: readonly string[], at: number): boolean => {
    const paneAt = (from: number, size: number) =>
      from + size <= words.length ? words.slice(from, from + size).join(" ") : "";
    let i = at;
    if (words[i] === "the") i++;
    for (let size = 1; size <= 5; size++) {
      if (!SETTINGS_PANES.has(paneAt(i, size))) continue;
      if (words[i + size] === "settings" && courtesyFrom(words, i + size + 1)) return true;
    }
    if (words[i] === "settings" && words[i + 1] === "for") {
      for (let size = 1; size <= 5; size++) {
        if (SETTINGS_PANES.has(paneAt(i + 2, size)) && courtesyFrom(words, i + 2 + size))
          return true;
      }
    }
    return false;
  };
  /** True when the whole request is a plain open of this app. */
  const asked = (raw: string): boolean => {
    const plain = grammarWords(raw);
    if (plain === null) return false;
    const { words } = plain;
    let i = 0;
    while (i < words.length && (GREETINGS.has(words[i]!) || words[i] === ",")) i++;
    const polite = i + 1 < words.length && POLITE.test(`${words[i]} ${words[i + 1]}`);
    if (polite) i += 2;
    if (plain.question && !polite) return false;
    // "Can you, please, open Terminal?"
    while (words[i] === "please" || (polite && words[i] === ",")) i++;
    // "Use Spotlight to open Terminal" (AC-03).
    if (phraseAt(words, i, ["use spotlight to"]) === 3 && words[i + 3] === "open") i += 3;
    // "Search Spotlight for Terminal and open it" (AC-03): the name alone, then exactly "and open
    // it", then only courtesy. Nothing stands between the name and "and open it".
    if (phraseAt(words, i, ["search spotlight for"]) === 3) {
      const tail = words.findIndex(
        (_, at) => at > i + 3 && phraseAt(words, at, ["and open it"]) === 3,
      );
      return (
        tail > 0 &&
        courtesyFrom(words, tail + 3) &&
        namesApp(words.slice(0, tail), i + 3, "opens", "open", false)
      );
    }
    for (const [verb, kind] of GRAMMAR_VERBS) {
      const size = phraseAt(words, i, [verb]);
      if (size === 0) continue;
      if (namesApp(words, i + size, kind, verb)) return true;
      // "Start Bluetooth settings" asks for something else.
      if (
        guarded === "settings" &&
        (kind === "opens" || verb === "show me") &&
        !/^(?:start|fire up|reopen)$/.test(verb) &&
        namesPane(words, i + size)
      )
        return true;
      return false;
    }
    return false;
  };

  const [now = "", before = ""] = said;
  if (asked(now)) return true;
  // "Try again", "retry, please": the request before counts only when this one is nothing else.
  const plain = grammarWords(now);
  if (plain === null || plain.question) return false;
  let i = 0;
  while (i < plain.words.length && (GREETINGS.has(plain.words[i]!) || plain.words[i] === ",")) i++;
  for (let size = 1; size <= 3; size++) {
    if (
      CARRY_ON.test(plain.words.slice(i, i + size).join(" ")) &&
      courtesyFrom(plain.words, i + size)
    )
      return asked(before);
  }
  return false;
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

/** Ordinal words a plain answer to a tie may use: "the second one", "number 2". */
const TIE_ORDINALS =
  /^(?:first|1st|one|1|second|2nd|two|2|third|3rd|three|3|fourth|4th|four|4|last)$/;

/**
 * Whether an answer to a tie plainly picks this protected app: a position ("the second one",
 * "number 2"), a run of its own name's words ("Warp Preview", "the preview one"), or a plain open
 * of it. Greetings may start it and courtesy may end it; nothing else may stand in it, so
 * "Warp Preview, no" or "Warp Preview?" refuse.
 */
export function answersTiePlainly(text: string, bundleId: string, label: string): boolean {
  if (asksForGuardedApp([text], bundleId, label)) return true;
  const plain = grammarWords(text);
  if (plain === null || plain.question) return false;
  const words = plain.words;
  let start = 0;
  while (start < words.length && (GREETINGS.has(words[start]!) || words[start] === ",")) start++;
  // Courtesy at the end: "the second one, please".
  let end = words.length;
  for (;;) {
    if (end > start && words[end - 1] === ",") {
      end--;
      continue;
    }
    const tail = COURTESY.map((phrase) => phrase.split(" ")).find(
      (parts) =>
        end - parts.length >= start &&
        parts.every((part, i) => words[end - parts.length + i] === part),
    );
    if (!tail) break;
    end -= tail.length;
  }
  let body = words.slice(start, end);
  if (/^(?:open|pick|choose|take|use)$/.test(body[0] ?? "")) body = body.slice(1);
  if (body[0] === "the") body = body.slice(1);
  if (/^(?:number|option)$/.test(body[0] ?? "")) body = body.slice(1);
  if (body.length > 1 && body.at(-1) === "one") body = body.slice(0, -1);
  if (body.length === 0 || body.includes(",")) return false;
  if (body.length === 1 && TIE_ORDINALS.test(body[0]!)) return true;
  const name = label.toLowerCase().replace(/\s+/g, " ").trim().split(" ");
  for (let at = 0; at + body.length <= name.length; at++) {
    if (body.every((word, i) => name[at + i] === word)) return true;
  }
  return false;
}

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
