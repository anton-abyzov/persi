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
 *   a temporary file and a rename. A new UTC month starts at zero.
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
/** Tokens one screenshot may cost on any vision route here, with headroom. */
export const JARVIS2_IMAGE_TOKEN_CEILING = 8_000;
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
}): number {
  const encoder = new TextEncoder();
  return (
    encoder.encode(input.system).length +
    encoder.encode(input.userText).length +
    2 * MESSAGE_OVERHEAD_TOKENS +
    (input.hasImage ? JARVIS2_IMAGE_TOKEN_CEILING : 0)
  );
}

export function jarvis2WorstCallUsd(input: {
  readonly prices: Jarvis2TokenPrices;
  readonly system: string;
  readonly userText: string;
  readonly hasImage: boolean;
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
  | { readonly ok: false; readonly message: string };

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

export function parseJarvis2SpendMonth(text: string, month: string): Jarvis2SpendMonth {
  try {
    const value = JSON.parse(text) as Partial<Record<keyof Jarvis2SpendMonth, unknown>>;
    if (value.month === month && nonNegative(value.usd)) {
      return {
        v: 1,
        month,
        usd: value.usd,
        calls: nonNegative(value.calls) ? Math.floor(value.calls) : 0,
        inputTokens: nonNegative(value.inputTokens) ? Math.floor(value.inputTokens) : 0,
        outputTokens: nonNegative(value.outputTokens) ? Math.floor(value.outputTokens) : 0,
      };
    }
  } catch {
    // A damaged file starts the month again.
  }
  return emptyMonth(month);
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

  const load = async (month: string): Promise<Jarvis2SpendMonth> => {
    const text = await NodeFs.readFile(file, "utf8").catch(() => null);
    return text === null ? emptyMonth(month) : parseJarvis2SpendMonth(text, month);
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
        const current = await load(month);
        return { ...current, reservedUsd: reserved.get(month) ?? 0 };
      }),
    reserve: ({ provider, prices, capUsd, worstUsd }) =>
      locked(async (): Promise<Jarvis2ReserveResult> => {
        const label = PROVIDER_LABELS[provider];
        if (!Number.isFinite(capUsd) || capUsd <= 0) {
          return {
            ok: false,
            message: `Persi Jarvis 2 did not call ${label}: per-token planner calls are off because the monthly spend cap is $0. Set a cap in Settings > Persi Jarvis, or use the ChatGPT plan or a local model.`,
          };
        }
        if (!Number.isFinite(worstUsd) || worstUsd < 0) {
          return { ok: false, message: `Persi Jarvis 2 could not estimate the cost of this ${label} call.` };
        }
        const month = jarvis2MonthOf(nowMs());
        const current = await load(month);
        const pending = reserved.get(month) ?? 0;
        if (current.usd + pending + worstUsd > capUsd) {
          return {
            ok: false,
            message: `Persi Jarvis 2 did not call ${label}: this month's estimated spend (${usd(current.usd + pending)}) plus this call's worst case (${usd(worstUsd)}) would pass your ${usd(capUsd)} monthly cap. Raise the cap in Settings > Persi Jarvis, or use the ChatGPT plan or a local model.`,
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
        try {
          const current = await load(month);
          await save({
            v: 1,
            month,
            usd: current.usd + charged,
            calls: current.calls + 1,
            inputTokens: current.inputTokens + (reported ? Math.floor(usage.inputTokens) : 0),
            outputTokens: current.outputTokens + (reported ? Math.floor(usage.outputTokens) : 0),
          });
        } catch (error) {
          // Not on disk: keep counting it in memory so this process still holds the cap.
          reserved.set(month, (reserved.get(month) ?? 0) + charged);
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
