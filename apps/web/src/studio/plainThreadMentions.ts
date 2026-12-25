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

interface Candidate {
  readonly id: string;
  readonly title: string;
  readonly folded: string;
  readonly multiWord: boolean;
}

/** Linkable titles by how they start, longest first: built once per thread list. */
type MentionIndex = ReadonlyMap<number, readonly Candidate[]>;

const NO_THREADS: ReadonlySet<string> = new Set();
const indexes = new WeakMap<readonly MentionThread[], MentionIndex>();

/**
 * Lower case, letter for letter, so that a position in it is one in the text. Only
 * "İ" would grow, and only "Σ" depends on what follows it.
 */
const fold = (text: string) =>
  text
    .split("İ")
    .map((part) => part.toLowerCase())
    .join("İ")
    .replaceAll("ς", "σ");

/** A number for the three letters at `at`. Others may share it: compare the title too. */
const startKey = (folded: string, at: number) =>
  (folded.charCodeAt(at) * 31 + folded.charCodeAt(at + 1)) * 31 + folded.charCodeAt(at + 2);

function buildMentionIndex(threads: readonly MentionThread[]): MentionIndex {
  // null: two live threads share the title, so it links to neither.
  const byTitle = new Map<string, Candidate | null>();
  for (const thread of threads) {
    if (thread.deletedAt) continue;
    const title = studioThreadLinkLabel(thread.title, "");
    if (title.length < MIN_TITLE_LENGTH || title.length > MAX_TITLE_LENGTH) continue;
    const folded = fold(title);
    if (DEFAULT_TITLES.has(folded)) continue;
    byTitle.set(
      folded,
      byTitle.has(folded) ? null : { id: thread.id, title, folded, multiWord: /\s/.test(title) },
    );
  }
  // Longest first, so "Release Chrome extension" wins over "Chrome extension".
  const linkable = [...byTitle.values()]
    .filter((candidate) => candidate !== null)
    .sort((a, b) => b.title.length - a.title.length);
  const index = new Map<number, Candidate[]>();
  for (const candidate of linkable) {
    const key = startKey(candidate.folded, 0);
    const sharing = index.get(key);
    if (sharing) sharing.push(candidate);
    else index.set(key, [candidate]);
  }
  return index;
}

function mentionIndex(threads: readonly MentionThread[]): MentionIndex {
  let index = indexes.get(threads);
  if (index === undefined) indexes.set(threads, (index = buildMentionIndex(threads)));
  return index;
}

function cued(text: string, start: number, end: number): boolean {
  if (CUE_AFTER.test(text.slice(end))) return true;
  const open = text[start - 1];
  const close = open === undefined ? undefined : QUOTE_PAIRS[open];
  return close !== undefined && text[end] === close;
}

/** Whether the title found at `start` is meant as the thread's name. */
function isMention(prose: string, start: number, end: number, thread: Candidate): boolean {
  const after = prose[end];
  // A sentence's full stop may follow the title; a dotted name may not.
  if (after !== undefined && WORD_CHAR.test(after)) {
    const next = prose[end + 1];
    if (!(after === "." && (next === undefined || /\s/.test(next)))) return false;
  }
  const exact = thread.multiWord && prose.slice(start, end) === thread.title;
  return exact || cued(prose, start, end);
}

function linkProse(prose: string, index: MentionIndex, exclude: ReadonlySet<string>): string {
  const folded = fold(prose);
  let result = "";
  let last = 0;
  for (let at = 0; at + MIN_TITLE_LENGTH <= folded.length; at += 1) {
    const sharing = index.get(startKey(folded, at));
    // Few places get this far. One inside a word names no thread.
    if (sharing === undefined || (at > 0 && WORD_CHAR.test(prose[at - 1]!))) continue;
    const thread = sharing.find(
      (candidate) => folded.startsWith(candidate.folded, at) && !exclude.has(candidate.id),
    );
    if (thread === undefined) continue;
    const end = at + thread.title.length;
    if (isMention(prose, at, end, thread)) {
      result += `${prose.slice(last, at)}[${prose.slice(at, end)}](${formatStudioThreadHref(thread.id)})`;
      last = end;
    }
    at = end - 1;
  }
  return result + prose.slice(last);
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
  const index = mentionIndex(threads);
  if (index.size === 0) return text;
  let result = "";
  let last = 0;
  for (const span of text.matchAll(PROTECTED)) {
    // A fence's leading newline is prose; keep it outside the protected span.
    const lead = span[1] ?? "";
    const start = span.index + lead.length;
    result +=
      linkProse(text.slice(last, start), index, exclude) +
      text.slice(start, span.index + span[0].length);
    last = span.index + span[0].length;
  }
  return result + linkProse(text.slice(last), index, exclude);
}
