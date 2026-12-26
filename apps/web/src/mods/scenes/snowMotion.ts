/** How much snow this window can afford, decided before it falls and checked while it does. */
import { useEffect, useState, useSyncExternalStore } from "react";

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

/** Why no snow falls in this window at all, or null when it may. */
export function snowHeldBackBy(conditions: SnowConditions): "reduced-motion" | "device" | null {
  const { cores = 8, memoryGb = 8 } = conditions;
  if (conditions.reducedMotion) return "reduced-motion";
  return conditions.saveData || cores <= 2 || memoryGb <= 2 ? "device" : null;
}

export function decideSnow(conditions: SnowConditions): SnowLevel {
  if (snowHeldBackBy(conditions) !== null) return "still";
  const { cores = 8, memoryGb = 8 } = conditions;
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

function readSnowConditions(): SnowConditions {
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

let stoppedBySlowFrames = false;
const stopListeners = new Set<() => void>();
/** The falling snow tells here when slow frames stopped it, so its setting can say so. */
export function setSnowStoppedBySlowFrames(stopped: boolean): void {
  if (stopped === stoppedBySlowFrames) return;
  stoppedBySlowFrames = stopped;
  for (const listener of stopListeners) listener();
}
export const isSnowStoppedBySlowFrames = () => stoppedBySlowFrames;
export const useSnowStoppedBySlowFrames = (): boolean =>
  useSyncExternalStore(
    (listener) => {
      stopListeners.add(listener);
      return () => stopListeners.delete(listener);
    },
    isSnowStoppedBySlowFrames,
    () => false,
  );

/** What this window can afford now; it follows the system's motion setting and the window's width. */
export function useSnowConditions(): SnowConditions {
  const [conditions, setConditions] = useState(readSnowConditions);
  useEffect(() => {
    const update = () => setConditions(readSnowConditions());
    const queries = ["(prefers-reduced-motion: reduce)", "(max-width: 767px)"].map((query) =>
      window.matchMedia(query),
    );
    for (const query of queries) query.addEventListener("change", update);
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, []);
  return conditions;
}
