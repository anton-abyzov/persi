// @effect-diagnostics nodeBuiltinImport:off -- Small promise-based append log beside the spend meter.
/**
 * Persisted Jarvis 2 stage timings: `<stateDir>/jarvis2-timings.jsonl`, one sanitized record per
 * turn, bounded to the newest `JARVIS2_TIMINGS_MAX_LINES` lines. Every record is rebuilt through
 * `sanitizeJarvis2TimingRecord`, so only ids, kinds, decisions and milliseconds are written: no
 * screenshot, transcript, reply, app or window name, label, typed text or coordinates.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  JARVIS2_TIMINGS_FILE,
  JARVIS2_TIMINGS_MAX_LINES,
  sanitizeJarvis2TimingRecord,
  summarizeJarvis2Timings,
  type Jarvis2TurnTimingRecord,
} from "@specweave-studio/shared/jarvis2/protocol";

export interface Jarvis2TimingsLog {
  /** False when the record was unusable and nothing was written. */
  readonly append: (raw: unknown) => Promise<boolean>;
  readonly read: () => Promise<readonly Jarvis2TurnTimingRecord[]>;
  readonly summary: () => Promise<ReturnType<typeof summarizeJarvis2Timings>>;
}

export function createJarvis2TimingsLog(options: {
  readonly stateDir: string;
  readonly nowMs?: () => number;
  /** Lines kept; defaults to `JARVIS2_TIMINGS_MAX_LINES`. */
  readonly maxLines?: number;
}): Jarvis2TimingsLog {
  const nowMs = options.nowMs ?? Date.now;
  const maxLines = Math.max(1, options.maxLines ?? JARVIS2_TIMINGS_MAX_LINES);
  const file = NodePath.join(options.stateDir, JARVIS2_TIMINGS_FILE);
  let chain: Promise<unknown> = Promise.resolve();

  const locked = <A>(run: () => Promise<A>): Promise<A> => {
    const next = chain.then(run, run);
    chain = next.catch(() => undefined);
    return next;
  };

  const readLines = async (): Promise<string[]> => {
    const text = await NodeFs.readFile(file, "utf8").catch(() => "");
    return text.split("\n").filter((line) => line.trim().length > 0);
  };

  const parse = (lines: readonly string[]): Jarvis2TurnTimingRecord[] => {
    const out: Jarvis2TurnTimingRecord[] = [];
    for (const line of lines) {
      try {
        const raw = JSON.parse(line) as { readonly atMs?: unknown };
        const record = sanitizeJarvis2TimingRecord(
          raw,
          typeof raw.atMs === "number" ? raw.atMs : 0,
        );
        if (record !== null) out.push(record);
      } catch {
        // A damaged line is skipped.
      }
    }
    return out;
  };

  const writeAtomic = async (content: string) => {
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFs.writeFile(temp, content, { flag: "wx", mode: 0o600 });
      await NodeFs.rename(temp, file);
    } catch (error) {
      await NodeFs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  return {
    append: (raw) =>
      locked(async () => {
        const record = sanitizeJarvis2TimingRecord(raw, nowMs());
        if (record === null) return false;
        await NodeFs.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
        const lines = await readLines();
        lines.push(JSON.stringify(record));
        await writeAtomic(`${lines.slice(-maxLines).join("\n")}\n`);
        return true;
      }),
    read: () => locked(async () => parse(await readLines())),
    summary: () => locked(async () => summarizeJarvis2Timings(parse(await readLines()))),
  };
}
