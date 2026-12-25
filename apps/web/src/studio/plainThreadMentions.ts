/**
 * Coordinators are told to name threads with the `threadLink` a tool returned,
 * and sometimes write the bare title instead ("Sent to the Release Chrome
 * extension worker."). This links those plain mentions to the thread, so a
 * message that names one of the project's threads always opens it.
 *
 * Only prose is touched: code, existing links, autolinks, HTML and URLs are left
 * as written. To avoid linking ordinary words, a title matches only when
 *
 * - it is unique among the project's live threads (case-insensitively),
 * - it is not a default title such as "New thread",
 * - it has two or more words and is written in the thread's exact case, or
 * - any title, in any case, is quoted or followed by "worker", "thread",
 *   "task" or "subagent" ("the auth worker", `"Docs"`).
 */
import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import { formatStudioThreadHref, studioThreadLinkLabel } from "./studioThreadLinks";

type MentionThread = Pick<EnvironmentThreadShell, "id" | "title"> &
  Partial<Pick<EnvironmentThreadShell, "deletedAt">>;

const DEFAULT_TITLES = new Set(["new thread", "thread", "worker", "untitled"]);
const MIN_TITLE_LENGTH = 3;
const MAX_TITLE_LENGTH = 120;

/**
 * Spans that are not prose, matched in this order at each position: fenced code,
 * inline code, an inline link or image, a reference link, an autolink or HTML
 * tag, and a bare URL.
 */
const PROTECTED =
  /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)|(`+)[\s\S]*?\3|!?\[[^\]\n]*\]\([^)\n]*\)|!?\[[^\]\n]*\]\[[^\]\n]*\]|<[^>\n]+>|\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]]+/gi;

/** A letter, digit or joiner on either side means the title is part of a longer word. */
const WORD_CHAR = /[\p{L}\p{N}_\-/@.]/u;
const CUE_AFTER = /^[*_"'”’)]*\s+(?:workers?|threads?|tasks?|subagents?)\b/iu;
const QUOTE_PAIRS: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’", "«": "»" };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Candidate {
  readonly id: string;
  readonly title: string;
  readonly multiWord: boolean;
}

/** What a message's prose is matched against: built once per thread list. */
interface MentionIndex {
  /** Linkable threads by lowercase title; a title two live threads share is absent. */
  readonly byTitle: ReadonlyMap<string, Candidate>;
  /** Every linkable title, longest first; null when there is none. */
  readonly pattern: RegExp | null;
}

const NO_THREADS: ReadonlySet<string> = new Set();
const indexes = new WeakMap<readonly MentionThread[], MentionIndex>();

function buildMentionIndex(
  threads: readonly MentionThread[],
  exclude: ReadonlySet<string>,
): MentionIndex {
  // null: two live threads share the title, so it links to neither.
  const byKey = new Map<string, Candidate | null>();
  for (const thread of threads) {
    if (thread.deletedAt) continue;
    const title = studioThreadLinkLabel(thread.title, "");
    if (title.length < MIN_TITLE_LENGTH || title.length > MAX_TITLE_LENGTH) continue;
    const key = title.toLowerCase();
    if (DEFAULT_TITLES.has(key)) continue;
    byKey.set(key, byKey.has(key) ? null : { id: thread.id, title, multiWord: /\s/.test(title) });
  }
  const byTitle = new Map<string, Candidate>();
  for (const [key, candidate] of byKey)
    if (candidate !== null && !exclude.has(candidate.id)) byTitle.set(key, candidate);
  if (byTitle.size === 0) return { byTitle, pattern: null };
  // Longest first, so "Release Chrome extension" wins over "Chrome extension".
  const titles = [...byTitle.values()].sort((a, b) => b.title.length - a.title.length);
  return {
    byTitle,
    pattern: new RegExp(titles.map((c) => escapeRegExp(c.title)).join("|"), "giu"),
  };
}

function mentionIndex(threads: readonly MentionThread[]): MentionIndex {
  let index = indexes.get(threads);
  if (index === undefined) indexes.set(threads, (index = buildMentionIndex(threads, NO_THREADS)));
  return index;
}

function cued(text: string, start: number, end: number): boolean {
  if (CUE_AFTER.test(text.slice(end))) return true;
  const open = text[start - 1];
  const close = open === undefined ? undefined : QUOTE_PAIRS[open];
  return close !== undefined && text[end] === close;
}

function linkProse(
  prose: string,
  byTitle: ReadonlyMap<string, Candidate>,
  pattern: RegExp,
): string {
  return prose.replace(pattern, (match: string, offset: number) => {
    const before = prose[offset - 1];
    const after = prose[offset + match.length];
    if (before !== undefined && WORD_CHAR.test(before)) return match;
    // A sentence's full stop may follow the title; a dotted name may not.
    if (after !== undefined && WORD_CHAR.test(after)) {
      const next = prose[offset + match.length + 1];
      if (!(after === "." && (next === undefined || /\s/.test(next)))) return match;
    }
    const thread = byTitle.get(match.toLowerCase());
    if (!thread) return match;
    const exact = match === thread.title;
    if (!(exact && thread.multiWord) && !cued(prose, offset, offset + match.length)) return match;
    return `[${match}](${formatStudioThreadHref(thread.id)})`;
  });
}

/**
 * The threads a thread's messages may name by title: the other live threads of
 * its project. None for a thread outside a project.
 */
export function projectMentionThreads<
  Thread extends MentionThread & { readonly projectId: string | null },
>(threads: readonly Thread[], projectId: string | null, selfId: string | null): Thread[] {
  if (projectId === null) return [];
  return threads.filter(
    (thread) => thread.projectId === projectId && thread.id !== selfId && !thread.deletedAt,
  );
}

/**
 * `text` with every plain mention of one of `threads` by its title turned into a
 * `studio://thread/` link. `exclude` holds threads never to link, such as the
 * coordinator whose page is already open.
 */
export function linkPlainThreadMentions(
  text: string,
  threads: readonly MentionThread[],
  exclude: ReadonlySet<string> = NO_THREADS,
): string {
  if (text.length === 0) return text;
  const { byTitle, pattern } =
    exclude.size === 0 ? mentionIndex(threads) : buildMentionIndex(threads, exclude);
  if (pattern === null) return text;
  let result = "";
  let last = 0;
  for (const span of text.matchAll(PROTECTED)) {
    // A fence's leading newline is prose; keep it outside the protected span.
    const lead = span[1] ?? "";
    const start = span.index + lead.length;
    result +=
      linkProse(text.slice(last, start), byTitle, pattern) +
      text.slice(start, span.index + span[0].length);
    last = span.index + span[0].length;
  }
  return result + linkProse(text.slice(last), byTitle, pattern);
}
