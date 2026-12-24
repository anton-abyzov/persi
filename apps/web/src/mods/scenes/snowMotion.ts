/** How much snow this window can afford, decided before it falls and checked while it does. */

export type SnowLevel = "full" | "light" | "still";

export interface SnowConditions {
  readonly reducedMotion: boolean;
  readonly saveData: boolean;
  /** Undefined where the browser does not say. */
  readonly cores: number | undefined;
  readonly memoryGb: number | undefined;
  /** A phone-sized window. */
  readonly narrow: boolean;
}

export function decideSnow(conditions: SnowConditions): SnowLevel {
  const { cores = 8, memoryGb = 8 } = conditions;
  if (conditions.reducedMotion || conditions.saveData || cores <= 2 || memoryGb <= 2) {
    return "still";
  }
  return conditions.narrow || cores <= 4 || memoryGb <= 4 ? "light" : "full";
}

export const stepDown = (level: SnowLevel): SnowLevel => (level === "full" ? "light" : "still");

/** 40 ms leaves room for a browser that holds a page at 30 frames a second to save power. */
const SLOW_FRAME_MS = 40;
/** A frame longer than this is a pause of the window, not a slow frame. */
const PAUSE_MS = 1_000;

/** Whether a quarter or more of the frames took too long. */
export function framesAreSlow(intervals: ReadonlyArray<number>): boolean {
  const frames = intervals.filter((interval) => interval < PAUSE_MS);
  if (frames.length < 20) return false;
  return frames.filter((interval) => interval > SLOW_FRAME_MS).length * 4 >= frames.length;
}

export function readSnowConditions(): SnowConditions {
  const device = navigator as Navigator & {
    readonly deviceMemory?: number;
    readonly connection?: { readonly saveData?: boolean };
  };
  return {
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    saveData: device.connection?.saveData === true,
    cores: device.hardwareConcurrency,
    memoryGb: device.deviceMemory,
    narrow: window.matchMedia("(max-width: 767px)").matches,
  };
}
