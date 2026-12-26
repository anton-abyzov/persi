/**
 * Checks the feature library (`docs/library.json`) against the app: the guides
 * it links to, the Settings names and the `persi` commands it tells people to
 * use. Used by `library.guard.test.ts`; not imported by runtime code.
 */

/** One feature entry, with the fields this check reads. */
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

/** Words that join a name to the prose around it: "Advanced, then Add key (off by default)". */
const PROSE =
  /,\s*(?:then |and |or )?|\s+(?:and|or|then|when|where|on|in|to|for|of|under|beside|with|from|after|before|if|stops|shown|·)\s+|\s*[()]/;

/** Shortcuts and slots such as "Cmd/Ctrl+Alt+A" and "<device>" are not names in the app. */
const NOT_A_NAME = /^(?:Cmd|Ctrl|Shift|Alt|Option)\b.*\+|<[^>]*>/;

/**
 * The names in the "Settings > ..." and "Project settings > ..." paths of one
 * entry that `appText` (normalized source text of the app) does not contain.
 * Paths on the phone are left out: its Settings differ.
 */
export function missingSettingsNames(where: string, appText: string): string[] {
  const missing: string[] = [];
  for (const sentence of normalizeLibraryText(where).split(/;|\. (?=[A-Z])/)) {
    const start = sentence.search(/\b(?:Project s|project s|S)ettings > /);
    if (start < 0 || /\bphone\b/i.test(sentence.slice(0, start))) continue;
    for (const raw of sentence.slice(start).split(" > ").slice(1)) {
      const step = raw
        .replace(/["“”`]/g, "")
        .replace(/\.$/, "")
        .trim();
      if (!/^[A-Z]/.test(step) || appText.includes(step)) continue;
      for (const part of step.split(PROSE)) {
        const name = part.trim();
        if (/^[A-Z]/.test(name) && !NOT_A_NAME.test(name) && !appText.includes(name)) {
          missing.push(name);
        }
      }
    }
  }
  return missing;
}

/** The `persi ...` commands one entry names that are not in `commands`. */
export function missingCommands(where: string, commands: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const match of where.matchAll(/\bpersi ([a-z][a-z-]*)/g)) {
    if (!commands.has(match[1]!)) missing.push(`persi ${match[1]}`);
  }
  return missing;
}

/** The link ids of a Markdown file's headings, as GitHub and the docs site make them. */
export function headingIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const match of markdown.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = match[1]!
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s/g, "-");
    let id = base;
    for (let copy = 1; ids.has(id); copy += 1) id = `${base}-${copy}`;
    ids.add(id);
  }
  return ids;
}
