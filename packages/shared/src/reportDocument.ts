/**
 * A worker report laid out as a document: a lead paragraph, short labeled
 * facts as properties, and longer labeled parts as sections. Workers write
 * `**Outcome:** … **Evidence:** … **Blockers:** none.` whatever model they
 * run on; this turns that into the parts a reader shows the way a document
 * viewer does, so every provider's report reads the same. Pure, so it can be
 * tested and shared.
 */

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { formatStudioThreadLink, studioThreadLinkLabel } from "./studioThreadLinks.ts";
import {
  FRONTMATTER,
  type ReportFrontmatterField,
  reportBodyAfterTitle,
  reportFrontmatter,
} from "./threadReport.ts";

export interface ReportDocumentPart {
  readonly label: string;
  /** Values shown as chips, from a frontmatter list; `markdown` is empty then. */
  readonly chips?: ReadonlyArray<string>;
  /** Markdown. */
  readonly markdown: string;
}

export interface ReportDocument {
  /** The opening paragraph(s), markdown; null when the report opens with a section. */
  readonly lead: string | null;
  /** Labeled parts short enough to read as a fact, such as `Blockers: none`. */
  readonly properties: ReadonlyArray<ReportDocumentPart>;
  readonly sections: ReadonlyArray<ReportDocumentPart>;
}

/** A labeled part this short, on one line, is a fact rather than a section. */
export const MAX_REPORT_PROPERTY_LENGTH = 60;
/** A one-paragraph section with this many sentences reads better as a list. */
export const MIN_REPORT_LIST_SENTENCES = 3;

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
// `**Outcome:** text`, `**Outcome**: text`, or `Outcome: text` with a short capitalized label.
const BOLD_LABEL = /^\s*\*\*([^*\n]{1,40}?)\s*:?\s*\*\*\s*:?\s*([\s\S]*)$/;
const BOLD_COLON_LABEL = /^\s*\*\*[^*\n]{1,40}?(?::\s*\*\*|\*\*\s*:)/;
const PLAIN_LABEL = /^([A-Z][A-Za-z]*(?: [A-Za-z]+){0,2}):[ \t]+(\S[\s\S]*)$/;
/** Leads that name the whole result: they open the document rather than a section. */
const LEAD_LABELS = /^(outcome|result|summary|tl;?dr|answer|status|verdict)$/i;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const ABBREVIATION = /(?:\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|no|fig)|\b[A-Z])\.$/i;

/** Paragraph blocks; a fenced code block stays whole with the blank lines inside it. */
function blocks(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) inFence = !inFence;
    if (!inFence && line.trim().length === 0) {
      if (current.length > 0) out.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) out.push(current.join("\n"));
  return out;
}

interface BlockLabel {
  readonly label: string;
  readonly body: string;
  readonly heading?: true;
  readonly headingLevel?: number;
  readonly bold?: true;
  readonly hasColon?: boolean;
  readonly inlineProseAfterBold?: boolean;
}

function labelOf(block: string): BlockLabel | null {
  if (FENCE.test(block)) return null;
  const heading = HEADING.exec(block.split("\n")[0]!);
  if (heading) {
    return {
      label: heading[2]!.replace(/[*_`]/g, "").replace(/:$/, "").trim(),
      body: block.split("\n").slice(1).join("\n").trim(),
      heading: true,
      headingLevel: heading[1]!.length,
    };
  }
  const bold = BOLD_LABEL.exec(block);
  if (bold) {
    const hasColon = BOLD_COLON_LABEL.test(block);
    const firstLineBreak = block.indexOf("\n");
    const firstLine = firstLineBreak === -1 ? block : block.slice(0, firstLineBreak);
    const open = firstLine.indexOf("**");
    const close = open === -1 ? -1 : firstLine.indexOf("**", open + 2);
    const restOfFirstLine = close === -1 ? "" : firstLine.slice(close + 2).trim();
    return {
      label: bold[1]!.replace(/:$/, "").trim(),
      body: bold[2]!.trim(),
      bold: true,
      hasColon,
      inlineProseAfterBold: !hasColon && restOfFirstLine.length > 0,
    };
  }
  const blocker = /^(blockers?):(?:\s+|$)([\s\S]*)$/i.exec(block);
  if (blocker) return { label: blocker[1]!, body: blocker[2]!.trim() };
  const plain = PLAIN_LABEL.exec(block);
  if (plain && !/^https?$/i.test(plain[1]!)) return { label: plain[1]!, body: plain[2]!.trim() };
  return null;
}

/**
 * Splits prose into sentences at `. ` and `; ` outside code spans and links,
 * where the next sentence starts with a capital, a digit, a code span or a quote.
 */
export function reportSentences(paragraph: string): string[] {
  const text = paragraph.replace(/\s*\n\s*/g, " ").trim();
  const out: string[] = [];
  let start = 0;
  let code = false;
  let bracket = 0;
  let paren = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "`") code = !code;
    if (code) continue;
    if (char === "[") bracket += 1;
    else if (char === "]") bracket = Math.max(0, bracket - 1);
    else if (char === "(") paren += 1;
    else if (char === ")") paren = Math.max(0, paren - 1);
    if ((char !== "." && char !== ";") || bracket > 0 || paren > 0) continue;
    if (text[index + 1] !== " " || !/[A-Z0-9`"“'*]/.test(text[index + 2] ?? "")) continue;
    const sentence = text.slice(start, index + 1).trim();
    if (char === "." && ABBREVIATION.test(sentence)) continue;
    out.push(sentence);
    start = index + 2;
  }
  const rest = text.slice(start).trim();
  if (rest.length > 0) out.push(rest);
  return out;
}

function plainLength(markdown: string): number {
  return markdown.replace(/[*_`]/g, "").trim().length;
}

function asList(body: string): string {
  if (body.includes("\n") || FENCE.test(body) || LIST_LINE.test(body)) return body;
  const sentences = reportSentences(body);
  if (sentences.length < MIN_REPORT_LIST_SENTENCES) return body;
  return sentences.map((sentence) => `- ${capitalized(sentence.replace(/;$/, ""))}`).join("\n");
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function asValue(body: string): string {
  return capitalized(body.replace(/\.$/, ""));
}

/**
 * The report as a document, or null when it has no labeled parts and is best
 * shown as written. The words the title came from are dropped; the reader
 * shows the title.
 */
export function reportDocument(text: string): ReportDocument | null {
  const frontmatter = reportFrontmatter(text);
  const body = reportBodyAfterTitle(text);
  const all = blocks(body);
  const frontmatterTitle = frontmatter.fields.find((field) => field.label === "Title")?.value;
  // Without a frontmatter title, a marked-up opening H1 supplies the displayed title.
  const opening = all[0];
  if (
    (typeof frontmatterTitle !== "string" || frontmatterTitle.trim() === "") &&
    body === frontmatter.body &&
    opening !== undefined &&
    /^\s{0,3}#\s/.test(opening) &&
    !opening.includes("\n")
  ) {
    all.shift();
  }

  const leadBlocks: string[] = [];
  const parts: Array<{ label: string; body: string[]; heading: boolean }> = [];
  for (const block of all) {
    const labeled = labelOf(block);
    if (labeled) {
      parts.push({
        label: labeled.label,
        body: labeled.body ? [labeled.body] : [],
        heading: labeled.heading === true,
      });
    } else if (parts.length === 0) {
      leadBlocks.push(block);
    } else {
      parts.at(-1)!.body.push(block);
    }
  }
  if (parts.length === 0 && frontmatter.fields.length === 0) return null;

  let lead = leadBlocks.length > 0 ? leadBlocks.join("\n\n") : null;
  const properties: ReportDocumentPart[] = [
    ...frontmatterProperties(frontmatter.fields.filter((field) => field.label !== "Title")),
  ];
  const sections: ReportDocumentPart[] = [];
  parts.forEach((part, index) => {
    const body = part.body.join("\n\n").trim();
    if (lead === null && index === 0 && LEAD_LABELS.test(part.label) && body.length > 0) {
      lead = body;
      return;
    }
    if (!part.heading && !body.includes("\n") && plainLength(body) <= MAX_REPORT_PROPERTY_LENGTH) {
      if (body.length > 0) properties.push({ label: part.label, markdown: asValue(body) });
      return;
    }
    sections.push({ label: part.label, markdown: asList(body) });
  });
  return { lead, properties, sections };
}

/** How dates read in a property table; the reader's locale and zone by default. */
export interface FrontmatterPropertyOptions {
  readonly locale?: string;
  readonly timeZone?: string;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
/**
 * A thread ID this app mints: `thread:…` (delegated and fleet threads),
 * `handoff:…` (a thread continued on another machine) or one holding a UUID
 * (`project-coordinator-<uuid>`, a bare UUID). A slug, a URL or a forum
 * thread's name stays text.
 */
const THREAD_ID_TOKEN = /^[^\s[\]()<>`*/]{6,}$/;
const THREAD_ID_SHAPE =
  /^(?:thread|handoff):.|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * An ISO date or timestamp as a person reads it, `November 24, 2026` or
 * `November 24, 2026 at 4:16 PM`; anything else comes back unchanged. A bare
 * date names a day, so no zone moves it.
 */
export function readableFrontmatterDate(
  value: string,
  options: FrontmatterPropertyOptions = {},
): string {
  const trimmed = value.trim();
  const isTimestamp = ISO_TIMESTAMP.test(trimmed);
  if (!ISO_DATE.test(trimmed) && !isTimestamp) return value;
  // Engines can roll an impossible day (February 31) forward; such a value stays as written.
  const day = trimmed.slice(0, 10);
  const midnight = DateTime.make(`${day}T00:00:00.000Z`);
  if (Option.isNone(midnight)) return value;
  const parts = DateTime.toPartsUtc(midnight.value);
  if (parts.month !== Number(day.slice(5, 7)) || parts.day !== Number(day.slice(8, 10))) {
    return value;
  }
  try {
    if (!isTimestamp) {
      return new Intl.DateTimeFormat(options.locale, { dateStyle: "long", timeZone: "UTC" }).format(
        DateTime.toEpochMillis(midnight.value),
      );
    }
    const millis = Date.parse(trimmed.replace(" ", "T"));
    if (Number.isNaN(millis)) return value;
    return new Intl.DateTimeFormat(options.locale, {
      dateStyle: "long",
      timeStyle: "short",
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(millis);
  } catch {
    return value;
  }
}

/**
 * Frontmatter fields as the property table shows them: lists as chips, ISO
 * dates as words, and a thread ID with its title as one link to the thread
 * (`thread` + `threadTitle` from a saved report) instead of a raw ID row and
 * a title row.
 */
export function frontmatterProperties(
  fields: ReadonlyArray<ReportFrontmatterField>,
  options: FrontmatterPropertyOptions = {},
): ReportDocumentPart[] {
  const threadField = fields.find(
    (field) =>
      field.label === "Thread" &&
      typeof field.value === "string" &&
      THREAD_ID_TOKEN.test(field.value.trim()) &&
      THREAD_ID_SHAPE.test(field.value.trim()),
  );
  const titleField = threadField
    ? fields.find((field) => field.label === "Thread title" && typeof field.value === "string")
    : undefined;
  const parts: ReportDocumentPart[] = [];
  for (const field of fields) {
    if (field === titleField) continue;
    if (field === threadField) {
      const title = typeof titleField?.value === "string" ? titleField.value : "";
      parts.push({
        label: field.label,
        markdown: formatStudioThreadLink(
          (field.value as string).trim(),
          studioThreadLinkLabel(title, "Open thread"),
        ),
      });
      continue;
    }
    parts.push(
      typeof field.value === "string"
        ? { label: field.label, markdown: readableFrontmatterDate(field.value, options) }
        : { label: field.label, markdown: "", chips: field.value },
    );
  }
  return parts;
}

/** A Markdown file laid out as a page: its title, its facts, then its body as written. */
export interface MarkdownDocument {
  /** Plain text; null when the file names itself nowhere. */
  readonly title: string | null;
  readonly properties: ReadonlyArray<ReportDocumentPart>;
  /** Markdown, everything after the frontmatter and the opening `# title`. */
  readonly body: string;
}

// CommonMark: a closing `#` run counts only after a space, so `# Learn C#` keeps its `#`.
const OPENING_TITLE = /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/;
/** Longer than any heading; a line past this is not one a reader takes as a title. */
const OPENING_LINE_CHARS = 400;
const YAML_KEY_LINE = /^[A-Za-z_][\w -]{0,40}:(?:[ \t]|$)/;

/**
 * A heading's text as written, minus the Markdown around it: emphasis that
 * wraps words, code spans, links and escapes. `my_module`, `Vec<T>` and
 * `C#` stay as they are.
 */
export function headingText(markdown: string): string {
  // Past a heading's length the markup scan costs more than it is worth, and nothing is cut.
  if (markdown.length > OPENING_LINE_CHARS) return markdown.replace(/\s+/g, " ").trim();
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|[\s(])(\*\*|__)(?=\S)(.+?)(?<=\S)\2(?=$|[\s).,:;!?])/g, "$1$3")
    .replace(/(^|[\s(])([*_])(?=\S)(.+?)(?<=\S)\2(?=$|[\s).,:;!?])/g, "$1$3")
    .replace(/\\([\\`*_{}[\]()#+\-.!<>])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Drops the blank lines a body opens with, never the indentation of its first line. */
function withoutLeadingBlankLines(markdown: string): string {
  return markdown.replace(/^(?:[ \t]*\n)+/, "");
}

/** The heading on a body's first line; one past any heading's length is not worth scanning. */
function openingHeading(body: string): RegExpExecArray | null {
  const end = body.indexOf("\n");
  const firstLine = end === -1 ? body : body.slice(0, end);
  return firstLine.length > OPENING_LINE_CHARS ? null : OPENING_TITLE.exec(firstLine);
}

/** The heading a file opens with, on its first line and outside any fence. */
export function markdownOpeningTitle(markdown: string): string | null {
  const firstLine = /^\uFEFF?(?:[ \t]*\r?\n)*([^\r\n]*)/.exec(markdown)?.[1] ?? "";
  const opening = openingHeading(firstLine);
  return opening ? headingText(opening[1]!) : null;
}

/**
 * A Markdown file as a document viewer shows it: flat frontmatter becomes the
 * property table under the title instead of a paragraph of `key: value` text,
 * and the opening `# heading` becomes the title instead of a second one. The
 * body is never restructured. Frontmatter too rich for a table stays visible,
 * as a YAML block, rather than turning into a rule and a heading. A file with
 * no frontmatter, or one that opens with a `---` rule around prose, comes
 * back as written.
 */
export function markdownDocument(text: string): MarkdownDocument {
  const source = text.replace(/\r\n?/g, "\n").trim();
  const match = FRONTMATTER.exec(source);
  // Frontmatter starts with a key on the line after `---`; anything else is a rule.
  if (!match || !YAML_KEY_LINE.test(match[1]!.split("\n")[0]!)) {
    return { title: null, properties: [], body: text };
  }
  const rest = withoutLeadingBlankLines(source.slice(match[0].length));
  const { fields } = reportFrontmatter(source);
  if (fields.length === 0) {
    return { title: null, properties: [], body: `~~~~yaml\n${match[1]!}\n~~~~\n\n${rest}` };
  }
  let body = rest;
  const named = fields.find((field) => field.label === "Title")?.value;
  let title =
    typeof named === "string" && headingText(named).length > 0 ? headingText(named) : null;
  const opening = openingHeading(body);
  if (opening) {
    const heading = headingText(opening[1]!);
    if (title === null || heading.toLowerCase() === title.toLowerCase()) {
      title = heading;
      body = withoutLeadingBlankLines(body.slice(opening[0].length));
    }
  }
  const properties = frontmatterProperties(
    fields.filter((field) => field.label !== "Title" || typeof field.value !== "string"),
  );
  return { title, properties, body };
}

/** Parts that say what stops the work, whatever a model calls them. */
const BLOCKER_LABELS =
  /^(blockers?|blocked(?: on| by)?|decision needed|needs? from you|question for you)$/i;
/**
 * Labels that belong inside a Blockers section rather than starting a new one:
 * options (including `Option A (recommended)` and `A. SQLite` / `A:`),
 * recommendations (`Recommendation`, `My recommendation`), questions, rationale,
 * and machine-prefixed user steps (`On M5:`, `On M4 Max:`, `On your Mac:`).
 * Status idioms (`On hold:`, `On track:`) and unrelated sections end the section.
 */
/** Machine-prefixed user step labels (`On M5:`, `On M4 Max:`, `On your Mac:`); peer subsections, never hidden continuations. */
const ON_MACHINE_LABEL =
  /^on\s+(?!(?:hold|track|target|schedule|time|file|disk|main|master|develop|ci|cd|pr|branch|commit|prod|production|staging|the|a|an|my|our|your\s+(?:side|behalf|own|end)|this|that|its|their|any|each|every|some|top|side|balance|average|record|paper|hand|guard|site|call|duty|board|line|demand|request|purpose|behalf|review|deck|display|screen|page|error|failure|success|exit|start|load|click|hover|focus|blur|change|submit)\b)[a-z0-9][a-z0-9'’ -]{0,28}$/i;
/** Supporting continuation sublabels (options, choices, recommendations, rationale) that stay attached to a blocker without reopening `none`. */
const BLOCKER_CONTINUATION_SUBLABELS =
  /^(?:options?|option\s+[a-z0-9]+(?:\b.*)?|choices?|choice\s+[a-z0-9]+(?:\b.*)?|(?:my\s+|our\s+)?recommendations?|recommended|questions?|why|[a-z0-9](?:[.)]\s+.*)?)$/i;
/** Same-level headings that still belong to the preceding Blockers section (`## Options`). */
const SAME_LEVEL_BLOCKER_HEADINGS = /^(?:options?|choices?)$/i;
/**
 * Subheadings under `## Blockers` that only name a scope/addressee rather than
 * stating a blocker themselves (`### For you`, `### For CI`, `### CI`, `### None`).
 * Any other subheading (`### Approve the $40 spend?`) carries blocker text itself.
 */
const SCOPE_SUBHEADING =
  /^(?:for\s+(?:you|me|us|ci|cd|builds?|tests?|review|now|later|the\s+(?:user|owner|agent|worker|team))|ci|cd|builds?|tests?|none|n\/?a|status|outcome|result|next|summary|details?|context|background|overview)$/i;
/** Subheadings that can still reopen a blocker even after a top-level `None.`. */
const REOPENING_SUBHEADING =
  /^(?:(?:for\s+)?(?:you|the\s+(?:user|owner)|anton)|needs?\s+(?:you|anton)|decision needed|question for you|blockers?)$/i;
/** Explicit human-request pattern that lets a non-addressee subsection reopen a top-level `None.`. */
const SUBSECTION_REQUEST_CUE =
  /\?|\b(?:needs? your|you (?:must|need to)|please(?!\s+note\b)|requires? your|waiting (?:on|for) you|your (?:approval|decision) is (?:needed|required))\b|(?:^|[.;:,(!—–\n])\s*(?:approve|confirm|choose|pick|unlock|connect|sign[ -]?in|log[ -]?in|reply|decide|select)\b(?! (?:banner|timeout|button)\b)/i;
/** Trailing report headings/labels that end a Blockers section once it already has content. */
const TRAILING_SECTION_LABELS =
  /^(?:recommended\s+follow-?ups?|follow-?ups?|next\s+steps?|evidence|verification(?:\s+results?)?|tests?|(?:test|build|check|ci)\s+results?|references?|links?|artifacts?|files?(?:\s+changed)?)$/i;
/** Short bold section labels that end a non-heading Blockers block once it has content, without breaking nested `### Status` headings. */
const BOLD_TRAILING_SECTION_LABELS =
  /^(?:next|outcome|result|status|verdict|what\s+changed|summary|changes?|notes?)$/i;
/** Unconditional non-blocker section labels that end even an empty bold `**Blockers:**` block. */
const UNCONDITIONAL_TRAILING_LABELS =
  /^(?:recommended\s+follow-?ups?|follow-?ups?|next\s+steps?|evidence|verification(?:\s+results?)?|references?|links?|artifacts?|files?(?:\s+changed)?)$/i;
/** Markdown reference-style link definition line (`[id]: https://...`). */
const LINK_DEFINITION = /^\s{0,3}\[([^\]]+)\]:[ \t]*\S/m;
/** First-person agent or automated-system status sentences allowed after a pure dependency wait. */
const PURE_WAIT_STATUS_SENTENCE =
  /^(?:(?:i['’]ll|i will|we['’]ll|we will|will)\s+(?:merge|ship|close|continue|resume|finish|proceed|retry|follow up|report|re-?run|check|update|post|ping)\b|(?:ci|checks?|builds?|tests?|review|pr|pull request|merge|subagents?|workers?|agents?)\s+(?:is|are)\s+(?:still\s+)?(?:running|in progress|pending|queued|building|checking)\b|(?:merging|continuing|resuming|proceeding|checking)\s+(?:once|when|after)\b)[^,]*$/i;
/** Dependency noun phrases joined by `,` or `and` that stay part of a pure wait (`the Round 3 review`, `the Windows build`, `#890`). */
const WAIT_DEPENDENCY_PHRASE =
  /^(?:(?:the|a|an|my|our)\s+(?:(?!(?:approve|confirm|choose|pick|select|reply|unlock|connect|restart|run|deploy|publish|rotate|renew|fix|update|delete|open|close|install|enable|disable|send|post|share|grant|create|add|edit|change|please|you|your|yourself)\b)[a-z0-9#.-]+\s+){0,2}(?:ci|checks?|builds?|tests?|review|reviewer|prs?|pull requests?|merge|subagents?|agents?|workers?|deploy|deployment|release)|(?:#\d+|ci|checks?|builds?|tests?|review|reviewer|prs?\s+#?\d+|pull requests?|subagents?|agents?|workers?|deployment|release))(?:\s+(?:on|for|of|in)\s+[^,;]+)?[.!;]*$/i;
/** Harmless non-restrictive relative clauses after a wait (`, which takes 10 minutes.`). */
const WAIT_RELATIVE_CLAUSE = /^which\s+(?:is|are|will|should|takes?|runs?|usually)\b/i;
/** A Markdown thematic break (`---`, `***`, `___`) ends a Blockers section. */
const THEMATIC_BREAK = /^\s*(?:[-*_]\s*){3,}$/;
/** Human-action nouns that qualify a no-blocker verdict without naming a task scope. */
const NO_BLOCKER_ACTION_NOUN =
  "(?:action|actions|decision|decisions|input|attention|approval|approvals|intervention|reply|response|review|sign[- ]?off|confirmation|help|step|steps)";
/** A person actor (never self/agent/system) for no-blocker qualifiers. */
const NO_BLOCKER_PERSON = "(?:you|(?:the )?(?:user|owner|human|person))";
const NO_BLOCKER_NON_PERSON_PREFIX =
  "(?!my\\b|our\\b|its\\b|me\\b|us\\b|the\\b|agent\\b|worker\\b|coordinator\\b|bot\\b|assistant\\b|model\\b|server\\b|client\\b|system\\b|ci\\b|build\\b|test\\b|app\\b)";
const NO_BLOCKER_PERSON_POSS = `(?:your|(?:the )?(?:user|owner|human|person)['’]s|human|user|owner|manual|${NO_BLOCKER_NON_PERSON_PREFIX}[a-z][a-z0-9-]*['’]s)`;
const NO_BLOCKER_FROM_PERSON = `(?:${NO_BLOCKER_PERSON}|a human|human|${NO_BLOCKER_NON_PERSON_PREFIX}[a-z][a-z0-9-]*)`;
/**
 * Words that say when, or for whom, nothing blocks the work: `none for now`,
 * `none for you right now`, `none requiring Anton’s action`, `nothing yet`.
 * They qualify the verdict without naming a blocker. Scoped negatives are checked separately
 * against the entire value so a second request cannot hide behind them.
 */
/** Addressee and human-action qualifiers newly recognized as no-blocker openings. */
const NO_HUMAN_ACTION_QUALIFIER = `(?:in this thread|(?:for|on) (?:you|the (?:user|owner)|a human)(?: to (?:decide|act|approve|review|do))?|(?:from|on) (?:you|your side|(?:the )?(?:user|owner)(?:['’]s side)?)|(?:that )?(?:needs?|needing|requires?|requiring|awaits?|awaiting|waiting (?:on|for)|pending) (?:${NO_BLOCKER_PERSON}|a decision|${NO_BLOCKER_PERSON_POSS} ${NO_BLOCKER_ACTION_NOUN}|(?:any )?${NO_BLOCKER_ACTION_NOUN} (?:from|by) ${NO_BLOCKER_FROM_PERSON}))`;
const NO_BLOCKER_WHEN = `(?:for now|for the moment|for the time being|at this time|at this point|at the moment|at present|right now|just now|now|yet|so far|currently|today|${NO_HUMAN_ACTION_QUALIFIER})`;
/** What `none` and `no blockers` may also carry: `none left`, `no blockers found`. */
const NO_BLOCKER_COUNT = "(?:here|left|remain(?:ing)?|found|known|to report|that I know of)";
/** Explicit no-human-action phrasing: `no action required`, `no decision needed from you`. */
const NO_ACTION_NEEDED = `no (?:(?:open|outstanding|further|immediate|additional|pending|remaining|current) )?(?:(?:human|user|owner|manual|your) )?${NO_BLOCKER_ACTION_NOUN} (?:(?:is|are) )?(?:needed|required|necessary|pending|outstanding|waiting)(?: (?:from|by) ${NO_BLOCKER_FROM_PERSON})?`;
/**
 * An opening clause that says nothing blocks the work. The verdict comes from
 * the opening clause alone: `none. I also fixed X` and `none for now. You will
 * be asked to approve Y later` are reports with notes, not blockers, however
 * long the notes run, and `No access to staging` is one.
 */
const NO_BLOCKER = new RegExp(
  `^(?:no|n/?a|-+|—|(?:none|no(?: (?:open|outstanding|known|remaining|current|new))? blockers?)(?: (?:${NO_BLOCKER_WHEN}|${NO_BLOCKER_COUNT})){0,2}|(?:nothing|not blocked|unblocked|nothing (?:blocking|blocks)(?: (?:it|this|the work))?|${NO_ACTION_NEEDED})(?: ${NO_BLOCKER_WHEN}){0,2})$`,
  "i",
);
/**
 * What follows the opening clause when it takes the verdict back: `none right
 * now, but I need your call on AC-03` and `none (except the token)` name a
 * blocker after all. Qualifiers and a bracketed note may come first: `none
 * (for now), but`, `none (for you right now, but`, `none (CI is running), but`.
 */
const NO_BLOCKER_BREAK = "[\\s.;:,!?()\\u2014\\u2013-]*";
const NO_BLOCKER_TAKEN_BACK = new RegExp(
  `^${NO_BLOCKER_BREAK}(?:(?:${NO_BLOCKER_WHEN}|${NO_BLOCKER_COUNT})${NO_BLOCKER_BREAK}){0,2}(?:\\([^)]*\\)${NO_BLOCKER_BREAK})?(?:but|except|however|though|although|unless|until|besides|other than|apart from|aside from|yet|save for|barring|only)\\b`,
  "i",
);
/** A list item's marker, with its indent. */
const LIST_MARKER = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
/** Where a blocker part's opening clause ends. */
const CLAUSE_END = /[.;:,!?()\u2014\u2013]|\s-\s/;
/** Long enough to read in a tooltip and a row, short enough to never be a wall. */
export const MAX_REPORT_BLOCKER_LENGTH = 400;

/** What a report's Blockers part says: something stops the work, or nothing does. */
export type ReportBlockerVerdict =
  | { readonly kind: "open"; readonly text: string }
  | { readonly kind: "none" };

/**
 * A report's own verdict on what stops the work: `open` with the blocker as
 * plain text, `none` when its Blockers part says nothing does, or null when
 * the report has no Blockers part at all. A report without the part says
 * nothing about a decision an earlier report asked for.
 */
const YES_OPTION_ITEM = /^yes(?![/\\])(?:\s*[,.:;—–-]|\s+\S|\s*$)/i;
const NO_OPTION_ITEM =
  /^no(?:\s*[,.:;—–-]|\s+(?!(?:(?:open|outstanding|known|remaining|current|new)\s+)?blockers?\b|(?:(?:open|outstanding|further|immediate|additional|pending|remaining|current)\s+)?(?:(?:human|user|owner|manual|your)\s+)?(?:action|actions|decision|decisions|input|attention|approval|approvals|intervention|reply|response|review|sign[- ]?off|confirmation|help|step|steps)\b)|\s*$)/i;

/** True when a list pairs a `Yes` choice with a `No` choice, so `- No, ...` is an option, not "no blocker". */
function isYesNoOptionList(items: readonly string[]): boolean {
  const plains = items.map(plainBlockerText);
  return (
    plains.some((item) => YES_OPTION_ITEM.test(item)) &&
    plains.some((item) => NO_OPTION_ITEM.test(item))
  );
}

interface BlockerSubsection {
  /** Heading or bold scope label (`### M5`, `**For you:**`), or null for plain body blocks. */
  readonly heading: string | null;
  /** Whether the heading itself should be ignored as a scope/addressee label. */
  readonly scopeOnly: boolean;
  /** True when this subsection follows a top-level `None.` under a non-addressee heading. */
  readonly afterTopLevelNone?: boolean;
  /** Body blocks under this subsection. */
  readonly body: string[];
}

function evaluateSubsection(sub: BlockerSubsection): {
  readonly verdict: ReportBlockerVerdict;
  readonly plain: string;
  readonly openUnits: readonly string[];
  readonly multiItemList: boolean;
} {
  const bodyText = sub.body.join("\n").trim();
  const heading = sub.heading?.trim() ?? "";

  let result: {
    readonly verdict: ReportBlockerVerdict;
    readonly plain: string;
    readonly openUnits: readonly string[];
    readonly multiItemList: boolean;
  };
  if (bodyText.length === 0) {
    if (heading.length === 0 || sub.scopeOnly) {
      return { verdict: { kind: "none" }, plain: "", openUnits: [], multiItemList: false };
    }
    result = verdictForPlainValue(heading, undefined);
  } else {
    const bodyResult = verdictForPlainValue(bodyText, undefined);
    // If the body says nothing blocks (`### M5` -> `None.`, `**For you:** None.`),
    // ignore a non-question heading/scope label so it does not turn `none` into `open`.
    if (bodyResult.verdict.kind === "none") {
      return bodyResult;
    } else if (heading.length === 0 || sub.scopeOnly) {
      result = bodyResult;
    } else {
      // Non-scope heading with an open body (`### Approve $40?` + `- Yes / - No`,
      // `**M5 keychain:** unlock it.`): combine heading and body so the question or
      // subject stays in verdict text and prevents false list filtering or wait hiding.
      const combined = `${heading}\n${bodyText}`;
      result = verdictForPlainValue(combined, undefined);
    }
  }

  if (
    sub.afterTopLevelNone &&
    result.verdict.kind === "open" &&
    !SUBSECTION_REQUEST_CUE.test(bodyText || heading) &&
    !TRAILING_MACHINE_STEP.test(bodyText || heading)
  ) {
    return { verdict: { kind: "none" }, plain: "", openUnits: [], multiItemList: false };
  }
  return result;
}

function verdictForPlainValue(
  value: string,
  field: ReportFrontmatterField | undefined,
): {
  readonly verdict: ReportBlockerVerdict;
  readonly plain: string;
  readonly openUnits: readonly string[];
  readonly multiItemList: boolean;
} {
  const plain = plainBlockerText(value);
  // A list says nothing blocks only when every item does: `none for now` in
  // the first item does not answer for a request in the second.
  const rawItems =
    field !== undefined && typeof field.value !== "string" ? field.value : listItems(value);
  const isList = rawItems.length > 1;
  if (isList && isYesNoOptionList(rawItems)) {
    const itemTexts = rawItems.map(plainBlockerText);
    const openText = itemTexts.join(field !== undefined ? "; " : " ");
    return {
      verdict: {
        kind: "open",
        text:
          openText.length > MAX_REPORT_BLOCKER_LENGTH
            ? `${openText.slice(0, MAX_REPORT_BLOCKER_LENGTH - 1).trimEnd()}…`
            : openText,
      },
      plain: openText,
      openUnits: itemTexts,
      multiItemList: false,
    };
  }
  const parts = isList ? rawItems.map(plainBlockerText) : [plain];
  if (parts.every(saysNoBlocker)) {
    return { verdict: { kind: "none" }, plain, openUnits: [], multiItemList: isList };
  }
  const openUnits = isList ? parts.filter((part) => !saysNoBlocker(part)) : [plain];
  const openText = isList ? openUnits.join(field !== undefined ? "; " : " ") : plain;
  const verdict: ReportBlockerVerdict = {
    kind: "open",
    text:
      openText.length > MAX_REPORT_BLOCKER_LENGTH
        ? `${openText.slice(0, MAX_REPORT_BLOCKER_LENGTH - 1).trimEnd()}…`
        : openText,
  };
  return { verdict, plain: openText, openUnits, multiItemList: isList };
}

function verdictForBlocker(
  value: string,
  field: ReportFrontmatterField | undefined,
  subsections?: ReadonlyArray<BlockerSubsection>,
): {
  readonly verdict: ReportBlockerVerdict;
  readonly plain: string;
  readonly openUnits: readonly string[];
  readonly multiItemList: boolean;
} {
  if (subsections !== undefined && subsections.length > 0) {
    if (subsections.length === 1) {
      return evaluateSubsection(subsections[0]!);
    }
    const unitResults = subsections.map(evaluateSubsection);
    const openResults = unitResults.filter((res) => res.verdict.kind === "open");
    if (openResults.length === 0) {
      return { verdict: { kind: "none" }, plain: "", openUnits: [], multiItemList: false };
    }
    const openUnits = openResults.flatMap((res) => res.openUnits);
    const openText = openResults.map((res) => res.plain).join(" ");
    return {
      verdict: {
        kind: "open",
        text:
          openText.length > MAX_REPORT_BLOCKER_LENGTH
            ? `${openText.slice(0, MAX_REPORT_BLOCKER_LENGTH - 1).trimEnd()}…`
            : openText,
      },
      plain: openText,
      openUnits,
      multiItemList: false,
    };
  }
  return verdictForPlainValue(value, field);
}

function blockerVerdictDetail(text: string) {
  const frontmatter = reportFrontmatter(text);
  const field = frontmatter.fields.find((entry) => BLOCKER_LABELS.test(entry.label));
  const body = scanBodyBlocker(frontmatter.body);

  // Prefer an open, non-wait body Blockers section over a terse or stale frontmatter
  // `blockers` field so options, recommendations and links are preserved in full.
  // A pure dependency wait in the body never hides an open frontmatter blocker.
  if (body.value !== null) {
    const bodyResult = verdictForBlocker(body.value, undefined, body.subsections);
    const bodyHasContinuations =
      body.rawBlocks !== null && body.rawBlocks.length > body.primaryBlockCount;
    const bodyIsPureWait =
      bodyResult.verdict.kind === "open" &&
      isPureBlockerWait(bodyResult.openUnits, bodyHasContinuations);
    if (field === undefined || (bodyResult.verdict.kind === "open" && !bodyIsPureWait)) {
      return {
        field: undefined,
        value: body.value,
        rawBlocks: body.rawBlocks,
        primaryBlockCount: body.primaryBlockCount,
        ...bodyResult,
      };
    }
  }

  if (field !== undefined) {
    const fmValue = typeof field.value === "string" ? field.value : field.value.join("; ");
    const fmResult = verdictForBlocker(fmValue, field);
    return {
      field,
      value: fmValue,
      rawBlocks: null,
      primaryBlockCount: 0,
      ...fmResult,
    };
  }

  // Only a standalone closing paragraph can settle a carried decision.
  const last = /resolved\b/i.test(text) ? blocks(text.trim()).at(-1) : undefined;
  const resolved =
    last !== undefined &&
    !FENCE.test(last) &&
    /^all decisions resolved\.?$/i.test(last.replace(/[*_`]/g, "").trim());
  return {
    field: undefined,
    value: null,
    rawBlocks: null,
    primaryBlockCount: 0,
    plain: "",
    openUnits: [] as readonly string[],
    multiItemList: false,
    verdict: resolved ? ({ kind: "none" } as const) : null,
  };
}

export function reportBlockerVerdict(text: string): ReportBlockerVerdict | null {
  return blockerVerdictDetail(text).verdict;
}

/**
 * A report's Blockers part as written, links and all, and nothing after it:
 * the text reportBlockerVerdict reads before it makes it plain and cuts it
 * short. Null when the report has no such part.
 */
export function reportBlockerSource(text: string): string | null {
  return blockerVerdictDetail(text).value;
}

const OPENS_WITH_WAIT =
  /^(?:(?:blockers?|blocked)\s*:\s*)?(?:now\s+)?(?:waiting (?:on|for)|wait for|blocked (?:on|by))\s+/i;

function isPureWaitSentence(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return true;
  if (OPENS_WITH_WAIT.test(trimmed) && reportWaitReason(trimmed) !== null) return true;
  if (saysNoBlocker(trimmed)) return true;
  return (
    PURE_WAIT_STATUS_SENTENCE.test(trimmed) &&
    !TRAILING_MACHINE_STEP.test(trimmed) &&
    !TRAILING_HUMAN_ACTION_CUE.test(trimmed)
  );
}

function isPureWaitListItem(part: string): boolean {
  const trimmed = part.trim();
  if (trimmed.length === 0 || /^#\d+(?:\b|$)/.test(trimmed)) return true;
  if (isPureWaitSentence(trimmed)) return true;
  if (
    WAIT_RELATIVE_CLAUSE.test(trimmed) &&
    !TRAILING_HUMAN_ACTION_CUE.test(trimmed) &&
    !TRAILING_MACHINE_STEP.test(trimmed)
  ) {
    return true;
  }
  return (
    WAIT_DEPENDENCY_PHRASE.test(trimmed) &&
    !TRAILING_HUMAN_ACTION_CUE.test(trimmed) &&
    !TRAILING_MACHINE_STEP.test(trimmed)
  );
}

function isPureWaitUnit(plainUnit: string): boolean {
  const trimmed = plainUnit.trim();
  if (trimmed.length === 0) return false;
  if (reportWaitReason(trimmed) === null || !OPENS_WITH_WAIT.test(trimmed)) return false;
  const sentences = reportSentences(trimmed);
  const head = sentences[0]!;
  // Strip harmless parentheticals like `(server 3, web 2)`; reject any carrying a user step.
  let hasActionParen = false;
  const normalizedHead = head.replace(/\(([^()]*)\)/g, (_full, inner: string) => {
    if (TRAILING_HUMAN_ACTION_CUE.test(inner) || TRAILING_MACHINE_STEP.test(inner)) {
      hasActionParen = true;
    }
    return "";
  });
  if (hasActionParen) return false;
  // Hard clause boundaries (`;`, `—`, `then`) never accept bare dependency nouns,
  // so `, then deploy to production.` and `; review the spec.` stay visible.
  const hardParts = normalizedHead.split(
    /(?:;\s+|\s+[—–-]\s+(?:then\s+)?|(?:,\s*(?:and\s+)?|\s+and\s+)then\s+)/i,
  );
  if (hardParts.length > 1 && hardParts.slice(1).some((part) => !isPureWaitSentence(part))) {
    return false;
  }
  // Soft list separators (`,` and `and`) accept additional dependency noun phrases
  // (`#198 and #890`, `the Round 3 review`) or pure-wait status clauses.
  const softParts = hardParts[0]!.split(/(?:,\s*(?:(?:and|plus|also)\s+)?|\s+and\s+)/i);
  if (softParts.length > 1 && softParts.slice(1).some((part) => !isPureWaitListItem(part))) {
    return false;
  }
  if (sentences.length <= 1) return true;
  return sentences.slice(1).every(isPureWaitSentence);
}

/**
 * True only when every open blocker unit is a pure dependency wait (with at most
 * agent/system status sentences like "I'll merge once green.") and no continuation
 * blocks (`**On M5:** ...`, `**Options:**`) follow.
 */
function isPureBlockerWait(openUnits: readonly string[], hasContinuations: boolean): boolean {
  if (hasContinuations || openUnits.length === 0) return false;
  return openUnits.every(isPureWaitUnit);
}

function stepFence(
  line: string,
  active: { readonly char: string; readonly len: number } | null,
): {
  readonly active: { readonly char: string; readonly len: number } | null;
  readonly toggled: boolean;
} {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return { active, toggled: false };
  const marker = match[1]!;
  if (active === null) {
    if (marker[0] === "`" && match[2]!.includes("`")) return { active, toggled: false };
    return { active: { char: marker[0]!, len: marker.length }, toggled: true };
  }
  if (marker[0] === active.char && marker.length >= active.len && match[2]!.trim().length === 0) {
    return { active: null, toggled: true };
  }
  return { active, toggled: false };
}

/**
 * Appends any Markdown reference-style link definitions (`[id]: url`) from the
 * full report that are referenced inside the extracted Blockers fragment so
 * reference links render as clickable links below a collapsed report card.
 */
function appendMissingLinkDefinitions(fragment: string, fullText: string): string {
  if (!LINK_DEFINITION.test(fullText)) return fragment;
  const defs = new Map<string, string>();
  let fence: { readonly char: string; readonly len: number } | null = null;
  for (const line of fullText.split("\n")) {
    const next = stepFence(line, fence);
    fence = next.active;
    if (next.toggled || fence !== null) continue;
    const match = LINK_DEFINITION.exec(line);
    if (!match) continue;
    const key = match[1]!.trim().replace(/\s+/g, " ").toLowerCase();
    if (!defs.has(key)) defs.set(key, line.trimEnd());
  }
  if (defs.size === 0) return fragment;
  const existing = new Set<string>();
  const proseLines: string[] = [];
  fence = null;
  for (const line of fragment.split("\n")) {
    const next = stepFence(line, fence);
    fence = next.active;
    if (next.toggled || fence !== null) continue;
    const match = LINK_DEFINITION.exec(line);
    if (match) {
      existing.add(match[1]!.trim().replace(/\s+/g, " ").toLowerCase());
    } else {
      proseLines.push(line);
    }
  }
  // Strip inline code spans so `[ref]` inside code does not pull in definitions.
  const searchable = proseLines.join("\n").replace(/`[^`\n]*`/g, "");
  const needed: string[] = [];
  const seen = new Set<string>();
  // Exclude `[` and `\n` and bound length so malformed `[` runs stay linear time.
  // Definition lines are already removed from `searchable`, so `[plan][1]:` stays matched.
  const refPattern = /\[([^\[\]\n]{1,200})\](?:\[([^\[\]\n]{0,200})\]|(?!\())/g;
  for (const match of searchable.matchAll(refPattern)) {
    const rawKey = match[2] && match[2].trim().length > 0 ? match[2] : match[1]!;
    const key = rawKey.trim().replace(/\s+/g, " ").toLowerCase();
    const def = defs.get(key);
    if (def !== undefined && !existing.has(key) && !seen.has(key)) {
      seen.add(key);
      needed.push(def);
    }
  }
  return needed.length > 0 ? `${fragment}\n\n${needed.join("\n")}` : fragment;
}

/**
 * A report's open Blockers section as Markdown, to show in full directly below
 * a collapsed report card. Null when the report has no Blockers section, says
 * nothing blocks the work, or names only a pure dependency wait (such as
 * waiting for CI) rather than something needing the person.
 */
export function reportBlockerMarkdown(text: string): string | null {
  const { field, rawBlocks, primaryBlockCount, openUnits, multiItemList, verdict } =
    blockerVerdictDetail(text);
  const hasContinuations = rawBlocks !== null && rawBlocks.length > primaryBlockCount;
  if (verdict?.kind !== "open" || isPureBlockerWait(openUnits, hasContinuations)) {
    return null;
  }
  if (rawBlocks !== null && rawBlocks.length > 0) {
    const cleaned = multiItemList
      ? stripNegatedPrimaryListItems(rawBlocks, primaryBlockCount)
      : rawBlocks;
    const fragment = cleaned.join("\n\n").trim();
    return fragment.length > 0 ? appendMissingLinkDefinitions(fragment, text) : null;
  }
  if (field !== undefined) {
    if (typeof field.value === "string") {
      const trimmed = field.value.trim();
      return trimmed.length > 0
        ? appendMissingLinkDefinitions(`**${field.label}:** ${trimmed}`, text)
        : null;
    }
    const keepAllOptions = isYesNoOptionList(field.value);
    const openItems = field.value
      .map((item) => item.trim())
      .filter(
        (item) => item.length > 0 && (keepAllOptions || !saysNoBlocker(plainBlockerText(item))),
      );
    if (openItems.length === 0) return null;
    const formatted =
      openItems.length === 1
        ? `**${field.label}:** ${openItems[0]!}`
        : `**${field.label}:**\n\n${openItems.map((item) => `- ${item}`).join("\n")}`;
    return appendMissingLinkDefinitions(formatted, text);
  }
  return null;
}

function scanBodyBlocker(body: string): {
  readonly value: string | null;
  readonly rawBlocks: string[] | null;
  readonly primaryBlockCount: number;
  readonly subsections: readonly BlockerSubsection[];
} {
  // `part` holds the primary blocker body for `reportBlockerSource`; `subsections`
  // tracks peer subheadings and bold-labeled items independently so `None.` in one
  // never hides an open blocker in another, while a top-level `None.` stays closed
  // across informational subheadings (`### Known risks`, `### Details`).
  let part: string[] | null = null;
  let subsections: BlockerSubsection[] = [];
  let rawBlocks: string[] | null = null;
  let primaryBlockCount = 0;
  let continuationHeadingLevel: number | null = null;
  let inBoldContinuation = false;
  let blockerHeadingLevel: number | null = null;
  let hadTopLevelBody = false;
  let topLevelOnlyNone = false;
  let evaluatedTopLevelCount = 0;

  const isInContinuation = () => continuationHeadingLevel !== null || inBoldContinuation;

  const ensureCurrentSubsection = (): BlockerSubsection => {
    if (subsections.length === 0) {
      subsections.push({ heading: null, scopeOnly: false, body: [] });
    }
    return subsections.at(-1)!;
  };

  const pushPrimaryBody = (entry: string, rawBlockCount: number) => {
    part!.push(entry);
    ensureCurrentSubsection().body.push(entry);
    primaryBlockCount = rawBlockCount;
  };

  const pushLabeledSubsection = (
    block: string,
    rawLabeled: BlockLabel,
    scopeOnly: boolean,
    afterTopLevelNone = false,
  ) => {
    const bodyItem =
      rawLabeled.body.length > 0 ? withFirstLineIndent(block, rawLabeled.body) : null;
    if (rawLabeled.heading) {
      subsections.push({
        heading: rawLabeled.label,
        scopeOnly,
        afterTopLevelNone,
        body: bodyItem !== null ? [bodyItem] : [],
      });
      if (!scopeOnly) part!.push(rawLabeled.label);
      if (bodyItem !== null) part!.push(bodyItem);
    } else {
      subsections.push({
        heading: rawLabeled.hasColon ? `${rawLabeled.label}:` : rawLabeled.label,
        scopeOnly,
        afterTopLevelNone,
        body: bodyItem !== null ? [bodyItem] : [],
      });
      part!.push(block);
    }
    primaryBlockCount = rawBlocks!.length + 1;
  };

  // O(1) amortized check: evaluates each finished subsection at most once so
  // hundreds of subheadings after a top-level `None.` stay linear time.
  const topLevelSettledAsNone = (): boolean => {
    if (!hadTopLevelBody || subsections.length === 0 || subsections[0]!.heading !== null) {
      return false;
    }
    if (evaluatedTopLevelCount === 0) {
      topLevelOnlyNone = evaluateSubsection(subsections[0]!).verdict.kind === "none";
      evaluatedTopLevelCount = 1;
    }
    while (topLevelOnlyNone && evaluatedTopLevelCount < subsections.length) {
      if (evaluateSubsection(subsections[evaluatedTopLevelCount]!).verdict.kind !== "none") {
        topLevelOnlyNone = false;
      }
      evaluatedTopLevelCount++;
    }
    return topLevelOnlyNone;
  };

  for (const block of blocks(body)) {
    if (part !== null && THEMATIC_BREAK.test(block)) {
      if (part.length === 0 && subsections.length === 0) continue;
      break;
    }
    const rawLabeled = labelOf(block);
    const cleanedLabel = rawLabeled?.label.replace(/[.?!]+$/, "").trim() ?? "";
    const isTrailingLabel =
      rawLabeled !== null &&
      (TRAILING_SECTION_LABELS.test(rawLabeled.label) ||
        TRAILING_SECTION_LABELS.test(cleanedLabel));
    const isBoldOnlyTrailing =
      rawLabeled !== null &&
      (BOLD_TRAILING_SECTION_LABELS.test(rawLabeled.label) ||
        BOLD_TRAILING_SECTION_LABELS.test(cleanedLabel));
    const isUnconditionalTrailing =
      rawLabeled !== null &&
      (UNCONDITIONAL_TRAILING_LABELS.test(rawLabeled.label) ||
        UNCONDITIONAL_TRAILING_LABELS.test(cleanedLabel));

    if (rawLabeled) {
      if (part !== null) {
        const sameOrHigherHeading =
          rawLabeled.headingLevel !== undefined &&
          rawLabeled.headingLevel <= (blockerHeadingLevel ?? 2) &&
          !(
            blockerHeadingLevel !== null &&
            rawLabeled.headingLevel === blockerHeadingLevel &&
            SAME_LEVEL_BLOCKER_HEADINGS.test(rawLabeled.label)
          );
        if (sameOrHigherHeading) break;

        const deeperHeading =
          blockerHeadingLevel !== null &&
          rawLabeled.headingLevel !== undefined &&
          rawLabeled.headingLevel > blockerHeadingLevel;

        // A heading at the same or shallower level as a continuation heading
        // (e.g. `### Options` followed by `### Approve the $40 spend?`) ends
        // the continuation; strictly deeper headings (`## Options` -> `### Caching`) stay inside it.
        if (rawLabeled.headingLevel !== undefined) {
          if (
            continuationHeadingLevel !== null &&
            rawLabeled.headingLevel <= continuationHeadingLevel
          ) {
            continuationHeadingLevel = null;
          }
          if (deeperHeading && inBoldContinuation) {
            inBoldContinuation = false;
          }
        }

        const isPeerBlockerLabel =
          BLOCKER_LABELS.test(rawLabeled.label) || ON_MACHINE_LABEL.test(rawLabeled.label);
        const isContinuationSublabel =
          !isPeerBlockerLabel &&
          BLOCKER_CONTINUATION_SUBLABELS.test(rawLabeled.label) &&
          !(deeperHeading && /^[a-z0-9][.)]\s/i.test(rawLabeled.label)) &&
          !(
            rawLabeled.bold &&
            blockerHeadingLevel !== null &&
            /^\d+[.)]\s/i.test(rawLabeled.label)
          );

        // Trailing labels stop the section once content exists (or unconditionally
        // for bold non-blocker headings like `**Files changed:**`). Nested headings
        // like `### Status` stay subsections, while `### Evidence` / `### Test results` break.
        const isEmptyStart = part.length === 0 && subsections.length === 0;
        if (isUnconditionalTrailing) break;
        if (isTrailingLabel && !isEmptyStart) break;
        if (isBoldOnlyTrailing && !deeperHeading && !isEmptyStart) break;

        // Inside an active heading continuation (`## Options` -> `### Caching`),
        // strictly deeper headings stay in the continuation and never reopen `none`.
        if (
          deeperHeading &&
          continuationHeadingLevel !== null &&
          rawLabeled.headingLevel! > continuationHeadingLevel
        ) {
          rawBlocks!.push(block);
          continue;
        }

        // Peer machine-step and decision labels (`On M4:`, `Decision needed:`,
        // `Question for you:`) always open a peer subsection instead of hiding
        // behind a previous group's `None.` or continuation.
        if (isPeerBlockerLabel) {
          continuationHeadingLevel = null;
          inBoldContinuation = false;
          pushLabeledSubsection(block, rawLabeled, BLOCKER_LABELS.test(rawLabeled.label));
          rawBlocks!.push(block);
          continue;
        }

        const isAfterTopLevelNone = () =>
          topLevelSettledAsNone() &&
          !REOPENING_SUBHEADING.test(rawLabeled.label) &&
          !rawLabeled.label.endsWith("?");

        if (deeperHeading && !isContinuationSublabel) {
          pushLabeledSubsection(
            block,
            rawLabeled,
            SCOPE_SUBHEADING.test(rawLabeled.label),
            isAfterTopLevelNone(),
          );
          rawBlocks!.push(block);
          continue;
        }

        if (isContinuationSublabel) {
          if (isEmptyStart) {
            pushLabeledSubsection(block, rawLabeled, rawLabeled.heading === true);
          } else if (rawLabeled.headingLevel !== undefined) {
            continuationHeadingLevel = rawLabeled.headingLevel;
            inBoldContinuation = false;
          } else {
            inBoldContinuation = true;
          }
          rawBlocks!.push(block);
          continue;
        }

        // Bold paragraphs inside a headed `## Blockers` section (or at the start of
        // an empty `**Blockers:**` section) are blocker items/prose unless trailing.
        const isBoldInsideHeaded =
          rawLabeled.bold === true && (blockerHeadingLevel !== null || isEmptyStart);
        const isBoldSentenceContinuation =
          rawLabeled.bold === true && !rawLabeled.hasColon && /[.?!]$/.test(rawLabeled.label);

        if (isBoldInsideHeaded) {
          if (isInContinuation()) {
            rawBlocks!.push(block);
            continue;
          }
          if (rawLabeled.hasColon) {
            pushLabeledSubsection(
              block,
              rawLabeled,
              SCOPE_SUBHEADING.test(rawLabeled.label),
              isAfterTopLevelNone(),
            );
          } else if (!rawLabeled.inlineProseAfterBold && rawLabeled.body.length === 0) {
            pushLabeledSubsection(block, rawLabeled, false, isAfterTopLevelNone());
          } else {
            if (subsections.length === 0) hadTopLevelBody = true;
            pushPrimaryBody(block, rawBlocks!.length + 1);
          }
          rawBlocks!.push(block);
          continue;
        }

        if (isBoldSentenceContinuation) {
          inBoldContinuation = true;
          rawBlocks!.push(block);
          continue;
        }

        break;
      }
      if (BLOCKER_LABELS.test(rawLabeled.label)) {
        part = [];
        subsections = [];
        rawBlocks = [block];
        primaryBlockCount = 1;
        continuationHeadingLevel = null;
        inBoldContinuation = false;
        blockerHeadingLevel = rawLabeled.headingLevel ?? null;
        hadTopLevelBody = false;
        topLevelOnlyNone = false;
        evaluatedTopLevelCount = 0;
        if (rawLabeled.body) {
          hadTopLevelBody = true;
          pushPrimaryBody(withFirstLineIndent(block, rawLabeled.body), 1);
        }
      }
    } else if (part !== null) {
      if (!isInContinuation()) {
        if (subsections.length === 0) hadTopLevelBody = true;
        pushPrimaryBody(block, rawBlocks!.length + 1);
      }
      rawBlocks!.push(block);
    }
  }
  const nonEmptySubsections = subsections.filter(
    (sub) => sub.body.length > 0 || (sub.heading !== null && !sub.scopeOnly),
  );
  return {
    value: part !== null ? part.join("\n") : null,
    rawBlocks,
    primaryBlockCount,
    subsections: nonEmptySubsections,
  };
}

/**
 * Drops top-level list items that say nothing blocks the work when the primary
 * blocker body itself is a multi-item list (tight or loose), matching frontmatter
 * list behavior. Code fences stay intact; lists that follow prose or Yes/No answer
 * lists are never filtered.
 */
function filterNegatedListBody(body: string): string {
  const lines = body.split("\n");
  const firstNonEmpty = lines.find((line) => line.trim().length > 0) ?? "";
  const first = LIST_MARKER.exec(firstNonEmpty);
  if (first === null) return body;
  const groups: Array<{ readonly text: string; readonly lines: string[] }> = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    if (!inFence && line.trim().length === 0) {
      if (groups.length > 0) groups.at(-1)!.lines.push(line);
      continue;
    }
    const marker = inFence ? null : LIST_MARKER.exec(line);
    if (marker !== null && marker[1]!.length <= first[1]!.length) {
      groups.push({ text: line.slice(marker[0].length), lines: [line] });
    } else if (groups.length > 0) {
      const current = groups.at(-1)!;
      groups[groups.length - 1] = {
        text: `${current.text}\n${line}`,
        lines: [...current.lines, line],
      };
    } else {
      return body;
    }
  }
  if (groups.length <= 1) return body;
  if (isYesNoOptionList(groups.map((group) => group.text))) return body;
  const kept = groups.filter((group) => !saysNoBlocker(plainBlockerText(group.text)));
  if (kept.length === groups.length) return body;
  return kept
    .flatMap((group) => group.lines)
    .join("\n")
    .trimEnd();
}

function stripNegatedPrimaryListItems(
  rawBlocks: readonly string[],
  primaryBlockCount: number,
): string[] {
  const primary = rawBlocks.slice(0, primaryBlockCount);
  const rest = rawBlocks.slice(primaryBlockCount);
  if (primary.length === 0) return [...rawBlocks];

  const firstBlock = primary[0]!;
  const labeled = labelOf(firstBlock);
  if (labeled && labeled.body.length > 0) {
    const bodyStart = firstBlock.trimEnd().length - labeled.body.length;
    const lineStart = firstBlock.lastIndexOf("\n", bodyStart - 1) + 1;
    const bodyWithIndent = withFirstLineIndent(firstBlock, labeled.body);
    const combined = [bodyWithIndent, ...primary.slice(1)].join("\n\n");
    const filtered = filterNegatedListBody(combined);
    if (filtered === combined) return [...rawBlocks];
    const prefix = firstBlock.slice(0, lineStart > 0 ? lineStart : bodyStart).trimEnd();
    return [filtered.length > 0 ? `${prefix}\n${filtered}` : prefix, ...rest];
  }

  const listStart = primary.findIndex((block, index) => {
    if (index === 0) return false;
    const firstLine = block.split("\n").find((line) => line.trim().length > 0) ?? "";
    return LIST_MARKER.test(firstLine);
  });
  if (listStart === -1) return [...rawBlocks];
  const combined = primary.slice(listStart).join("\n\n");
  const filtered = filterNegatedListBody(combined);
  if (filtered === combined) return [...rawBlocks];
  return [
    ...primary.slice(0, listStart),
    ...(filtered.trim().length > 0 ? [filtered] : []),
    ...rest,
  ];
}

/**
 * What a report says stops the work, as plain text, or null when it reports
 * no blocker. A thread whose last report names one is blocked on the reader.
 */
export function reportBlocker(text: string): string | null {
  const verdict = reportBlockerVerdict(text);
  return verdict?.kind === "open" ? verdict.text : null;
}

/**
 * A labeled part's body with the indent of its first line put back when the
 * body starts on its own line. The label reader trims it, and a list indented
 * under `**Blockers:**` would otherwise read its second item as nested.
 */
function withFirstLineIndent(block: string, body: string): string {
  const start = block.trimEnd().length - body.length;
  if (start < 0) return body;
  const indent = block.slice(block.lastIndexOf("\n", start - 1) + 1, start);
  return /^[ \t]+$/.test(indent) ? indent + body : body;
}

/**
 * The top-level items of a blocker part that is a list and nothing else. A
 * part that opens with prose is read by its opening clause, whatever list
 * follows: `none. Files:` with a list of paths is still no blocker, and a
 * question with a list of options is still a question. A nested item and a
 * paragraph after the list belong to the item above them.
 */
function listItems(value: string): string[] {
  const lines = value.split("\n").filter((line) => line.trim().length > 0);
  const first = LIST_MARKER.exec(lines[0] ?? "");
  if (first === null) return [];
  const items: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    const marker = inFence ? null : LIST_MARKER.exec(line);
    if (marker !== null && marker[1]!.length <= first[1]!.length) {
      items.push(line.slice(marker[0].length));
    } else {
      items[items.length - 1] += `\n${line}`;
    }
  }
  return items;
}

/** A blocker part as plain text on one line: no emphasis marks, no list markers. */
function plainBlockerText(value: string): string {
  // Emphasis marks go, but never inside a link's destination: a thread ID
  // in `studio://thread/...` may carry `_`, and losing it breaks the link (1772).
  return value
    .split(/(\]\([^)\s]*\))/)
    .map((piece, index) => (index % 2 === 1 ? piece : piece.replace(/[*_`]/g, "")))
    .join("")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether a blocker part, as plain text, says nothing blocks the work. */
function saysNoBlocker(plain: string): boolean {
  if (plain.length === 0) return true;
  const opening = openingClause(plain);
  const tail = plain.slice(opening.length);
  if (NO_BLOCKER_TAKEN_BACK.test(tail)) return false;
  if (!NO_BLOCKER.test(opening)) {
    // Accept a scope only as a complete statement. Never consume a second
    // clause, exception, or an action embedded in the same sentence.
    return (
      /^(?:none|no(?: (?:current|remaining|open|known|outstanding|new))? blockers?|nothing blocking|n\/?a) (?:for|on|in|with) [^.;:,!?()—–]+[.!]*$/i.test(
        plain,
      ) &&
      !/\b(?:but|except|however|though|although|unless|until|besides|other than|apart from|aside from|yet|save for|barring|only|needs?|requires?|pending|waiting|must|please|approve|confirm|choose|unlock|connect|pick|decide|reply|select|sign[ -]?in|log[ -]?in|you|your|anton|me|my|our|us|agent|worker|owner|user|human|approval|secret|token|password|credential|permission|action required|for ci)\b|\s-\s/i.test(
        plain,
      )
    );
  }
  // A new request after a negative sentence is still actionable. Future
  // notices ("You'll be asked ...") are informational.
  return (
    !TRAILING_MACHINE_STEP.test(tail.replace(/\b(?:once|when) [^.!?;:]+:\s*On\s+/gi, "")) &&
    !/\?|\b(?:needs? your|you (?:must|need to)|please|requires? your|waiting (?:on|for) you|your (?:approval|decision) is (?:needed|required))\b|[.;:,(!—–]\s*(?:approve|confirm|choose|pick|unlock|connect|sign[ -]?in|log[ -]?in|reply|decide|select)\b(?! (?:banner|timeout|button)\b)/i.test(
      tail,
    )
  );
}

/** Opening clauses that explicitly negate human action (safe to suppress with trailing notes). */
const EXPLICIT_NO_HUMAN_ACTION_OPENING = new RegExp(
  `^(?:${NO_ACTION_NEEDED}(?:\\s|$)|.*\\s${NO_HUMAN_ACTION_QUALIFIER}(?:\\s|$))`,
  "i",
);
/** Sentence break between an opening no-action clause and trailing informational prose. */
const TRAILING_SENTENCE_BREAK = /^\s*[.!]+(?:\s+|$)/;
/** Machine-step prefix (`On M5:`, `On M5,`) in trailing prose of a flattened blocker. */
const TRAILING_MACHINE_STEP = /\bOn\s+[A-Z0-9][\w-]*\s*[:,]/;
/** Human-action or question cues in trailing prose of a flattened blocker. */
const TRAILING_HUMAN_ACTION_CUE =
  /\?|\b(?:you|your|you['’]re|yours|yourself|anton|user|owner|human|approve|approval|approved|decide|decision|confirm|confirmation|choose|pick|select|reply|sign[ -]?in|log[ -]?in|unlock|connect|password|secret|token|credential|permission|billing|payment|checkout|please|action needed|action required|needs? your|waiting on (?:you|the user|the owner|a human))\b/i;

/**
 * Whether an already-extracted `reportedBlocker` string states that no human
 * action is needed (for example, carried on a shell sent by an older peer
 * build). Multi-sentence strings whose opening clause explicitly negates human
 * action (such as `"No user action needed. Merge and live verification remain pending."`)
 * return true only when separated by a sentence break and the trailing prose
 * carries no take-back, question, machine-step prefix, or human-action cue, so
 * flattened multi-item blockers like `"None for now. Apple notarization key expired."`
 * stay open.
 */
export function isNoBlockerText(text: string): boolean {
  const items = listItems(text);
  return items.length ? items.every(isNoBlockerItem) : isNoBlockerItem(text);
}

function isNoBlockerItem(text: string): boolean {
  const trimmed = plainBlockerText(text);
  if (trimmed.length === 0) return true;
  if (!saysNoBlocker(trimmed)) return false;
  const opening = openingClause(trimmed);
  const remainder = trimmed.slice(opening.length);
  const trailing = remainder.replace(/^\s*[.!]+/, "").trim();
  if (
    trailing.length === 0 ||
    /^\((?:everything passed|all (?:checks )?passed|for now|CI is running)\)[.!]*$/i.test(trailing)
  )
    return true;
  if (!TRAILING_SENTENCE_BREAK.test(remainder)) return false;
  if (!EXPLICIT_NO_HUMAN_ACTION_OPENING.test(opening)) return false;
  return !TRAILING_MACHINE_STEP.test(trailing) && !TRAILING_HUMAN_ACTION_CUE.test(trailing);
}

/** The words before a blocker part's first clause break; a lone dash stays itself. */
function openingClause(plain: string): string {
  if (/^[-—]+$/.test(plain)) return plain;
  const end = CLAUSE_END.exec(plain);
  return (end === null ? plain : plain.slice(0, end.index)).trim();
}

/** Explicit dependency waits are informational, never a request for the reader. */
export type ReportWaitReason =
  | "Waiting for CI"
  | "Waiting for review"
  | "Waiting for PR merge"
  | "Waiting for subagents";

export function reportWaitReason(text: string): ReportWaitReason | null {
  // Only the final prose paragraph describes the current disposition. Do not
  // infer a wait from an old quote, a code sample or an evidence inventory.
  const prose =
    text
      .replace(/```[\s\S]*?```/g, "")
      .split(/\n\s*\n/)
      .at(-1)
      ?.trim() ?? "";
  if (
    /^>|\?|\b(?:you|your|anton|approve|approval|permission|decision|sign[ -]?in|license|credential)\b/i.test(
      prose,
    )
  )
    return null;
  const plain = prose.replace(/[*_`]/g, "");
  const wait =
    /(?:^|[.!]\s+)(?:(?:blockers?|blocked)\s*:\s*)?(?:now\s+)?(?:waiting (?:on|for)|wait for|blocked (?:on|by))\s+(.+)/i.exec(
      plain,
    );
  if (!wait) return null;
  const dependency = wait[1]!;
  if (/^(?:the\s+)?(?:CI|checks?|builds?|tests?)(?:\b|$)/i.test(dependency))
    return "Waiting for CI";
  if (/^(?:a\s+|the\s+|fresh\s+)*(?:review|reviewer)(?:\b|$)/i.test(dependency))
    return "Waiting for review";
  if (
    /^(?:(?:the|a)\s+)?(?:PRs?|pull requests?)(?:\b|$)|^(?:the\s+)?merge\b|^#[0-9]+.*\bmerg/i.test(
      dependency,
    )
  )
    return "Waiting for PR merge";
  if (/^(?:the\s+|my\s+)?(?:subagents?|agents?|workers?)(?:\b|$)/i.test(dependency))
    return "Waiting for subagents";
  return null;
}
