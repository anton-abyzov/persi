import { useEffect, useMemo, useState } from "react";

import { useNowMinute } from "./useNowMinute";

export interface LifecycleTimestampSource {
  readonly lifecycleSummary?:
    | {
        readonly recordedAt?: string | null | undefined;
        readonly validUntil?: string | null | undefined;
      }
    | null
    | undefined;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const LIVE_CLOCK_DRIFT_TOLERANCE_MS = 120_000;

type ReceiptDates = NonNullable<LifecycleTimestampSource["lifecycleSummary"]>;
// A receipt is replaced, never edited, so its dates are parsed once however often a list is read.
const receiptTimes = new WeakMap<
  ReceiptDates,
  { readonly recorded: number; readonly until: number }
>();
function timesOf(receipt: ReceiptDates) {
  let times = receiptTimes.get(receipt);
  if (times === undefined) {
    times = {
      recorded: receipt.recordedAt ? Date.parse(receipt.recordedAt) : Number.NaN,
      until: receipt.validUntil ? Date.parse(receipt.validUntil) : Number.NaN,
    };
    receiptTimes.set(receipt, times);
  }
  return times;
}

/** A list's receipts: how many, when the newest was recorded, and when each starts and runs out. */
function readReceipts(
  source: ReadonlyArray<LifecycleTimestampSource> | LifecycleTimestampSource | null | undefined,
) {
  let count = 0;
  let latestRecordedMs = -Infinity;
  const changesMs: number[] = [];
  const list = source == null ? [] : Array.isArray(source) ? source : [source];
  for (const item of list) {
    const receipt = item.lifecycleSummary;
    if (!receipt) continue;
    count += 1;
    const { recorded, until } = timesOf(receipt);
    if (Number.isFinite(recorded)) {
      if (recorded > latestRecordedMs) latestRecordedMs = recorded;
      // Ahead of this clock when the machine that recorded it runs fast.
      changesMs.push(recorded);
    }
    if (Number.isFinite(until)) changesMs.push(until);
  }
  return { count, latestRecordedMs, changesMs };
}

/**
 * Wall-clock timestamp for evaluating thread lifecycle receipts and obligations.
 * Samples real `Date.now()` on mount, on minute ticks, and whenever lifecycle
 * receipts arrive so a mid-minute receipt is never treated as recorded in the
 * future by `useNowMinute()` flooring. Falls back to the minute timestamp only
 * when `useNowMinute()` is mocked to a frozen date far from wall time in tests.
 * Also schedules a one-shot refresh for the next time a receipt starts or
 * reaches its `validUntil`, so both show promptly.
 */
export function useLifecycleNow(
  source?: ReadonlyArray<LifecycleTimestampSource> | LifecycleTimestampSource | null,
): number {
  // Kept out of the compiler, which would drop the tick and the receipts from the clock's memo keys.
  "use no memo";
  const nowMinute = useNowMinute();
  const [changeTick, setChangeTick] = useState(0);

  const {
    count: receiptCount,
    latestRecordedMs,
    changesMs,
  } = useMemo(() => readReceipts(source), [source]);

  const nowMs = useMemo(() => {
    void changeTick;
    void receiptCount;
    void latestRecordedMs;
    const minuteMs = Date.parse(`${nowMinute}:00Z`);
    const wallMs = Date.now();
    if (!Number.isFinite(minuteMs)) return wallMs;
    return Math.abs(wallMs - minuteMs) < LIVE_CLOCK_DRIFT_TOLERANCE_MS
      ? Math.max(minuteMs, wallMs)
      : minuteMs;
  }, [nowMinute, changeTick, receiptCount, latestRecordedMs]);

  const nextChangeMs = useMemo(
    () => changesMs.reduce((next, at) => (at > nowMs && at < next ? at : next), Infinity),
    [changesMs, nowMs],
  );

  useEffect(() => {
    if (!Number.isFinite(nextChangeMs)) return;
    const delayMs = Math.min(Math.max(1, nextChangeMs - nowMs + 25), MAX_TIMEOUT_MS);
    const id = window.setTimeout(() => {
      setChangeTick((tick) => tick + 1);
    }, delayMs);
    return () => window.clearTimeout(id);
  }, [nextChangeMs, nowMs]);

  return nowMs;
}
