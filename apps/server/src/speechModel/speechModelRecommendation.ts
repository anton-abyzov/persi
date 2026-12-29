// @effect-diagnostics nodeBuiltinImport:off -- Reads this Mac's memory and language outside any Effect service.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import type { SpeechModelRecommendation } from "@specweave-studio/contracts";

/** What the recommendation depends on. The CPU is settled before: only Apple silicon is offered. */
export type SpeechModelDevice = {
  readonly memoryBytes: number;
  /** The first system language, as a tag such as `pt-BR`. */
  readonly language: string;
};

/** The model uses about 2.1 GB while Persi Jarvis runs. */
const MIN_MEMORY_BYTES = 16 * 1024 ** 3;

/** The 25 European languages Parakeet TDT 0.6b v3 knows. */
const PARAKEET_V3_LANGUAGES: ReadonlySet<string> = new Set(
  "bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro ru sk sl es sv uk".split(" "),
);

export function recommendSpeechModel(device: SpeechModelDevice): SpeechModelRecommendation {
  const language = device.language.split(/[-_]/)[0]!.toLowerCase();
  if (!PARAKEET_V3_LANGUAGES.has(language)) return "language";
  return device.memoryBytes >= MIN_MEMORY_BYTES ? "local" : "low_memory";
}

/** The first tag in what `defaults` prints: `(\n    "en-US",\n    "ru-RU"\n)`. */
export const firstLanguage = (printed: string): string | null =>
  /[a-z]{2,3}(?:[-_][a-z0-9]+)*/i.exec(printed)?.[0] ?? null;

/**
 * This Mac's memory and first system language. The language comes from the system setting: a server
 * started by launchd has no locale of its own, so Intl would always answer English.
 */
export async function readSpeechModelDevice(): Promise<SpeechModelDevice> {
  const printed = await new Promise<string>((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/defaults",
      ["read", "-g", "AppleLanguages"],
      { timeout: 2_000 },
      (error, stdout) => resolve(error ? "" : stdout),
    );
  });
  return {
    memoryBytes: NodeOS.totalmem(),
    language: firstLanguage(printed) ?? Intl.DateTimeFormat().resolvedOptions().locale,
  };
}
