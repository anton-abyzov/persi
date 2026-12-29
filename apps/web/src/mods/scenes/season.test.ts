import { describe, expect, it } from "vite-plus/test";

import { inWinterSeason, msUntilSeasonChange } from "./season";

describe("the winter season", () => {
  it("runs from December 1 through the whole of January 8, local time", () => {
    expect(inWinterSeason(new Date(2026, 10, 30, 23, 59))).toBe(false);
    expect(inWinterSeason(new Date(2026, 11, 1))).toBe(true);
    expect(inWinterSeason(new Date(2027, 0, 8, 23, 59, 59))).toBe(true);
    expect(inWinterSeason(new Date(2027, 0, 9))).toBe(false);
  });

  it("tells an open window when to look again, and nothing once it is over", () => {
    expect(msUntilSeasonChange(new Date(2027, 0, 8, 23, 59))).toBe(60_000);
    expect(msUntilSeasonChange(new Date(2027, 0, 9))).toBeNull();
  });
});
