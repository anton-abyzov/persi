// @effect-diagnostics globalTimers:off globalDate:off -- Batches a child's error output outside any Effect fiber.
import { StringDecoder } from "node:string_decoder";

import { redactDiagnosticText } from "@specweave-studio/shared/crashReport";
import { RotatingFileSink } from "@specweave-studio/shared/logging";

export const ACCOUNT_OUTPUT_LIMITS = {
  /** One file, and two older ones beside it. */
  maxBytes: 1024 * 1024,
  maxFiles: 2,
  /** Writes are batched, so a noisy process never blocks the app's main thread. */
  flushMs: 250,
  /**
   * Kept in memory between flushes. An unfinished line this long is written as a cut
   * fragment and the rest of that line is hidden, since it can only be redacted whole.
   */
  pendingBytes: 256 * 1024,
  /** The end of the output that goes into the trace line of an unexpected exit. */
  tailChars: 2_048,
};

/** The redaction reads a bounded amount per call, and drops what is past it. */
const REDACT_CHUNK = 8_192;

// Colour changes. Taken out with nothing in their place, so a token coloured in pieces is
// one token again and the letter that ends an escape does not sit against it.
// oxlint-disable-next-line no-control-regex -- The escape character is what is matched.
const COLOUR_ESCAPES = /(?:\u001B\[|\u009B)[0-9;:]*m/gu;
// Every other terminal sequence (cursor moves, erasing, titles) and control character. A
// title ends at BEL, ESC \ or U+009C, and never runs past its own line.
const OTHER_CONTROLS =
  // oxlint-disable-next-line no-control-regex -- Control characters are what is matched.
  /(?:\u001B\]|\u009D)[^\u0007\u001B\u009C\n]*(?:\u0007|\u001B\\|\u009C)?|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[ -/]*[0-~]|[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/gu;
const CONTROLS_HIDDEN = "[line with terminal control codes hidden]";

/**
 * A line that redraws itself can be read two ways: what follows a cursor move or an erase
 * either continues the word before it or starts a new one. It is shown, with a space at
 * each such place, only when neither reading holds anything to redact; else it is hidden.
 */
const redactRedrawnLine = (line: string, homeDir: string | null): string => {
  const end = line.endsWith("\n") ? "\n" : "";
  const body = end === "" ? line : line.slice(0, -1);
  const joined = body.replace(OTHER_CONTROLS, "");
  const spaced = body.replace(OTHER_CONTROLS, " ");
  const safe =
    redactDiagnosticText(joined, homeDir) === joined &&
    redactDiagnosticText(spaced, homeDir) === spaced;
  return `${safe ? spaced : CONTROLS_HIDDEN}${end}`;
};

/**
 * Redacts whole lines only, several per call. A line longer than one call reads cannot be
 * redacted whole, and cut in two it could show a token or a home path: it is replaced.
 */
const redact = (input: string, homeDir: string | null): string => {
  // A Windows line end is not a redraw.
  const text = input.replace(COLOUR_ESCAPES, "").replace(/\r+\n/gu, "\n");
  let out = "";
  let batch = "";
  const flushBatch = () => {
    if (batch !== "") out += redactDiagnosticText(batch, homeDir);
    batch = "";
  };
  let start = 0;
  while (start < text.length) {
    const lineEnd = text.indexOf("\n", start);
    const end = lineEnd === -1 ? text.length : lineEnd + 1;
    const length = end - start;
    const line = text.slice(start, end);
    if (length > REDACT_CHUNK) {
      flushBatch();
      out += `[line of ${length} characters hidden]\n`;
    } else if (line.search(OTHER_CONTROLS) !== -1) {
      flushBatch();
      out += redactRedrawnLine(line, homeDir);
    } else {
      if (batch.length + length > REDACT_CHUNK) flushBatch();
      batch += line;
    }
    start = end;
  }
  flushBatch();
  return out;
};

/** The fragment without its last word, which may be the start of a token. */
const dropLastWord = (text: string): string => {
  let end = text.length;
  while (end > 0 && !/\s/u.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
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
  const append = (text: string) => {
    try {
      sink ??= new RotatingFileSink({
        filePath: input.filePath,
        maxBytes: limits.maxBytes,
        maxFiles: limits.maxFiles,
      });
      sink.write(text);
    } catch {
      // No log folder: the output is dropped, the process goes on.
    }
  };
  const makeStream = (): AccountProcessStream => {
    // Whole characters across chunks, and an unfinished line kept for the next batch, so a
    // token split between two writes is redacted whole.
    let decoder = new StringDecoder("utf8");
    let pending: Array<string> = [];
    let pendingBytes = 0;
    let dropped = 0;
    let recent = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    // The rest of a line whose start was written as a cut fragment or dropped: it is hidden
    // up to its newline, because redacting it apart from its start could miss a token.
    let hideLine = false;

    // "lines" keeps an unfinished last line back with no timer, until its newline;
    // "cut" writes it as a fragment (it reached the memory limit); "all" also ends the
    // decoder (exit).
    const flush = (mode: "lines" | "cut" | "all") => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (mode === "all") {
        const rest = decoder.end();
        decoder = new StringDecoder("utf8");
        if (rest !== "") pending.push(rest);
      }
      let raw = pending.join("");
      pending = [];
      pendingBytes = 0;
      if (hideLine) {
        const lineEnd = raw.indexOf("\n");
        raw = lineEnd === -1 ? "" : raw.slice(lineEnd + 1);
        hideLine = lineEnd === -1 && mode !== "all";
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
      let text = redact(raw, input.homeDir);
      if (fragment !== "") {
        const kept = dropLastWord(fragment);
        // A fragment too long to redact whole is hidden by `redact`, with its own newline.
        const shown = redact(kept, input.homeDir);
        text += kept.length > REDACT_CHUNK ? shown : `${shown}[line cut]\n`;
        hideLine = true;
      }
      if (dropped > 0) text += `\n[${dropped} bytes dropped]\n`;
      dropped = 0;
      if (text === "") return;
      recent = (recent + text).slice(-limits.tailChars);
      append(text);
    };
    return {
      write: (chunk) => {
        if (closed) return;
        const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
        if (pendingBytes + text.length > limits.pendingBytes) flush("cut");
        if (text.length > limits.pendingBytes) {
          dropped += text.length;
          // What follows continues a line whose middle is lost.
          hideLine = true;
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
