import { describe, expect, it } from "vite-plus/test";

import { MAX_ANIMATED_CHANGES, changesToAnimate, type ToneChange } from "./toneMotion";

const change = (
  from: string | null,
  to: string | null,
  className = "sws-dot",
  attribute = "data-tone",
): ToneChange => ({
  target: { classList: { contains: (name: string) => name === className } } as unknown as Element,
  attribute,
  from,
  to,
});

describe("changesToAnimate (1750)", () => {
  it("animates a real state change on a dot or a handover badge and nothing else", () => {
    const dot = change("waiting", "working");
    const badge = change("behind", "ready", "sws-handoff-badge", "data-handoff");
    expect(
      changesToAnimate(
        [
          dot,
          badge,
          change("working", "working"),
          change(null, "working"),
          // A whole row carries the tone too: it must not move.
          change("waiting", "working", "sws-chat-row"),
          change("behind", "ready", "sws-dot", "data-handoff"),
        ],
        false,
      ),
    ).toEqual([dot, badge]);
  });

  it("stays still when asked to and in a bulk update", () => {
    expect(changesToAnimate([change("waiting", "working")], true)).toEqual([]);
    const bulk = Array.from({ length: MAX_ANIMATED_CHANGES + 1 }, () => change("idle", "working"));
    expect(changesToAnimate(bulk, false)).toEqual([]);
  });
});
