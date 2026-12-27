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
// With a blank before the backslash (`token = abc \`). A command's flag reads the same
// (`--session=abc \`), and what follows that is the command, so the name must not be one.
// A quoted header in a command (`-H "X-API-Key: abc" \`) ends at its quote.
const NAMED_CONTINUED_APART = new RegExp(`${PRIVATE_NAME}\\s*[:=]\\s*[^\\s"']+\\s+\\\\$`, "iu");
// Not the last folder of a path (`C:\app\token\`, `C:\app\auth-token\`), but a flag
// (`--token \`); and not a quoted header in a command.
const SCHEME_CONTINUED =
  /(?<![\\/\w.-])(?:bearer|basic|token)\s*\\$|(?<=^|\s)--?(?:bearer|basic|token)\s+\\$|(?<![-\w.])(?:bearer|basic|token)\s+[^\s"']+\s*\\$/iu;
// The same for a line longer than what is read of its end: the name or scheme at its
// start, with one value that runs to the backslash at its end.
const LONG_NAMED = new RegExp(`${PRIVATE_NAME}\\s*[:=]\\s*\\S*$`, "iu");
const LONG_SCHEME = /(?<![-\w.])(?:bearer|basic|token)\s+\S*$/iu;
const LONG_VALUE_END = /^[^\s"']*\s*\\$/u;
// A YAML block scalar: `password: |`, `>-`, `|2+`, after a tag or an anchor (`!vault |`),
// before a comment, or alone on the line after the name. Only what YAML reads as a block
// header: `>32` is a comparison.
const BLOCK_MARKER = "[|>](?:[1-9][-+]?|[-+][1-9]?)?(?:\\s+#.*)?$";
const NAMED_BLOCK = new RegExp(`${PRIVATE_NAME}\\s*:\\s+(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "iu");
const BARE_BLOCK = new RegExp(`^(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "u");
// What is read of a line to know what the next ones are: its start, for the indent and a
// logger's label, and its end. A bounded read keeps a huge line cheap. A block marker is
// the last thing on its line; a name whose value goes on can be a long value back (a
// wrapped key or signed token), so that is read further.
const HEAD_CHARS = 256;
const END_CHARS = 512;
const REACH_CHARS = REDACT_CHUNK;
// What is kept of a line that is not written, as it came, to read that start and end from.
const HEAD_RAW_CHARS = 1_024;
const RAW_CHARS = REACH_CHARS;
// A logger can put its own label or time before every line of a block (`ERR password: |`,
// then `ERR value`). Such a block has no indent to end it: it ends at the next field, at a
// line without the label, or after this many lines.
const LABEL_CHARS = 96;
const LABELLED_BLOCK_LINES = 64;
// A list item or a complex key before the name is YAML, not a label.
const YAML_ITEM = /(?:[-?]\s+)+$/u;
// A value can end in `=` (base64), so a name before `=` needs something after it.
const NEXT_FIELD = /^(?:[-?]\s+)*["']?[\w.-]+["']?\s*(?::(?:\s|$)|=\s)/u;
// Times and counters differ from line to line; their shape does not.
const shape = (label: string) => label.replace(/\d/gu, "0");
const indentOf = (line: string) => line.length - line.trimStart().length;
// A Windows line end is not a redraw: where the line stops before its carriage returns.
const beforeReturns = (text: string, from: number, to: number) => {
  let stop = to;
  while (stop > from && text.charCodeAt(stop - 1) === 13) stop -= 1;
  return stop;
};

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

/** An open quoted value, which can span lines. */
interface QuoteState {
  quote: '"' | "'" | null;
  escaped: boolean;
}

/** What one stream's lines so far mean for the next one. */
interface RedactState extends LineState, QuoteState {
  /** The state before a last line that had no newline yet: its end can change its meaning. */
  beforeOpenLine: (LineState & QuoteState) | null;
}

/** A line that is not written: its start and end without control codes. */
interface UnwrittenLine {
  readonly head: string;
  /** Its end, as far back as is read. */
  readonly reach: string;
  /** All of it, when it is no longer than that: as it came, and without control codes. */
  readonly whole: { readonly raw: string; readonly syntax: string } | null;
  /** Not all of it was read: the next line is not trusted. */
  readonly unread: boolean;
}

const lineState = (state: LineState & QuoteState): LineState & QuoteState => ({
  quote: state.quote,
  escaped: state.escaped,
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

/** Whether a line names a value that the next line holds, by the name or scheme it ends in. */
function namesNextLine(line: string, syntax: string, valueOfName: boolean): boolean {
  const plain = syntax.trim();
  // A hidden line can itself introduce another value.
  if (CONTROLS.test(line)) {
    return /[:=]/u.test(line) || SCHEME_END.test(plain) || (valueOfName && plain === "");
  }
  const named = /^[:=]/u.test(plain) || line.length >= REDACT_CHUNK || SENSITIVE.test(line);
  return (/[:=]$/u.test(plain) && named) || SCHEME_END.test(plain);
}

/**
 * What a finished line means for the next ones: a block value, or a value that goes on.
 * `head` and `reach` are its start and end without control codes, `length` how long all of
 * it is. Inside a quoted value nothing opens a block: its closing quote would be lost.
 */
function observeEnd(
  head: string,
  reach: string,
  length: number,
  valueOfName: boolean,
  quoted: boolean,
  state: LineState,
): void {
  const far = reach.trimEnd();
  const end = far.slice(-END_CHARS);
  const whole = length <= END_CHARS;
  const named = quoted ? null : NAMED_BLOCK.exec(end);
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
  } else if (!quoted && valueOfName && whole && BARE_BLOCK.test(end.trimStart())) {
    // The value is deeper than its name. Without the name's line, the marker's stands in.
    state.afterFieldName = false;
    state.blockIndent = state.nameIndent ?? Math.max(0, indentOf(head) - 1);
    state.blockLabel = null;
  } else if (
    far.endsWith("\\") &&
    (valueOfName ||
      NAMED_CONTINUED.test(far) ||
      SCHEME_CONTINUED.test(far) ||
      namedApart(far) ||
      (length > reach.length && longContinued(head, far)))
  ) {
    // The value goes on, also from a line that was itself a continued value.
    state.afterFieldName = true;
  }
}

function namedApart(end: string): boolean {
  const named = NAMED_CONTINUED_APART.exec(end);
  if (named === null) return false;
  const name = /[\w.-]*$/u.exec(end.slice(0, named.index));
  return end[name?.index ?? named.index] !== "-";
}

function longContinued(head: string, end: string): boolean {
  if (!LONG_VALUE_END.test(end)) return false;
  if (LONG_SCHEME.test(head)) return true;
  const named = LONG_NAMED.exec(head);
  if (named === null) return false;
  // A flag's value with a blank before the backslash: the command goes on.
  const name = /[\w.-]*$/u.exec(head.slice(0, named.index));
  return !/\s\\$/u.test(end) || head[name?.index ?? named.index] !== "-";
}

/**
 * Reads a line that is not written, for what it means for the next ones. Returns whether
 * it was a line of its own: a blank line or a line of a block value has no quotes to read.
 * `readQuotes` reads the line's quotes, before its end is: a quote it leaves open keeps a
 * block from opening, and one it closes does not.
 */
function readUnwritten(
  line: UnwrittenLine,
  state: LineState & QuoteState,
  readQuotes: () => void,
): boolean {
  const blankHead = line.head.trim() === "";
  if (blankHead && line.reach.trim() === "") return false;
  if (state.blockIndent !== null) {
    // A start of only blanks or control codes is deeper than any name.
    if (blankHead || insideBlock(line.head, state)) {
      state.afterFieldName = false;
      return false;
    }
    state.blockIndent = null;
    state.blockLabel = null;
  }
  const end = line.reach.trimEnd();
  const valueOfName = state.afterFieldName || /^[:=]/u.test(line.head.trimStart());
  state.afterFieldName =
    line.whole !== null && !line.unread
      ? namesNextLine(line.whole.raw, line.whole.syntax, valueOfName)
      : state.afterFieldName || line.unread || /[:=]$/u.test(end) || SCHEME_END.test(end);
  readQuotes();
  const length = line.whole === null ? Infinity : line.whole.syntax.length;
  observeEnd(line.head, line.reach, length, valueOfName, state.quote !== null, state);
  if (!valueOfName) state.nameIndent = state.afterFieldName ? indentOf(line.head) : null;
  return true;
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
    const lineStop = newline === "" ? end : beforeReturns(text, start, end - newline.length);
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
      // A line of only control codes is a blank line of the block. A line without its
      // newline yet stays hidden with it: its end decides, when it comes.
      if (newline === "" || syntax.trim() === "" || insideBlock(head, state)) {
        // Its quotes are still read, in case its end shows a line of its own.
        if (newline === "") ambiguousQuotes(syntax, state);
        state.afterFieldName = false;
        out += `${VALUE_HIDDEN}${newline}`;
        continue;
      }
      state.blockIndent = null;
      state.blockLabel = null;
    }
    const split = /^[:=]/u.test(trimmed);
    const valueOfName = state.afterFieldName || split;
    state.afterFieldName = namesNextLine(line, syntax, valueOfName);
    // Its quotes first: one it leaves open keeps a block from opening.
    const ambiguous = ambiguousQuotes(syntax, state);
    // An escape at the end of a line without its newline yet still holds for what comes.
    if (newline !== "") state.escaped = false;
    // Read through control codes too: the line stays hidden, its meaning for the next ones not.
    observeEnd(
      head,
      syntax.slice(-REACH_CHARS),
      syntax.length,
      valueOfName,
      state.quote !== null,
      state,
    );
    if (!valueOfName) state.nameIndent = state.afterFieldName ? indentOf(head) : null;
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
      /** As it came: control codes can straddle two parts. */
      head: string;
      tail: string;
      length: number;
      controls: boolean;
      /** A part was dropped unread. */
      dropped: boolean;
      /** A carriage return ended the last part: a line end, unless more of the line comes. */
      carriageReturn: boolean;
      before: LineState & QuoteState;
    } | null = null;
    const keepCut = (part: string, before = lineState(redactState)) => {
      cut ??= {
        head: "",
        tail: "",
        length: 0,
        controls: false,
        dropped: false,
        carriageReturn: false,
        before,
      };
      if (part === "") return;
      if (cut.head.length < HEAD_RAW_CHARS) {
        cut.head += part.slice(0, HEAD_RAW_CHARS - cut.head.length);
      }
      cut.tail = (cut.tail + part.slice(-RAW_CHARS)).slice(-RAW_CHARS);
      cut.length += part.length;
      const stop = beforeReturns(part, 0, part.length);
      cut.controls ||= cut.carriageReturn || CONTROLS.test(part.slice(0, stop));
      cut.carriageReturn = stop < part.length;
    };
    const observeCut = (part: string) => {
      keepCut("");
      // Formatting itself can straddle a cut. A quote after a partial escape
      // sequence might open a value even if the previous character is a letter.
      ambiguousQuotes(terminalSyntax(part), redactState, true);
      keepCut(part);
    };
    // The discarded line is over: read as one line again, from the state before it.
    const endCut = () => {
      if (cut === null) return;
      const { before } = cut;
      const raw = cut.tail.slice(0, beforeReturns(cut.tail, 0, cut.tail.length));
      const syntax = terminalSyntax(raw);
      const line: UnwrittenLine = {
        head: terminalSyntax(cut.head).slice(0, HEAD_CHARS),
        reach: syntax,
        whole: cut.length <= RAW_CHARS ? { raw, syntax } : null,
        unread: cut.dropped || (cut.controls && cut.length > RAW_CHARS),
      };
      cut = null;
      const { quote } = redactState;
      Object.assign(redactState, before, { quote, escaped: false, beforeOpenLine: null });
      const own = readUnwritten(line, redactState, () => {
        // Its parts were read for quotes apart, some not at all (a part of what looked
        // like a block value). All of it is here: read it once, as a whole.
        if (line.whole === null) return;
        redactState.quote = before.quote;
        redactState.escaped = before.escaped;
        ambiguousQuotes(line.whole.syntax, redactState);
      });
      // A line of a block value holds any text: its quotes open and close nothing.
      if (!own) redactState.quote = before.quote;
      redactState.escaped = false;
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
        cut = null;
        keepCut("", redactState.beforeOpenLine);
        keepCut(raw.slice(raw.lastIndexOf("\n") + 1));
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
    // One whole line of a dropped chunk, from `from` to `stop`.
    const readDropped = (text: string, from: number, stop: number) => {
      if (stop - from <= RAW_CHARS) {
        const raw = text.slice(from, stop);
        const syntax = CONTROLS.test(raw) ? terminalSyntax(raw) : raw;
        const line: UnwrittenLine = {
          head: syntax.slice(0, HEAD_CHARS),
          reach: syntax,
          whole: { raw, syntax },
          unread: false,
        };
        readUnwritten(line, redactState, () => ambiguousQuotes(syntax, redactState, true));
        return;
      }
      const line: UnwrittenLine = {
        head: terminalSyntax(text.slice(from, from + HEAD_RAW_CHARS)).slice(0, HEAD_CHARS),
        reach: terminalSyntax(text.slice(stop - RAW_CHARS, stop)),
        whole: null,
        unread: true,
      };
      readUnwritten(line, redactState, () => {
        ambiguousQuotes(terminalSyntax(text.slice(from, stop)), redactState, true);
      });
    };
    // A chunk too large to keep. Nothing of it is written, but each of its lines is still
    // read, by its start and its end, for what the lines after it are.
    const drop = (text: string) => {
      dropped += text.length;
      let from = 0;
      if (cut !== null) {
        // Its first line ends the line that was open.
        const lineEnd = text.indexOf("\n");
        observeCut(lineEnd === -1 ? text : text.slice(0, lineEnd));
        cut.dropped = true;
        if (lineEnd === -1) return;
        endCut();
        from = lineEnd + 1;
      }
      for (let lineEnd = text.indexOf("\n", from); lineEnd !== -1;) {
        const stop = beforeReturns(text, from, lineEnd);
        if (stop > from) readDropped(text, from, stop);
        redactState.escaped = false;
        from = lineEnd + 1;
        lineEnd = text.indexOf("\n", from);
      }
      if (from < text.length) {
        observeCut(text.slice(from));
        if (cut !== null) cut.dropped = true;
      } else if (redactState.blockIndent === null) {
        // Nothing of it was redacted: the next line is not trusted.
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
