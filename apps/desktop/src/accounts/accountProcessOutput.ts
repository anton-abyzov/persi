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
const VALUE_CONTINUED = /\S\\$/u;
// A YAML block scalar: `password: |`, `>-`, `|2+`, after a tag or an anchor (`!vault |`),
// before a comment, or alone on the line after the name.
const BLOCK_MARKER = "[|>][-+0-9]{0,2}(?:\\s+#.*)?$";
const NAMED_BLOCK = new RegExp(`${PRIVATE_NAME}\\s*:\\s+(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "iu");
const BARE_BLOCK = new RegExp(`^(?:[!&]\\S+\\s+)*${BLOCK_MARKER}`, "u");

/** What one stream's lines so far mean for the next one. */
interface RedactState {
  afterFieldName: boolean;
  /** Inside a block value: lines indented deeper than this belong to it, else null. */
  blockIndent: number | null;
  quote: '"' | "'" | null;
  escaped: boolean;
}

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

// Treat a leading separator as a continuation even when the name was on a discarded
// line. A standalone separator still needs a value. Never batch lines for redaction:
// a heading ending in "token:" can otherwise consume the next line's field name.
const redact = (input: string, homeDir: string | null, state: RedactState): string => {
  // A Windows line end is not a redraw.
  const text = input.replace(/\r+\n/gu, "\n");
  let out = "";
  let start = 0;
  while (start < text.length) {
    const lineEnd = text.indexOf("\n", start);
    const end = lineEnd === -1 ? text.length : lineEnd + 1;
    const newline = lineEnd === -1 ? "" : "\n";
    const line = text.slice(start, end - newline.length);
    start = end;
    const trimmed = line.trim();
    if (trimmed === "") {
      out += newline;
      continue;
    }
    if (state.blockIndent !== null) {
      // Every more-indented line belongs to the block value, whatever it looks like.
      if (line.length - line.trimStart().length > state.blockIndent) {
        state.afterFieldName = false;
        out += `${VALUE_HIDDEN}${newline}`;
        continue;
      }
      state.blockIndent = null;
    }
    const controls = CONTROLS.test(line);
    const split = /^[:=]/u.test(trimmed);
    const valueOfName = state.afterFieldName || split;
    const syntax = controls ? terminalSyntax(line) : line;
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
    // The end of the line decides, and a bounded read keeps a huge line cheap.
    const whole = syntax.trim();
    const read = whole.slice(-512);
    const indent = syntax.length - syntax.trimStart().length;
    if (NAMED_BLOCK.test(read)) {
      state.afterFieldName = false;
      state.blockIndent = indent;
    } else if (valueOfName && whole.length <= 512 && BARE_BLOCK.test(whole)) {
      // The marker is deeper than its name; the value is at least as deep as the marker.
      state.afterFieldName = false;
      state.blockIndent = Math.max(0, indent - 1);
    } else if (NAMED_CONTINUED.test(read) || (valueOfName && VALUE_CONTINUED.test(read))) {
      // The value goes on, also from a line that was itself a continued value.
      state.afterFieldName = true;
    }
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
      blockIndent: null,
      quote: null,
      escaped: false,
    };
    // The rest of a line whose start was written as a cut fragment or dropped: it is hidden
    // up to its newline, because redacting it apart from its start could miss a token.
    // A non-null suffix means we are discarding the rest of a line. Keep just enough
    // to recognize a trailing separator or "Bearer" across arbitrary pipe boundaries.
    let cutSuffix: string | null = null;
    const observeCut = (part: string) => {
      // Formatting itself can straddle a cut. A quote after a partial escape
      // sequence might open a value even if the previous character is a letter.
      ambiguousQuotes(terminalSyntax(part), redactState, true);
      redactState.afterFieldName ||= CONTROLS.test(part);
      cutSuffix = ((cutSuffix ?? "") + part).trimEnd().slice(-8);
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
      if (cutSuffix !== null) {
        const lineEnd = raw.indexOf("\n");
        observeCut(lineEnd === -1 ? raw : raw.slice(0, lineEnd));
        // A flush on an open stream does not end the discarded line.
        if (lineEnd !== -1) {
          redactState.afterFieldName ||= /[:=]$/u.test(cutSuffix) || SCHEME_END.test(cutSuffix);
          redactState.escaped = false;
          cutSuffix = null;
        }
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
    return {
      write: (chunk) => {
        if (closed) return;
        const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
        // Whole lines go out first, so only a line that itself outgrew the limit is cut.
        if (pendingBytes + text.length > limits.pendingBytes) flush("lines");
        if (pendingBytes + text.length > limits.pendingBytes) flush("cut");
        if (text.length > limits.pendingBytes) {
          dropped += text.length;
          // A dropped chunk can open or close a multi-line quoted value. Track the
          // delimiters without retaining the chunk or passing it to the redactor.
          ambiguousQuotes(terminalSyntax(text), redactState, true);
          redactState.afterFieldName = true;
          cutSuffix = text.endsWith("\n") ? null : "";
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
