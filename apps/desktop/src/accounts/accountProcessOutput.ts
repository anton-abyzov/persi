// @effect-diagnostics globalTimers:off globalDate:off -- Batches a child's error output outside any Effect fiber.
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeUtil from "node:util";

import { redactDiagnosticText } from "@specweave-studio/shared/crashReport";
import { RotatingFileSink } from "@specweave-studio/shared/logging";

export const ACCOUNT_OUTPUT_LIMITS = {
  /** One file, and two older ones beside it. */
  maxBytes: 1024 * 1024,
  maxFiles: 2,
  /** Writes are batched, so a noisy process never blocks the app's main thread. */
  flushMs: 250,
  /**
   * Kept in memory between flushes. An unfinished line this long is replaced by a mark
   * and the rest of it is hidden, since it can only be redacted whole.
   */
  pendingBytes: 256 * 1024,
  /** The end of the output that goes into the trace line of an unexpected exit. */
  tailChars: 2_048,
};

/** The redaction reads a bounded amount per call, and drops what is past it. */
const REDACT_CHUNK = 8_192;

// Any terminal sequence or control character: a colour change, a cursor move, an erase, a
// title, a carriage return inside the line. What follows one either continues the word
// before it, starts a new one or takes no column at all, so no single reading of such a
// line is safe to redact (a colour change between a label and a key leaves no word
// boundary; one inside a key must leave none). Such a line is hidden whole. Error output
// read through a pipe is rarely coloured, so little is lost.
// oxlint-disable-next-line no-control-regex -- Control characters are what is matched.
const CONTROLS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/u;
const CONTROL_BYTES = new RegExp(CONTROLS.source, "gu");
// Formatting must not turn an opening quote into an apostrophe or break a scheme.
// Only inspect this text for context. The original line and this version stay hidden.
const terminalSyntax = (line: string) =>
  NodeUtil.stripVTControlCharacters(line).replace(CONTROL_BYTES, "");
// The shared redactor reads up to eight blanks between an authorization scheme and its
// value; a logger that pads the scheme to a column writes more.
const PADDED_SCHEME = /\b(Bearer|Basic|token)\s+/giu;
const CONTROLS_HIDDEN = "[line with terminal control codes hidden]";

const QUOTE_HIDDEN = "[line with an unclosed quote hidden]";
const VALUE_HIDDEN = "[line after a field name hidden]";
// Include the names understood by redactDiagnosticText, even when the separator or
// value is on another line.
const SENSITIVE =
  /token|secret|password|passwd|api[_-]?key|credential|authorization|cookie|session/iu;
// A redraw can leave the scheme touching the previous word after control removal.
const SCHEME_END = /(?:bearer|basic|token)$/iu;
// A value that starts on the next line. The private name must sit right at the separator,
// so a path that ends in a backslash or a command that goes on stays readable.
const PRIVATE_NAME = `(?:${SENSITIVE.source})[\\w.-]*["']?`;
// A shell or properties line continued with a backslash: `token = \`, `API_KEY=abc\`.
const NAMED_CONTINUED = new RegExp(`${PRIVATE_NAME}\\s*[:=]\\s*\\S*\\\\$`, "iu");
const SCHEME_CONTINUED = /(?:bearer|basic|token)\s*\\$/iu;
// A YAML block scalar: `password: |`, `>-`, `|2+`, after a tag or an anchor (`!vault |`),
// before a comment, or alone on the line after the name. Only what YAML reads as a block
// header: `>32` is a comparison.
const BLOCK_MARKER = "[|>](?:[1-9][-+]?|[-+][1-9]?)?(?:\\s+#.*)?$";
const NAMED_BLOCK = new RegExp(`${PRIVATE_NAME}\\s*:\\s+(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "iu");
const BARE_BLOCK = new RegExp(`^(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "u");
// What is read of a line to know what the next ones are: its start, for the indent and a
// logger's label, and its end. A bounded read keeps a huge line cheap.
const HEAD_CHARS = 256;
const END_CHARS = 512;
// A logger can put its own label or time before every line of a block (`ERR password: |`,
// then `ERR value`). Such a block has no indent to end it: it ends at the next field, at a
// line without the label, or after this many lines.
const LABEL_CHARS = 96;
const LABELLED_BLOCK_LINES = 64;
// A list item or a complex key before the name is YAML, not a label.
const YAML_ITEM = /(?:[-?]\s+)+$/u;
const NEXT_FIELD = /^(?:[-?]\s+)*["']?[\w.-]+["']?\s*[:=](?:\s|$)/u;
// Times and counters differ from line to line; their shape does not.
const shape = (label: string) => label.replace(/\d/gu, "0");
const indentOf = (line: string) => line.length - line.trimStart().length;

/** What the lines so far mean for the next one. */
interface LineState {
  afterFieldName: boolean;
  /** The indent of the line that named the value still to come. */
  nameIndent: number | null;
  /** Inside a block value: lines indented deeper than this belong to it, else null. */
  blockIndent: number | null;
  /** The shape of the label before every line of the block, when a logger writes one. */
  blockLabel: string | null;
  /** After that label, lines indented deeper than this belong to the block. */
  blockLabelIndent: number;
  blockLinesLeft: number;
}

/** What one stream's lines so far mean for the next one. */
interface RedactState extends LineState {
  /** The state before a last line that had no newline yet: its end can change its meaning. */
  beforeOpenLine: LineState | null;
  quote: '"' | "'" | null;
  escaped: boolean;
}

const lineState = (state: LineState): LineState => ({
  afterFieldName: state.afterFieldName,
  nameIndent: state.nameIndent,
  blockIndent: state.blockIndent,
  blockLabel: state.blockLabel,
  blockLabelIndent: state.blockLabelIndent,
  blockLinesLeft: state.blockLinesLeft,
});

// The shared redactor unescapes quotes before matching values. An escaped delimiter
// could end a match too soon, even in a complete string. Hide the entire string instead.
function ambiguousQuotes(line: string, state: RedactState, discarded = false): boolean {
  let hide = state.quote !== null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state.escaped) {
      state.escaped = false;
      if (c === '"' || c === "'") hide = true;
    } else if (c === "\\") {
      state.escaped = true;
    } else if (state.quote !== null) {
      if (c === state.quote) state.quote = null;
    } else if (c === '"' || (c === "'" && (discarded || !/\w/u.test(line[i - 1] ?? "")))) {
      state.quote = c;
    }
  }
  return hide || state.quote !== null;
}

/** Whether a line that starts with `head` belongs to the block value an earlier line opened. */
function insideBlock(head: string, state: LineState): boolean {
  // Every more-indented line belongs to the block value, whatever it looks like.
  if (indentOf(head) > (state.blockIndent ?? 0)) return true;
  const label = state.blockLabel;
  if (label === null || state.blockLinesLeft <= 0) return false;
  if (shape(head.slice(0, label.length)) !== label) return false;
  const rest = head.slice(label.length);
  // `ERROR` is not the label `ERR`.
  if (state.blockLabelIndent > 0 && rest !== "" && !/^\s/u.test(rest)) return false;
  state.blockLinesLeft -= 1;
  if (rest.trim() === "") return true;
  const indent = indentOf(rest);
  if (indent !== state.blockLabelIndent) return indent > state.blockLabelIndent;
  return !NEXT_FIELD.test(rest.trimStart());
}

/**
 * What a finished line means for the next ones: a block value, or a value that goes on.
 * `head` and `tail` are its start and end without control codes; `whole` says that `tail`
 * is all of it.
 */
function observeEnd(
  head: string,
  tail: string,
  whole: boolean,
  valueOfName: boolean,
  state: LineState,
): void {
  const end = tail.trimEnd();
  const named = NAMED_BLOCK.exec(end);
  if (named !== null) {
    state.afterFieldName = false;
    state.blockIndent = indentOf(head);
    state.blockLabel = null;
    if (!whole) return;
    // The name can start before its private word (`db_password`), and in a quote.
    const name = /["']?[\w.-]*$/u.exec(end.slice(0, named.index));
    const before = end.slice(0, name?.index ?? named.index).replace(YAML_ITEM, "");
    const label = before.trimEnd();
    if (label.trim() === "" || label.length > LABEL_CHARS) return;
    state.blockLabel = shape(label);
    state.blockLabelIndent = before.length - label.length;
    state.blockLinesLeft = LABELLED_BLOCK_LINES;
  } else if (valueOfName && whole && BARE_BLOCK.test(end.trimStart())) {
    // The value is deeper than its name. Without the name's line, the marker's stands in.
    state.afterFieldName = false;
    state.blockIndent = state.nameIndent ?? Math.max(0, indentOf(head) - 1);
    state.blockLabel = null;
  } else if (
    NAMED_CONTINUED.test(end) ||
    SCHEME_CONTINUED.test(end) ||
    (valueOfName && end.endsWith("\\"))
  ) {
    // The value goes on, also from a line that was itself a continued value.
    state.afterFieldName = true;
  }
}

// Treat a leading separator as a continuation even when the name was on a discarded
// line. A standalone separator still needs a value. Never batch lines for redaction:
// a heading ending in "token:" can otherwise consume the next line's field name.
const redact = (text: string, homeDir: string | null, state: RedactState): string => {
  let out = "";
  let start = 0;
  while (start < text.length) {
    const lineEnd = text.indexOf("\n", start);
    const end = lineEnd === -1 ? text.length : lineEnd + 1;
    const newline = lineEnd === -1 ? "" : "\n";
    // A Windows line end is not a redraw.
    let lineStop = end - newline.length;
    if (newline !== "")
      while (lineStop > start && text.charCodeAt(lineStop - 1) === 13) lineStop -= 1;
    const line = text.slice(start, lineStop);
    start = end;
    state.beforeOpenLine = newline === "" ? lineState(state) : null;
    const trimmed = line.trim();
    if (trimmed === "") {
      out += newline;
      continue;
    }
    const controls = CONTROLS.test(line);
    const syntax = controls ? terminalSyntax(line) : line;
    const head = syntax.slice(0, HEAD_CHARS);
    if (state.blockIndent !== null) {
      if (insideBlock(head, state)) {
        state.afterFieldName = false;
        out += `${VALUE_HIDDEN}${newline}`;
        continue;
      }
      state.blockIndent = null;
      state.blockLabel = null;
    }
    const split = /^[:=]/u.test(trimmed);
    const valueOfName = state.afterFieldName || split;
    // A hidden line can itself introduce another value.
    if (controls) {
      const plain = syntax.trim();
      state.afterFieldName =
        /[:=]/u.test(line) || SCHEME_END.test(plain) || (valueOfName && plain === "");
    } else {
      state.afterFieldName =
        (/[:=]$/u.test(trimmed) &&
          (split || line.length >= REDACT_CHUNK || SENSITIVE.test(line))) ||
        SCHEME_END.test(trimmed);
    }
    // Read through control codes too: the line stays hidden, its meaning for the next ones not.
    observeEnd(head, syntax.slice(-END_CHARS), syntax.length <= END_CHARS, valueOfName, state);
    if (!valueOfName) state.nameIndent = state.afterFieldName ? indentOf(head) : null;
    const ambiguous = ambiguousQuotes(syntax, state);
    state.escaped = false;
    if (line.length >= REDACT_CHUNK) {
      out += `[line of ${line.length} characters hidden]\n`;
      continue;
    }
    if (controls) {
      out += `${CONTROLS_HIDDEN}${newline}`;
      continue;
    }
    const prepared = line.replace(PADDED_SCHEME, "$1 ");
    // Field matching reads up to eight spaces and 4,000 characters of a value.
    const exceedsFieldLimit =
      (prepared.length > 4_000 || /\s{9}[:=]|[:=]\s{9}/u.test(prepared)) &&
      (SENSITIVE.test(prepared) || /\b(?:bearer|basic)\s/iu.test(prepared));
    if (valueOfName || exceedsFieldLimit) out += `${VALUE_HIDDEN}${newline}`;
    else if (ambiguous) out += `${QUOTE_HIDDEN}${newline}`;
    else out += `${redactDiagnosticText(prepared, homeDir)}${newline}`;
  }
  return out;
};

/** One process's error output: its own unfinished line, decoder and end. */
export interface AccountProcessStream {
  readonly write: (chunk: Buffer | string) => void;
  /** Writes everything still held, an unfinished last line included (at exit). */
  readonly flush: () => void;
  /** The redacted end of what this process wrote; also writes what is still pending. */
  readonly tail: () => string;
  /** Writes what is held and takes nothing more: the process is gone. */
  readonly close: () => void;
}

export interface AccountProcessOutput extends Omit<AccountProcessStream, "close"> {
  /**
   * A line that marks a new process in the same file, and that process's own stream: what
   * an earlier process still writes or flushes late never joins this one's lines.
   */
  readonly started: (pid: number | null) => AccountProcessStream;
}

/**
 * The error output of one account's processes, redacted and capped on disk at
 * `filePath`. A restart appends to the same file.
 */
export function makeAccountProcessOutput(input: {
  readonly filePath: string;
  readonly homeDir: string | null;
  readonly now?: () => Date;
  readonly limits?: Partial<typeof ACCOUNT_OUTPUT_LIMITS>;
}): AccountProcessOutput {
  const limits = { ...ACCOUNT_OUTPUT_LIMITS, ...input.limits };
  const now = input.now ?? (() => new Date());
  let sink: RotatingFileSink | null = null;
  const writeChars = Math.max(1, Math.min(16_384, Math.floor(limits.maxBytes / 4)));
  const append = (text: string) => {
    try {
      sink ??= new RotatingFileSink({
        filePath: input.filePath,
        maxBytes: limits.maxBytes,
        maxFiles: limits.maxFiles,
      });
      // In pieces: the sink makes room before a write but never splits one, and markers
      // can make the text several times what was read.
      for (let at = 0; at < text.length; at += writeChars) {
        sink.write(text.slice(at, at + writeChars));
      }
    } catch {
      // No log folder: the output is dropped, the process goes on.
    }
  };
  const makeStream = (): AccountProcessStream => {
    // Whole characters across chunks, and an unfinished line kept for the next batch, so a
    // token split between two writes is redacted whole.
    let decoder = new NodeStringDecoder.StringDecoder("utf8");
    let pending: Array<string> = [];
    let pendingBytes = 0;
    let dropped = 0;
    let recent = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const redactState: RedactState = {
      afterFieldName: false,
      nameIndent: null,
      blockIndent: null,
      blockLabel: null,
      blockLabelIndent: 0,
      blockLinesLeft: 0,
      beforeOpenLine: null,
      quote: null,
      escaped: false,
    };
    // The rest of a line whose start was written apart from it (as a cut fragment, or by a
    // flush of the open stream) or dropped: it is hidden up to its newline, because
    // redacting it apart from its start could miss a token. Non-null while such a line is
    // open. Only its start and its end are kept, enough to know at its newline what it
    // means for the next lines, across arbitrary pipe boundaries.
    let cut: {
      head: string;
      tail: string;
      length: number;
      /** A part held control codes, or was dropped unread: the next line stays hidden. */
      unread: boolean;
      before: LineState;
    } | null = null;
    const keepCut = (part: string, before: LineState = lineState(redactState)) => {
      cut ??= { head: "", tail: "", length: 0, unread: false, before };
      if (cut.head.length < HEAD_CHARS) {
        cut.head = (cut.head + terminalSyntax(part.slice(0, 4 * HEAD_CHARS))).slice(0, HEAD_CHARS);
      }
      cut.tail = (cut.tail + part.slice(-2 * END_CHARS)).slice(-2 * END_CHARS);
      cut.length += part.length;
      cut.unread ||= CONTROLS.test(part);
    };
    const observeCut = (part: string) => {
      // Formatting itself can straddle a cut. A quote after a partial escape
      // sequence might open a value even if the previous character is a letter.
      ambiguousQuotes(terminalSyntax(part), redactState, true);
      keepCut(part);
    };
    // The discarded line is over: read as one line again, from the state before it.
    const endCut = () => {
      if (cut === null) return;
      const { head, length, unread, before } = cut;
      const tail = terminalSyntax(cut.tail).slice(-END_CHARS);
      cut = null;
      Object.assign(redactState, before);
      redactState.beforeOpenLine = null;
      redactState.escaped = false;
      if (head.trim() === "" && tail.trim() === "") return;
      if (redactState.blockIndent !== null) {
        if (insideBlock(head, redactState)) {
          redactState.afterFieldName = false;
          return;
        }
        redactState.blockIndent = null;
        redactState.blockLabel = null;
      }
      const end = tail.trimEnd();
      const valueOfName = before.afterFieldName || /^[:=]/u.test(head.trimStart());
      // Hidden unread, so the next line is not trusted either when this one was a value.
      redactState.afterFieldName =
        before.afterFieldName || unread || /[:=]$/u.test(end) || SCHEME_END.test(end);
      observeEnd(head, tail, length <= END_CHARS, valueOfName, redactState);
      if (!valueOfName) redactState.nameIndent = redactState.afterFieldName ? indentOf(head) : null;
    };

    // "lines" keeps an unfinished last line back with no timer, until its newline;
    // "cut" replaces it with a mark (it reached the memory limit); "all" also ends the
    // decoder (exit).
    const flush = (mode: "lines" | "cut" | "all") => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (mode === "all") {
        const rest = decoder.end();
        decoder = new NodeStringDecoder.StringDecoder("utf8");
        if (rest !== "") pending.push(rest);
      }
      let raw = pending.join("");
      pending = [];
      pendingBytes = 0;
      if (cut !== null) {
        const lineEnd = raw.indexOf("\n");
        observeCut(lineEnd === -1 ? raw : raw.slice(0, lineEnd));
        // A flush on an open stream does not end the discarded line.
        if (lineEnd !== -1) endCut();
        raw = lineEnd === -1 ? "" : raw.slice(lineEnd + 1);
      }
      let fragment = "";
      if (mode !== "all") {
        const lineEnd = raw.lastIndexOf("\n");
        fragment = raw.slice(lineEnd + 1);
        raw = raw.slice(0, lineEnd + 1);
        if (mode === "lines" && fragment !== "") {
          // Held without a timer: a deadline would have to write it apart from its end.
          pending = [fragment];
          pendingBytes = fragment.length;
          fragment = "";
        }
      }
      let text = redact(raw, input.homeDir, redactState);
      if (redactState.beforeOpenLine !== null) {
        // The last line was written without its end. What still comes of it is hidden,
        // and its newline reads the line as a whole.
        keepCut(raw.slice(raw.lastIndexOf("\n") + 1), redactState.beforeOpenLine);
        redactState.beforeOpenLine = null;
      }
      if (fragment !== "") {
        // Nothing of a cut line is written: a quoted value cut before its closing quote
        // would be redacted as one word and the rest of it shown.
        text += "[line cut]\n";
        observeCut(fragment);
      }
      if (dropped > 0) text += `\n[${dropped} bytes dropped]\n`;
      dropped = 0;
      if (text === "") return;
      // The file is shared with the account's next process: an unfinished last line ends
      // here, so the next mark or line never continues it.
      if (!text.endsWith("\n")) text += "\n";
      recent = (recent + text).slice(-limits.tailChars);
      append(text);
    };
    // A chunk too large to keep. Nothing of it is written, but its lines still decide
    // what the lines after it are: the end of it is read, the rest only for its quotes.
    const drop = (text: string) => {
      dropped += text.length;
      const firstEnd = text.indexOf("\n");
      if (firstEnd === -1) {
        observeCut(text);
        if (cut !== null) cut.unread = true;
        return;
      }
      // Its first line ends the line that was open, if one was.
      let readFrom = 0;
      if (cut !== null) {
        observeCut(text.slice(0, firstEnd));
        endCut();
        readFrom = firstEnd + 1;
      }
      const lastStart = text.lastIndexOf("\n") + 1;
      // Its last whole line, when that is too long to read: only its start and end are.
      const longFrom = Math.max(readFrom, text.lastIndexOf("\n", lastStart - 2) + 1);
      const readTo = lastStart - longFrom > REDACT_CHUNK ? longFrom : lastStart;
      if (readTo - readFrom > REDACT_CHUNK) {
        const from = text.indexOf("\n", readTo - REDACT_CHUNK) + 1;
        // Read for its quotes alone, without keeping it or passing it to the redactor.
        ambiguousQuotes(terminalSyntax(text.slice(readFrom, from)), redactState, true);
        Object.assign(redactState, {
          afterFieldName: true,
          nameIndent: null,
          blockIndent: null,
          blockLabel: null,
        });
        readFrom = from;
      }
      redact(text.slice(readFrom, readTo), input.homeDir, redactState);
      redactState.beforeOpenLine = null;
      if (readTo < lastStart) {
        observeCut(text.slice(readTo, lastStart - 1));
        endCut();
      }
      if (lastStart < text.length) {
        observeCut(text.slice(lastStart));
        if (cut !== null) cut.unread = true;
      } else if (redactState.blockIndent === null) {
        // Unread lines came before: the next line is not trusted.
        redactState.afterFieldName = true;
      }
    };
    return {
      write: (chunk) => {
        if (closed) return;
        const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
        // Whole lines go out first, so only a line that itself outgrew the limit is cut.
        if (pendingBytes + text.length > limits.pendingBytes) flush("lines");
        if (pendingBytes + text.length > limits.pendingBytes) flush("cut");
        if (text.length > limits.pendingBytes) {
          drop(text);
        } else {
          pending.push(text);
          pendingBytes += text.length;
        }
        if (timer === null) {
          timer = setTimeout(() => flush("lines"), limits.flushMs);
          timer.unref?.();
        }
      },
      flush: () => flush("all"),
      tail: () => {
        flush("all");
        return recent.trim();
      },
      close: () => {
        flush("all");
        closed = true;
      },
    };
  };
  let current: AccountProcessStream | null = null;
  const stream = () => (current ??= makeStream());
  return {
    started: (pid) => {
      // The earlier process keeps its own stream until its exit closes it: flushing it
      // here would write its unfinished line apart from the end still to come.
      current = makeStream();
      append(`--- start pid=${pid ?? "none"} ${now().toISOString()}\n`);
      return current;
    },
    write: (chunk) => stream().write(chunk),
    flush: () => stream().flush(),
    tail: () => stream().tail(),
  };
}
