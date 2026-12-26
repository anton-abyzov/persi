/**
 * Checks the feature library (`docs/library.json`) against the app: the
 * Settings names and the `persi` commands it tells people to use. Used by
 * guard tests; not imported by runtime code. Links to guides are checked by
 * `scripts/library-links.mjs`.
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
 */
const CUTS = [
  /\s*[,:]\s*/,
  /\s*[()]\s*/,
  /\s+(?:and|or|then|when|where|on|in|to|for|of|under|beside|with|from|after|before|if|stops|shown|·)\s+/,
];

/** Shortcuts and slots such as "Cmd/Ctrl+Alt+A" and "<device>" are not names in the app. */
const NOT_A_NAME = /^(?:Cmd|Ctrl|Shift|Alt|Option)\b.*\+|^Shift-click\b|^<>$/;

/** Prose before the first name of a step: "turn on Device hub" names "Device hub". */
const LEADING_PROSE = /^(?:[a-z][\w'-]*\s+)+(?=[A-Z])/;

/** What a name is, said after it: "the Build button", "More menu". */
const KIND = /\s+(?:button|menu|switch|banner|row|tab)$/;

/** The names in `text` that are not labels: compared whole first, then cut by cut. */
function unknownNames(text: string, labels: ReadonlySet<string>, cut = 0): string[] {
  const name = asLabel(text).replace(LEADING_PROSE, "");
  if (!/[A-Z]/.test(name) || NOT_A_NAME.test(name)) return [];
  if (labels.has(name) || labels.has(name.replace(KIND, ""))) return [];
  if (cut === CUTS.length) return /^[A-Z]/.test(name) ? [name] : [];
  return name.split(CUTS[cut]!).flatMap((part) => unknownNames(part, labels, cut + 1));
}

/**
 * The names in the "Settings > ..." and "Project settings > ..." paths of one
 * entry that are not in `labels` (from `labelsIn`). Paths on the phone are left
 * out: its Settings differ.
 */
export function missingSettingsNames(where: string, labels: ReadonlySet<string>): string[] {
  return normalizeLibraryText(where)
    .split(/;|\. (?=[A-Z])/)
    .flatMap((sentence) => {
      const start = sentence.search(/\b(?:Project s|project s|S)ettings > /);
      if (start < 0 || /\bphone\b/i.test(sentence.slice(0, start))) return [];
      const steps = sentence
        .slice(start)
        .replace(/["“”`]/g, "")
        .split(" > ")
        .slice(1);
      return steps.flatMap((step) => unknownNames(step, labels));
    });
}

/** A command and its subcommands, as the CLI registers them. */
export interface CommandNode {
  readonly name: string;
  readonly children: readonly CommandNode[];
}

/**
 * The `persi ...` commands one entry names that the CLI does not have. Every
 * word is followed down the tree until a command without subcommands.
 */
export function missingCommands(where: string, root: readonly CommandNode[]): string[] {
  const missing: string[] = [];
  for (const match of where.matchAll(/\bpersi((?: [a-z][a-z-]*)+)/g)) {
    let level = root;
    let path = "persi";
    for (const word of match[1]!.trim().split(" ")) {
      if (level.length === 0) break;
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
