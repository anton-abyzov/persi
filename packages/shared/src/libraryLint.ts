/**
 * Checks the feature library (`docs/library.json`) against the app: the
 * Settings names, the `persi` commands, and the `/commands` and page addresses
 * it tells people to use. Used by guard tests; not imported by runtime code.
 * Links to guides are checked by `scripts/library-links.mjs`.
 */

/** One feature entry, with the fields these checks read. */
export interface LibraryFeature {
  readonly id: string;
  readonly where: string;
  readonly guide?: string;
}

/** Text with one kind of quote, ellipsis and space, so a name is found however it is written. */
export function normalizeLibraryText(text: string): string {
  return text
    .replace(/[’‘]|&apos;|&rsquo;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ");
}

/** Both "{machine}" in the app and "<machine>" in the library stand for a name filled in later. */
const withSlots = (text: string) => text.replace(/\{\w+\}|<[^<>]*>/g, "<>");

/** One name as it is compared: no closing dots, one kind of slot. */
const asLabel = (text: string) => withSlots(normalizeLibraryText(text)).trim().replace(/\.+$/, "");

const STRING_LITERAL = /"((?:[^"\\\n]|\\.)+)"|`([^`$\n]+)`/g;
const JSX_TEXT = /[>}]([^<>{}"`;=]+)(?=[<{])/g;

/**
 * The labels in one source file: whole string literals and whole runs of JSX
 * text. A name that only appears inside a longer sentence is not a label.
 */
export function labelsIn(source: string): string[] {
  const labels: string[] = [];
  for (const pattern of [STRING_LITERAL, JSX_TEXT]) {
    for (const match of source.matchAll(pattern)) {
      const label = asLabel(match[1] ?? match[2]!);
      if (/^[A-Z]/.test(label) && label.length <= 80) labels.push(label);
    }
  }
  return labels;
}

/**
 * Where one name in a step may end and the next begin, tried in this order:
 * commas, brackets, then the words that join a name to the prose around it.
 * One lowercase word in brackets belongs to the name: "Sidebar (legacy)".
 */
const CUTS = [
  /\s*[,:]\s*/,
  /\s*\((?![a-z]+\))\s*|(?<!\([a-z]+)\)\s*/,
  /\s+(?:and|or|then|when|where|on|in|to|for|of|under|beside|with|from|after|before|if|stops|shown|·)\s+/,
];

/** Shortcuts and slots such as "Cmd/Ctrl+Alt+A" and "<device>" are not names in the app. */
const NOT_A_NAME = /^(?:Cmd|Ctrl|Shift|Alt|Option)\b.*\+|^Shift-click\b|^<>$/;

/** Prose before the first name of a step: "turn on Device hub" names "Device hub". */
const LEADING_PROSE = /^(?:[a-z][\w'-]*\s+)+(?=[A-Z])/;

/** What a name is or how it is set, said after it: "the Build button", "Keep awake on". */
const KIND = /\s+(?:button|menu|switch|banner|row|tab|on|off)$/;

/** The names in `text` that are not labels: compared whole first, then cut by cut. */
function unknownNames(text: string, labels: ReadonlySet<string>, cut = 0): string[] {
  const name = asLabel(text).replace(LEADING_PROSE, "");
  if (!/[A-Z]/.test(name) || NOT_A_NAME.test(name)) return [];
  if (labels.has(name) || labels.has(name.replace(KIND, ""))) return [];
  if (cut === CUTS.length) return /^[A-Z]/.test(name) ? [name.replace(KIND, "")] : [];
  return name.split(CUTS[cut]!).flatMap((part) => unknownNames(part, labels, cut + 1));
}

/** The first place of a path to the settings of the assistant's own project, which has tabs of its own. */
export const ASSISTANT_SETTINGS = "Persi's project settings";

/**
 * The "Settings > ..." and "Project settings > ..." paths of one entry, step by
 * step. Paths on the phone are left out: its Settings differ.
 */
function settingsPaths(where: string): string[][] {
  return normalizeLibraryText(where)
    .split(/;|\. (?=[A-Z])/)
    .flatMap((sentence) => {
      const start = sentence.search(
        /\b(?:Persi > Project settings|[Pp]roject settings|Settings)(?: \(gear\))? > /,
      );
      if (start < 0 || /\bphone\b/i.test(sentence.slice(0, start))) return [];
      return [
        sentence
          .slice(start)
          .replace(/^Persi > Project settings/, ASSISTANT_SETTINGS)
          .replace(/^([^>]*) \(gear\) > /, "$1 > ")
          .replace(/["“”`]/g, "")
          .split(" > "),
      ];
    });
}

/** The names in the Settings paths of one entry that are not in `labels` (from `labelsIn`). */
export function missingSettingsNames(where: string, labels: ReadonlySet<string>): string[] {
  return settingsPaths(where).flatMap(([root, ...steps]) =>
    [root === ASSISTANT_SETTINGS ? "Project settings" : root!.replace(/^p/, "P"), ...steps].flatMap(
      (step) => unknownNames(step, labels),
    ),
  );
}

/**
 * What may follow each place in the Settings menu: "Settings" its areas, an
 * area with tabs its tabs. A place that is not a key takes any name.
 */
export type SettingsPlaces = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * A place such as "Preview and recording". Cut at "and", it would pass for a
 * place called "Preview": the lowercase half is not read as a name. So a
 * lowercase "and ..." is part of the name: put a comma before any other prose.
 */
const JOINED_NAME = / and [a-z]/;

/**
 * The areas and tabs one entry names that are not at that place in the menu. A
 * tab's name often labels something else in the app too, so being a label
 * (`missingSettingsNames`) does not show that the tab still exists.
 */
export function missingSettingsPlaces(where: string, places: SettingsPlaces): string[] {
  return settingsPaths(where).flatMap(([root, ...steps]) => {
    let here = root!.replace(/^p/, "P");
    for (const step of steps) {
      const names = places.get(here);
      if (!names) return [];
      const label = asLabel(step);
      const name = asLabel(label.split(/\s*[,:]|\s+\((?![a-z]+\))/)[0]!);
      const unknown = !JOINED_NAME.test(name)
        ? unknownNames(step, names)
        : names.has(name)
          ? unknownNames(label.slice(name.length), names)
          : [name];
      if (unknown.length > 0) return unknown.map((name) => `${here} > ${name}`);
      here = here === "Settings" ? label : "";
    }
    return [];
  });
}

/** A command and its subcommands, as the CLI registers them. */
export interface CommandNode {
  readonly name: string;
  readonly children: readonly CommandNode[];
}

/** A joining word before the next command or before prose: "persi a or persi b". */
const COMMAND_END = /\s(?:and|or|then)\s/;

/**
 * The `persi ...` commands one entry names that the CLI does not have. A command
 * runs to the first joining word, option, slot or punctuation mark, and every
 * word of it has to be a subcommand: put a comma before any other prose.
 */
export function missingCommands(where: string, root: readonly CommandNode[]): string[] {
  const missing: string[] = [];
  const commands = where
    .split(COMMAND_END)
    .flatMap((part) => [...part.matchAll(/\bpersi((?: [a-z][a-z-]*)+)/g)]);
  for (const match of commands) {
    let level = root;
    let path = "persi";
    for (const word of match[1]!.trim().split(" ")) {
      path += ` ${word}`;
      const found = level.find((command) => command.name === word);
      if (!found) {
        missing.push(path);
        break;
      }
      level = found.children;
    }
  }
  return missing;
}

/**
 * What the app does with a "/word": runs it as a command, or shows a page at
 * that address. `pages` are the addresses a person opens, with "<>" for each part
 * filled in later.
 */
export interface SlashNames {
  readonly isCommand: (text: string) => boolean;
  readonly pages: ReadonlySet<string>;
}

/** Not the slash in "Cmd/Ctrl" or "and/or", nor one inside a longer address. */
const SLASH_NAME = /(?<![\w./<>:])(\/[a-z](?:[\w/-]|(?<=\/)<[^<>]*>)*)( address\b)?/g;

/**
 * The "/commands" and page addresses one entry names that the app does not
 * have. Some words are both (`/status`), so an entry says "the /welcome
 * address" for a page; any other "/word" has to be a command.
 */
export function missingSlashNames(where: string, { isCommand, pages }: SlashNames): string[] {
  return [...where.matchAll(SLASH_NAME)].flatMap(([, name, address]) => {
    if (address) return pages.has(withSlots(name!)) ? [] : [`${name} address`];
    return isCommand(name!) ? [] : [name!];
  });
}
