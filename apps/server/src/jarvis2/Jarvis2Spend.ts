// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Promise-based file meter beside the promise-based transports; formats the UTC month of an injected clock.
/**
 * Jarvis 2 per-token spend meter (clean reimplementation; never reads or writes the old
 * `live-agent-spend.json`).
 *
 * - Only per-token planner transports are metered: OpenAI API, OpenRouter and Anthropic API.
 *   The machine ChatGPT / Codex plan and local models cost no per-token money and pass freely.
 * - Each call is priced at its own model's reviewed list rates (`JARVIS2_PLANNER_PRICES`). A
 *   model with no reviewed rates is refused before any network request, never priced by guess.
 * - Before a call is sent, its worst case (every input byte as a token plus template overhead, a
 *   ceiling for the screenshot, the whole output cap, at the model's rates) is reserved against
 *   the monthly cap. A call whose worst case does not fit is refused before any network request.
 * - After the call, the reported usage is charged at the same rates; a call that reports
 *   no usage, or fails after it may have been billed, is charged its whole reservation.
 * - The month's total lives in `<stateDir>/jarvis2-spend.json` (0600), written atomically through
 *   a temporary file and a rename. A new UTC month starts at zero. A damaged or unreadable file
 *   stops per-token calls (fails closed) instead of resetting the month to $0; a charge that
 *   cannot be saved is held in memory and written with the next save that succeeds.
 * - A screenshot is reserved by its pixel area (read from the JPEG header), never under 8,000
 *   tokens; one whose size cannot be read is reserved as 40,000.
 *
 * The figure is a local estimate at list rates, not a limit the provider enforces.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  JARVIS2_SPEND_FILE,
  type Jarvis2ModelProviderId,
} from "@specweave-studio/shared/jarvis2/protocol";

export type Jarvis2MeteredProvider = "openai-api" | "openrouter" | "anthropic-api";

export function isJarvis2MeteredProvider(
  provider: Jarvis2ModelProviderId,
): provider is Jarvis2MeteredProvider {
  return provider === "openai-api" || provider === "openrouter" || provider === "anthropic-api";
}

export interface Jarvis2TokenPrices {
  /** USD per million input tokens. */
  readonly inputPerM: number;
  /** USD per million output tokens. */
  readonly outputPerM: number;
}

/**
 * Reviewed list rates (Standard speed, USD per million tokens) for the planner models each
 * metered route offers. Keyed by the exact model id sent; no alias or family guess is priced.
 * Kept here rather than imported, so Jarvis 2 stays independent of classic Persi Jarvis.
 * OpenRouter passes the provider's list price through per token.
 */
export const JARVIS2_PLANNER_PRICES: Readonly<
  Record<Jarvis2MeteredProvider, Readonly<Record<string, Jarvis2TokenPrices>>>
> = {
  "openai-api": {
    "gpt-6.1-terra": { inputPerM: 1, outputPerM: 5 },
    "gpt-6.3-astra": { inputPerM: 8, outputPerM: 40 },
    "gpt-6-luna": { inputPerM: 0.1, outputPerM: 0.5 },
  },
  openrouter: {
    "anthropic/claude-sonnet-5.5": { inputPerM: 2, outputPerM: 10 },
    "anthropic/claude-haiku-5.5": { inputPerM: 0.1, outputPerM: 0.5 },
    "openai/gpt-6.1-terra": { inputPerM: 1, outputPerM: 5 },
  },
  "anthropic-api": {
    "claude-haiku-5-5": { inputPerM: 0.1, outputPerM: 0.5 },
    "claude-sonnet-5-5": { inputPerM: 2, outputPerM: 10 },
    "claude-opus-5-5": { inputPerM: 4, outputPerM: 20 },
  },
};

/** The model's reviewed rates, or null when this route has none for that exact model id. */
export function jarvis2PlannerPricesFor(
  provider: Jarvis2MeteredProvider,
  model: string,
): Jarvis2TokenPrices | null {
  const table = JARVIS2_PLANNER_PRICES[provider];
  return Object.hasOwn(table, model) ? (table[model] ?? null) : null;
}

/** Output tokens a planner call may produce (`max_tokens` in the transports). */
export const JARVIS2_PLANNER_MAX_OUTPUT_TOKENS = 512;
/**
 * Tokens one screenshot may cost: at least this, and more for a large image (see
 * `jarvis2ImageTokenCeiling`), since some vision routes bill by pixel area without a hard cap.
 */
export const JARVIS2_IMAGE_TOKEN_CEILING = 8_000;
/** Pixels per token at the most expensive per-area rate a route here may bill (with headroom). */
const PIXELS_PER_IMAGE_TOKEN = 400;
/** A screenshot whose size cannot be read is reserved as this many tokens. */
export const JARVIS2_UNKNOWN_IMAGE_TOKEN_CEILING = 40_000;

/** Width and height from a JPEG's frame header, or null when it is not a readable JPEG. */
export function jarvis2JpegSizeOf(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      const height = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
      const width = ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}

/** Worst-case tokens for one screenshot: scales with its pixel area, never under the floor. */
export function jarvis2ImageTokenCeiling(
  size: { readonly width: number; readonly height: number } | null,
): number {
  if (size === null) return JARVIS2_UNKNOWN_IMAGE_TOKEN_CEILING;
  return Math.max(JARVIS2_IMAGE_TOKEN_CEILING, Math.ceil((size.width * size.height) / PIXELS_PER_IMAGE_TOKEN));
}

/** Worst-case tokens for a base64 JPEG screenshot. */
export function jarvis2ImageTokenCeilingOfBase64(base64: string): number {
  // The frame header sits near the start; 64 KiB of base64 covers any EXIF block before it.
  const head = Buffer.from(base64.slice(0, 64 * 1024 - ((64 * 1024) % 4)), "base64");
  return jarvis2ImageTokenCeiling(jarvis2JpegSizeOf(head));
}
/** Tokens a chat template may add around each message. */
const MESSAGE_OVERHEAD_TOKENS = 64;

/** USD for these token counts at these prices. */
export function jarvis2CostOf(
  prices: Jarvis2TokenPrices,
  inputTokens: number,
  outputTokens: number,
): number {
  return (inputTokens * prices.inputPerM + outputTokens * prices.outputPerM) / 1_000_000;
}

/** A byte-level tokenizer never makes more tokens than UTF-8 bytes; plus template overhead. */
export function jarvis2WorstInputTokens(input: {
  readonly system: string;
  readonly userText: string;
  readonly hasImage: boolean;
  /** The screenshot's own ceiling (`jarvis2ImageTokenCeilingOfBase64`); the floor when absent. */
  readonly imageTokens?: number;
}): number {
  const encoder = new TextEncoder();
  return (
    encoder.encode(input.system).length +
    encoder.encode(input.userText).length +
    2 * MESSAGE_OVERHEAD_TOKENS +
    (input.hasImage ? Math.max(JARVIS2_IMAGE_TOKEN_CEILING, input.imageTokens ?? 0) : 0)
  );
}

export function jarvis2WorstCallUsd(input: {
  readonly prices: Jarvis2TokenPrices;
  readonly system: string;
  readonly userText: string;
  readonly hasImage: boolean;
  readonly imageTokens?: number;
}): number {
  return jarvis2CostOf(
    input.prices,
    jarvis2WorstInputTokens(input),
    JARVIS2_PLANNER_MAX_OUTPUT_TOKENS,
  );
}

export interface Jarvis2TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface Jarvis2SpendMonth {
  readonly v: 1;
  /** UTC `YYYY-MM`. */
  readonly month: string;
  readonly usd: number;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface Jarvis2SpendReservation {
  readonly provider: Jarvis2MeteredProvider;
  /** The rates reported usage is charged at: the reserved model's own. */
  readonly prices: Jarvis2TokenPrices;
  readonly worstUsd: number;
  readonly month: string;
}

export type Jarvis2ReserveResult =
  | { readonly ok: true; readonly reservation: Jarvis2SpendReservation }
  | {
      readonly ok: false;
      /** Absent for a cap refusal; `spend_unreadable` when the saved total cannot be read. */
      readonly code?: "spend_unreadable";
      readonly message: string;
    };

export interface Jarvis2SpendMeter {
  /** The current month's committed total (a new month reads as zero). */
  readonly month: () => Promise<Jarvis2SpendMonth & { readonly reservedUsd: number }>;
  /** Reserves the worst case against `capUsd`, or says in plain words why the call is refused. */
  readonly reserve: (input: {
    readonly provider: Jarvis2MeteredProvider;
    readonly prices: Jarvis2TokenPrices;
    readonly capUsd: number;
    readonly worstUsd: number;
  }) => Promise<Jarvis2ReserveResult>;
  /**
   * Charges the reported usage, or the whole reservation when usage is null. Once per reservation.
   * Never rejects: when the month cannot be saved, the charge is kept in memory so this process
   * still holds the cap.
   */
  readonly commit: (
    reservation: Jarvis2SpendReservation,
    usage: Jarvis2TokenUsage | null,
  ) => Promise<void>;
  /** Frees a reservation whose request never left this machine, at no charge. Once per reservation. */
  readonly release: (reservation: Jarvis2SpendReservation) => Promise<void>;
}

/** Prefix of the error a refused planner call throws; the rest is the Persi message. */
export const JARVIS2_SPEND_REFUSAL_PREFIX = "spend_cap_reached:";
/**
 * Other planner refusals thrown as `<code>:<Persi message>`. Distinct from the cap, so a model
 * without a reviewed price is never reported as a reached cap.
 */
export const JARVIS2_PLANNER_REFUSAL_CODES = [
  "unpriced_model",
  "spend_meter_unavailable",
  "spend_unreadable",
  "local_base_url_not_local",
] as const;

export const jarvis2MonthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

const usd = (value: number) => `$${value.toFixed(2)}`;

const PROVIDER_LABELS: Readonly<Record<Jarvis2MeteredProvider, string>> = {
  "openai-api": "OpenAI API",
  openrouter: "OpenRouter",
  "anthropic-api": "Anthropic API",
};

function emptyMonth(month: string): Jarvis2SpendMonth {
  return { v: 1, month, usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
}

const nonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * This month's total from the spend file. An earlier month starts at zero. A damaged file, or one
 * without a readable total, returns null: the meter then refuses per-token calls (fails closed)
 * instead of resetting the month to $0.
 */
export function parseJarvis2SpendMonth(text: string, month: string): Jarvis2SpendMonth | null {
  let value: Partial<Record<keyof Jarvis2SpendMonth, unknown>>;
  try {
    value = JSON.parse(text) as Partial<Record<keyof Jarvis2SpendMonth, unknown>>;
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || typeof value.month !== "string") return null;
  if (!/^\d{4}-\d{2}$/.test(value.month) || !nonNegative(value.usd)) return null;
  if (value.month < month) return emptyMonth(month);
  if (value.month !== month) return null;
  return {
    v: 1,
    month,
    usd: value.usd,
    calls: nonNegative(value.calls) ? Math.floor(value.calls) : 0,
    inputTokens: nonNegative(value.inputTokens) ? Math.floor(value.inputTokens) : 0,
    outputTokens: nonNegative(value.outputTokens) ? Math.floor(value.outputTokens) : 0,
  };
}

/** Thrown by the meter when the spend file exists but cannot be read; per-token calls stop. */
export class Jarvis2SpendUnreadableError extends Error {
  constructor() {
    super("spend_unreadable");
  }
}

export function createJarvis2SpendMeter(options: {
  readonly stateDir: string;
  readonly nowMs?: () => number;
  /** Told when a charge could not be saved (it is still counted in memory). */
  readonly onSaveError?: (error: unknown) => void;
}): Jarvis2SpendMeter {
  const nowMs = options.nowMs ?? Date.now;
  const onSaveError = options.onSaveError ?? (() => undefined);
  const file = NodePath.join(options.stateDir, JARVIS2_SPEND_FILE);
  /** Reservations not yet committed, per month. */
  const reserved = new Map<string, number>();
  /**
   * Charges that could not be saved yet, per month. Counted against the cap and shown in the
   * total, and folded into the next save that succeeds, so a failed save never loses a charge.
   */
  const unsaved = new Map<string, Omit<Jarvis2SpendMonth, "v" | "month">>();
  const unsavedOf = (month: string) =>
    unsaved.get(month) ?? { usd: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  const withUnsaved = (current: Jarvis2SpendMonth): Jarvis2SpendMonth => {
    const extra = unsavedOf(current.month);
    return {
      ...current,
      usd: current.usd + extra.usd,
      calls: current.calls + extra.calls,
      inputTokens: current.inputTokens + extra.inputTokens,
      outputTokens: current.outputTokens + extra.outputTokens,
    };
  };
  const open = new WeakSet<Jarvis2SpendReservation>();
  let chain: Promise<unknown> = Promise.resolve();

  const settle = (reservation: Jarvis2SpendReservation): boolean => {
    if (!open.has(reservation)) return false;
    open.delete(reservation);
    reserved.set(
      reservation.month,
      Math.max(0, (reserved.get(reservation.month) ?? 0) - reservation.worstUsd),
    );
    return true;
  };

  const locked = <A>(run: () => Promise<A>): Promise<A> => {
    const next = chain.then(run, run);
    chain = next.catch(() => undefined);
    return next;
  };

  /** The saved month; throws `Jarvis2SpendUnreadableError` when the file exists but is unreadable. */
  const load = async (month: string): Promise<Jarvis2SpendMonth> => {
    let text: string;
    try {
      text = await NodeFs.readFile(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return emptyMonth(month);
      throw new Jarvis2SpendUnreadableError();
    }
    const parsed = parseJarvis2SpendMonth(text, month);
    if (parsed === null) throw new Jarvis2SpendUnreadableError();
    return parsed;
  };

  const save = async (value: Jarvis2SpendMonth): Promise<void> => {
    await NodeFs.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFs.writeFile(temp, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
      await NodeFs.rename(temp, file);
    } catch (error) {
      await NodeFs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  return {
    month: () =>
      locked(async () => {
        const month = jarvis2MonthOf(nowMs());
        const current = withUnsaved(await load(month));
        return { ...current, reservedUsd: reserved.get(month) ?? 0 };
      }),
    reserve: ({ provider, prices, capUsd, worstUsd }) =>
      locked(async (): Promise<Jarvis2ReserveResult> => {
        const label = PROVIDER_LABELS[provider];
        if (!Number.isFinite(capUsd) || capUsd <= 0) {
          return {
            ok: false,
            message: `Persi Jarvis did not call ${label}: per-token planner calls are off because the monthly spend cap is $0. Set a cap in Settings > Persi Jarvis, or use the ChatGPT plan or a local model.`,
          };
        }
        if (!Number.isFinite(worstUsd) || worstUsd < 0) {
          return { ok: false, message: `Persi Jarvis could not estimate the cost of this ${label} call.` };
        }
        const month = jarvis2MonthOf(nowMs());
        let saved: Jarvis2SpendMonth;
        try {
          saved = await load(month);
        } catch {
          return {
            ok: false,
            code: "spend_unreadable",
            message: `Persi Jarvis did not call ${label}: it cannot read this month's spend total, so it cannot keep your cap. Delete ${JARVIS2_SPEND_FILE} in the Persi data folder to start the month again at $0, or use the ChatGPT plan or a local model.`,
          };
        }
        const current = withUnsaved(saved);
        const pending = reserved.get(month) ?? 0;
        if (current.usd + pending + worstUsd > capUsd) {
          return {
            ok: false,
            message: `Persi Jarvis did not call ${label}: this month's estimated spend (${usd(current.usd + pending)}) plus this call's worst case (${usd(worstUsd)}) would pass your ${usd(capUsd)} monthly cap. Raise the cap in Settings > Persi Jarvis, or use the ChatGPT plan or a local model.`,
          };
        }
        reserved.set(month, pending + worstUsd);
        const reservation: Jarvis2SpendReservation = { provider, prices, worstUsd, month };
        open.add(reservation);
        return { ok: true, reservation };
      }),
    commit: (reservation, usage) =>
      locked(async () => {
        if (!settle(reservation)) return;
        const reported =
          usage !== null && nonNegative(usage.inputTokens) && nonNegative(usage.outputTokens);
        const charged = reported
          ? jarvis2CostOf(reservation.prices, usage.inputTokens, usage.outputTokens)
          : reservation.worstUsd;
        // Charged to the month it ends in, so a call that straddles a new month never rewrites
        // the file back to the old one.
        const month = jarvis2MonthOf(nowMs());
        const extra = unsavedOf(month);
        const charge = {
          usd: extra.usd + charged,
          calls: extra.calls + 1,
          inputTokens: extra.inputTokens + (reported ? Math.floor(usage.inputTokens) : 0),
          outputTokens: extra.outputTokens + (reported ? Math.floor(usage.outputTokens) : 0),
        };
        try {
          const current = await load(month);
          await save({
            v: 1,
            month,
            usd: current.usd + charge.usd,
            calls: current.calls + charge.calls,
            inputTokens: current.inputTokens + charge.inputTokens,
            outputTokens: current.outputTokens + charge.outputTokens,
          });
          unsaved.delete(month);
        } catch (error) {
          // Not on disk: keep it (with any earlier unsaved charge) for the next save, so this
          // process still holds the cap and the charge reaches the file once a save succeeds.
          unsaved.set(month, charge);
          try {
            onSaveError(error);
          } catch {
            // A failing logger never turns a charge into an error.
          }
        }
      }),
    release: (reservation) =>
      locked(async () => {
        settle(reservation);
      }),
  };
}
