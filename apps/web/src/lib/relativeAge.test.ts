import { describe, expect, it } from "vite-plus/test";

import { relativeAge } from "./relativeAge";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ageOf(elapsed: number): string | null {
  return relativeAge(NOW - elapsed, NOW, "en");
}

describe("relativeAge", () => {
  it("returns null under a minute, for the caller's own 'just now'", () => {
    expect(ageOf(0)).toBeNull();
    expect(ageOf(MINUTE - 1)).toBeNull();
  });

  it("counts whole minutes from one minute", () => {
    expect(ageOf(MINUTE)).toBe("1 minute ago");
    expect(ageOf(59 * MINUTE)).toBe("59 minutes ago");
  });

  it("rounds down to the largest whole unit", () => {
    expect(ageOf(61 * MINUTE)).toBe("1 hour ago");
  });

  it("names one day as yesterday and counts later days", () => {
    expect(ageOf(DAY)).toBe("yesterday");
    expect(ageOf(3 * DAY)).toBe("3 days ago");
  });

  it("returns null for a time in the future", () => {
    expect(relativeAge(NOW + HOUR, NOW, "en")).toBeNull();
  });
});
