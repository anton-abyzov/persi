import { describe, expect, it } from "vite-plus/test";

import { effortGlyphLevel, effortLevelDescription, effortLevelLabel } from "./EffortGlyph";

describe("effortGlyphLevel", () => {
  it("reads provider spellings and rejects values off the ladder", () => {
    expect(effortGlyphLevel("extra-high")?.bars).toBe(4);
    expect(effortGlyphLevel("minimal")?.bars).toBe(1);
    expect(effortGlyphLevel("none")?.bars).toBe(0);
    expect(effortGlyphLevel("build")).toBeNull();
    expect(effortGlyphLevel(null)).toBeNull();
  });
});

it("names raw provider level ids and keeps real labels", () => {
  expect(effortLevelLabel("medium", "medium")).toBe("Medium");
  expect(effortLevelLabel("xhigh", "xhigh")).toBe("Extra High");
  expect(effortLevelLabel("xhigh", "Extra High")).toBe("Extra High");
  expect(effortLevelLabel("high", "Deep")).toBe("Deep");
});

it("draws the long-running level with its own mark instead of the empty meter", () => {
  expect(effortGlyphLevel("persistent")).toEqual({ bars: 5, mark: "loop" });
  expect(effortLevelLabel("persistent", "persistent")).toBe("Persistent");
  expect(effortLevelDescription("persistent")).toContain("limits faster");
});
