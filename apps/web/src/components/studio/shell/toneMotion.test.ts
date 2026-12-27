import { describe, expect, it } from "vite-plus/test";

import { MAX_ANIMATED_CHANGES, changesToAnimate, type ToneChange } from "./toneMotion";

const change = (from: string | null, to: string | null): ToneChange => ({
  target: {} as Element,
  attribute: "data-tone",
  from,
  to,
});

describe("changesToAnimate (1750)", () => {
  it("animates a real state change and nothing else", () => {
    const flipped = change("waiting", "working");
    expect(
      changesToAnimate([flipped, change("working", "working"), change(null, "working")], false),
    ).toEqual([flipped]);
  });

  it("stays still under reduced motion and in a bulk update", () => {
    expect(changesToAnimate([change("waiting", "working")], true)).toEqual([]);
    const bulk = Array.from({ length: MAX_ANIMATED_CHANGES + 1 }, () => change("idle", "working"));
    expect(changesToAnimate(bulk, false)).toEqual([]);
  });
});
