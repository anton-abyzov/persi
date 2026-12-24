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
  /** An unfinished last line is written once after this long with no new output. */
  idleFlushMs: 5_000,
  /** Kept in memory between flushes; more is dropped and counted. */
  pendingBytes: 256 * 1024,
  /** The end of the output that goes into the trace line of an unexpected exit. */
  tailChars: 2_048,
};

/** The redaction reads a bounded amount per call. */
const REDACT_CHUNK = 8_192;

const redact = (text: string, homeDir: string | null): string => {
  let out = "";
  let start = 0;
  while (start < text.length) {
    // Cut at a line end where one is near, so a token is not split between two calls.
    let end = Math.min(start + REDACT_CHUNK, text.length);
    if (end < text.length) {
      const lineEnd = text.lastIndexOf("\n", end);
      if (lineEnd > start) end = lineEnd + 1;
    }
    out += redactDiagnosticText(text.slice(start, end), homeDir);
    start = end;
  }
  return out;
};

export interface AccountProcessOutput {
  /** A line that marks a new process in the same file. */
  readonly started: (pid: number | null) => void;
  readonly write: (chunk: Buffer | string) => void;
  /** Writes everything still held, an unfinished last line included (at exit). */
  readonly flush: () => void;
  /** The redacted end of what this process wrote; also writes what is still pending. */
  readonly tail: () => string;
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
  // Whole characters across chunks, and an unfinished line kept for the next batch, so a
  // token split between two writes is redacted whole.
  let decoder = new StringDecoder("utf8");
  let pending: Array<string> = [];
  let pendingBytes = 0;
  let dropped = 0;
  let recent = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerMode: "lines" | "idle" | null = null;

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
  // "lines" keeps an unfinished last line back; "idle" writes it once the process went
  // quiet; "all" also ends the decoder (exit).
  const flush = (mode: "lines" | "idle" | "all") => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    timerMode = null;
    if (mode === "all") {
      const rest = decoder.end();
      decoder = new StringDecoder("utf8");
      if (rest !== "") pending.push(rest);
    }
    let raw = pending.join("");
    let held = "";
    if (mode === "lines" && raw.length < limits.pendingBytes) {
      const lineEnd = raw.lastIndexOf("\n");
      held = raw.slice(lineEnd + 1);
      raw = raw.slice(0, lineEnd + 1);
    }
    pending = held === "" ? [] : [held];
    pendingBytes = held.length;
    // A held line waits for the next write, the exit, or one idle deadline; it never
    // re-arms the short timer, which would wake the app four times a second for good.
    if (held !== "") arm(limits.idleFlushMs, "idle");
    if (raw === "" && dropped === 0) return;
    let text = redact(raw, input.homeDir);
    if (dropped > 0) text += `\n[${dropped} bytes dropped]\n`;
    dropped = 0;
    recent = (recent + text).slice(-limits.tailChars);
    append(text);
  };
  const arm = (ms: number, mode: "lines" | "idle") => {
    timer = setTimeout(() => flush(mode), ms);
    timer.unref?.();
    timerMode = mode;
  };
  // New output gets the short batch timer, which replaces an idle deadline.
  const schedule = () => {
    if (timerMode === "lines") return;
    if (timer !== null) clearTimeout(timer);
    arm(limits.flushMs, "lines");
  };
  return {
    started: (pid) => {
      flush("all");
      recent = "";
      append(`--- start pid=${pid ?? "none"} ${now().toISOString()}\n`);
    },
    write: (chunk) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (pendingBytes + text.length > limits.pendingBytes) {
        dropped += text.length;
      } else {
        pending.push(text);
        pendingBytes += text.length;
      }
      schedule();
    },
    flush: () => flush("all"),
    tail: () => {
      flush("all");
      return recent.trim();
    },
  };
}
