/**
 * When the winter scene and its suggestion show.
 *
 * To extend the season, change `until`. The dates live here and not in the
 * `new-year` mod: an edited mod is paused until a person approves it again.
 */
import { useEffect, useState } from "react";

/** Local days, both included. */
export const WINTER_SEASON = { from: "2026-12-01", until: "2027-01-08" } as const;

/** Longest wait a browser timer can hold. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Local midnight at the start of `day`, moved by `offset` days. */
function startOfDay(day: string, offset = 0): Date {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(year, month - 1, date + offset);
}

/** The season's last day, for text. */
export const winterSeasonLastDay = (): Date => startOfDay(WINTER_SEASON.until);

export function inWinterSeason(now: Date): boolean {
  return now >= startOfDay(WINTER_SEASON.from) && now < startOfDay(WINTER_SEASON.until, 1);
}

/** Milliseconds until the season next starts or ends, or null when it is over. */
export function msUntilSeasonChange(now: Date): number | null {
  const next = [startOfDay(WINTER_SEASON.from), startOfDay(WINTER_SEASON.until, 1)].find(
    (edge) => edge > now,
  );
  return next === undefined ? null : next.getTime() - now.getTime();
}

/** Whether it is the season now; a window left open follows the calendar. */
export function useWinterSeason(): boolean {
  const [active, setActive] = useState(() => inWinterSeason(new Date()));
  useEffect(() => {
    let timer: number | undefined;
    const update = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setActive(inWinterSeason(now));
      const wait = msUntilSeasonChange(now);
      if (wait !== null) timer = window.setTimeout(update, Math.min(wait, MAX_TIMEOUT_MS));
    };
    update();
    // A machine that slept through the edge wakes with a late timer.
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return active;
}
