import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

interface Clock {
  readonly read: () => number;
  readonly start: (intervalMs: number, notify: () => void) => () => void;
}

function makeClock(): Clock {
  let now = Date.now();
  return {
    read: () => now,
    start: (intervalMs, notify) => {
      const tick = () => {
        now = Date.now();
        notify();
      };
      // The time kept from an earlier period is stale: start from the present.
      tick();
      const timer = setInterval(tick, intervalMs);
      return () => clearInterval(timer);
    },
  };
}

const idle = () => () => {};

/**
 * The current time, refreshed on an interval while `active`. For labels that
 * age ("last seen 5m ago") when nothing else re-renders them: a value read from
 * `Date.now()` inside a memo only moves when one of the memo's inputs does.
 * No timer runs while `active` is false.
 */
export function useClockWhile(active: boolean, intervalMs = 30_000): number {
  const [clock] = useState(makeClock);
  const subscribe = useCallback(
    (notify: () => void) => (active ? clock.start(intervalMs, notify) : idle()),
    [active, clock, intervalMs],
  );
  return useSyncExternalStore(subscribe, clock.read, clock.read);
}

/**
 * That clock, read again as soon as `readings` changes: a reading stamped since the
 * last tick would otherwise look like one from the future.
 */
export function useClockForReadings(active: boolean, readings: unknown): number {
  // Kept out of the compiler, which would drop both memo keys.
  "use no memo";
  const tick = useClockWhile(active);
  return useMemo(() => {
    void tick;
    void readings;
    return Date.now();
  }, [tick, readings]);
}
