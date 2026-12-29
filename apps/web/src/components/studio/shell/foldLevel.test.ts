import { describe, expect, it } from "vite-plus/test";

import { fitFoldLevel, shownFoldLevel } from "./headerFold";
import { topBarFoldValue } from "./CoordinatorTopBar";

/** Counts the checks a fit makes when the row fits from `least` up. */
function fit(current: number, max: number, least: number) {
  let shown = current;
  let checks = 0;
  const level = fitFoldLevel(
    current,
    max,
    (next) => {
      shown = next;
    },
    () => {
      checks += 1;
      return shown >= least;
    },
  );
  return { level, shown, checks };
}

describe("fitFoldLevel", () => {
  it("finds the least level that fits from any starting level", () => {
    for (let max = 0; max <= 8; max += 1) {
      for (let least = 0; least <= max; least += 1) {
        for (let current = 0; current <= max; current += 1) {
          const result = fit(current, max, least);
          expect(result.level).toBe(least);
          expect(result.shown).toBe(least);
        }
      }
    }
  });

  it("stops at the last level when nothing fits", () => {
    expect(fit(2, 5, 99)).toMatchObject({ level: 5, shown: 5 });
    expect(fit(0, 0, 99)).toMatchObject({ level: 0, shown: 0 });
  });

  it("takes two checks when the level shown is still the right one", () => {
    expect(fit(5, 8, 5).checks).toBe(2);
    expect(fit(0, 8, 0).checks).toBe(1);
    // Counting up from 0, as before, took six checks for level 5.
    expect(fit(0, 8, 5).checks).toBe(6);
  });

  it("keeps a level outside the range inside it", () => {
    expect(fit(12, 4, 2).level).toBe(2);
    expect(fit(-3, 4, 2).level).toBe(2);
  });
});

describe("fold values", () => {
  it("reads the level a data-fold value names", () => {
    expect(shownFoldLevel(undefined)).toBe(0);
    expect(shownFoldLevel("0")).toBe(0);
    expect(shownFoldLevel("3")).toBe(3);
    expect(shownFoldLevel("1 2 3 4 5")).toBe(5);
    expect(shownFoldLevel("x")).toBe(0);
  });

  it("writes the top bar's values in the form its styles match", () => {
    expect(topBarFoldValue(0)).toBe("0");
    expect(topBarFoldValue(1)).toBe("1");
    expect(topBarFoldValue(3)).toBe("1 2 3");
  });
});
