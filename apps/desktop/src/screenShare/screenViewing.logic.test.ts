import { describe, expect, it } from "vite-plus/test";

import { SCREEN_VIEW_GONE_MS, ScreenViewingRegistry } from "./screenViewing.logic.ts";

const A = "token-aaaaaaaa";
const B = "token-bbbbbbbb";

describe("ScreenViewingRegistry", () => {
  it("keeps computer use paused until the last of two views in one window ends", () => {
    const registry = new ScreenViewingRegistry();
    expect(registry.begin(1, A, "mac-a").kind).toBe("ok");
    expect(registry.begin(1, B, "mac-b").kind).toBe("ok");
    registry.end(1, A);
    expect(registry.active()).toBe(true);
    registry.end(1, B);
    expect(registry.active()).toBe(false);
  });

  it("treats a repeated start or end of one view as one", () => {
    const registry = new ScreenViewingRegistry();
    registry.begin(1, A, "mac-a");
    expect(registry.begin(1, A, "mac-a").kind).toBe("ok");
    registry.end(1, A);
    registry.end(1, A);
    expect(registry.active()).toBe(false);
    expect(registry.begin(1, A, "mac-a").kind).toBe("ok");
    expect(registry.begin(1, A, "mac-b").kind).toBe("invalid");
  });

  it("refuses tokens and machine ids it cannot trust", () => {
    const registry = new ScreenViewingRegistry();
    expect(registry.begin(1, "short", "mac-a").kind).toBe("invalid");
    expect(registry.begin(1, A, "").kind).toBe("invalid");
    expect(registry.begin(1, A, "mac-a/../x y").kind).toBe("invalid");
    expect(registry.begin(1, 42, "mac-a").kind).toBe("invalid");
    expect(registry.active()).toBe(false);
  });

  it("sends a second view of the same machine to the window that shows it", () => {
    const registry = new ScreenViewingRegistry();
    registry.begin(1, A, "mac-a");
    expect(registry.begin(2, B, "mac-a")).toEqual({ kind: "elsewhere", owner: 1 });
    expect(registry.begin(1, B, "mac-a")).toEqual({ kind: "elsewhere", owner: 1 });
    expect(registry.begin(2, B, "mac-b").kind).toBe("ok");
  });

  it("drops a page's views when it reloads or crashes", () => {
    const registry = new ScreenViewingRegistry();
    registry.begin(1, A, "mac-a");
    registry.dropViews(1);
    expect(registry.active()).toBe(false);
    expect(registry.ownerOf("mac-a")).toBeUndefined();
  });

  it("counts a viewer window from creation to close whatever its page says", () => {
    const registry = new ScreenViewingRegistry();
    registry.holdWindow(7, "mac-a");
    expect(registry.active()).toBe(true);
    expect(registry.begin(7, A, "mac-a").kind).toBe("ok");
    registry.end(7, A);
    registry.dropViews(7);
    expect(registry.active()).toBe(true);
    expect(registry.begin(1, B, "mac-a")).toEqual({ kind: "elsewhere", owner: 7 });
    registry.release(7);
    expect(registry.active()).toBe(false);
  });

  it("writes the last noted receipt of a view that goes away without ending, once (1519)", () => {
    const kept: Array<unknown> = [];
    const registry = new ScreenViewingRegistry();
    registry.keepReceipts((receipt) => kept.push(receipt));
    registry.begin(1, A, "mac-a");
    expect(registry.note(1, A, { frames: 1 })).toBe(true);
    expect(registry.note(1, A, { frames: 2 })).toBe(true);
    // Not this window's view, or not a view at all: nothing kept.
    expect(registry.note(2, A, { frames: 9 })).toBe(false);
    expect(registry.note(1, B, { frames: 9 })).toBe(false);
    registry.release(1);
    registry.release(1);
    expect(kept).toEqual([{ frames: 2 }]);
  });

  it("gives back the noted receipt when the view ends, and keeps no copy to write later", () => {
    const kept: Array<unknown> = [];
    const registry = new ScreenViewingRegistry();
    registry.keepReceipts((receipt) => kept.push(receipt));
    registry.begin(1, A, "mac-a");
    registry.note(1, A, { frames: 3 });
    expect(registry.end(1, A)).toEqual({ frames: 3 });
    expect(registry.end(1, A)).toBeUndefined();
    registry.release(1);
    expect(kept).toEqual([]);
  });

  it("writes the noted receipt of a page that reloads", () => {
    const kept: Array<unknown> = [];
    const registry = new ScreenViewingRegistry();
    registry.keepReceipts((receipt) => kept.push(receipt));
    registry.begin(1, A, "mac-a");
    registry.note(1, A, { frames: 4 });
    registry.dropViews(1);
    expect(kept).toEqual([{ frames: 4 }]);
    expect(registry.note(1, A, { frames: 5 })).toBe(false);
  });

  it("keeps a receipt from the moment a view is accepted, whichever of end and teardown comes first", () => {
    const seed = { frames: 0 };
    // Teardown before the page noted anything, and an end that comes after it.
    const kept: Array<unknown> = [];
    const registry = new ScreenViewingRegistry();
    registry.keepReceipts((receipt) => kept.push(receipt));
    expect(registry.begin(1, A, "mac-a", seed).kind).toBe("ok");
    registry.release(1);
    expect(registry.holds(1, A)).toBe(false);
    expect(registry.end(1, A)).toBeUndefined();
    expect(kept).toEqual([seed]);
    // An end first: the seed comes back to be written, and teardown writes nothing more.
    expect(registry.begin(2, B, "mac-b", seed).kind).toBe("ok");
    expect(registry.end(2, B)).toEqual(seed);
    registry.release(2);
    expect(kept).toEqual([seed]);
    // A note replaces the seed.
    expect(registry.begin(3, A, "mac-a", seed).kind).toBe("ok");
    registry.note(3, A, { frames: 8 });
    registry.dropViews(3);
    expect(kept).toEqual([seed, { frames: 8 }]);
  });

  it("keeps no seed for a view it did not accept", () => {
    const kept: Array<unknown> = [];
    const registry = new ScreenViewingRegistry();
    registry.keepReceipts((receipt) => kept.push(receipt));
    registry.begin(1, A, "mac-a");
    expect(registry.begin(2, B, "mac-a", { frames: 0 }).kind).toBe("elsewhere");
    registry.release(2);
    expect(kept).toEqual([]);
  });

  it("closes every view and window, and answers once none is counted (2034)", async () => {
    const registry = new ScreenViewingRegistry();
    expect(await registry.closeAll(10)).toBe(true);
    registry.begin(1, A, "mac-a");
    registry.holdWindow(2, "mac-b");
    const asked: unknown[] = [];
    registry.closeWith((owners) => {
      asked.push(...owners);
      queueMicrotask(() => {
        registry.end(1, A);
        registry.release(2);
      });
    });
    expect(await registry.closeAll(1_000)).toBe(true);
    expect(asked).toEqual([
      { owner: 1, tokens: [A] },
      { owner: 2, tokens: [] },
    ]);
    expect(registry.active()).toBe(false);
  });

  it("answers false when a view is still counted at the deadline (2034)", async () => {
    const registry = new ScreenViewingRegistry();
    registry.begin(1, A, "mac-a");
    let fire = () => {};
    const waiting = registry.closeAll(1_500, {
      now: () => 0,
      after: (ms, run) => {
        expect(ms).toBe(1_500);
        fire = run;
        return () => {};
      },
    });
    fire();
    expect(await waiting).toBe(false);
    expect(registry.active()).toBe(true);
  });

  it("keeps closing until the last picture is off the screen, and answers late as false (2034)", async () => {
    const registry = new ScreenViewingRegistry();
    let now = 0;
    const timers: Array<{ ms: number; run: () => void }> = [];
    const clock = {
      now: () => now,
      after: (ms: number, run: () => void) => {
        timers.push({ ms, run });
        return () => {};
      },
    };
    registry.begin(1, A, "mac-a");
    const answers: boolean[] = [];
    const first = registry.closeAll(1_500, clock).then((closed) => answers.push(closed));
    // A page that reloads says its view ended while its picture is still there.
    registry.dropViews(1);
    await Promise.resolve();
    expect(answers).toEqual([]);
    expect(registry.closing).toBe(true);
    expect(timers.at(-1)?.ms).toBe(SCREEN_VIEW_GONE_MS);
    timers.at(-1)?.run();
    await first;
    expect(answers).toEqual([true]);
    expect(registry.closing).toBe(false);

    registry.begin(1, A, "mac-a");
    const late = registry.closeAll(1_500, clock);
    now = 1_510;
    registry.end(1, A);
    expect(await late).toBe(false);
  });

  it("counts a closing view as on screen, for a second start too, and says what is left of the wait (2034)", async () => {
    const registry = new ScreenViewingRegistry();
    let now = 0;
    const timers: Array<() => void> = [];
    const clock = {
      now: () => now,
      after: (_ms: number, run: () => void) => {
        timers.push(run);
        return () => {};
      },
    };
    registry.begin(1, A, "mac-a");
    const left: number[] = [];
    registry.closeWith((_asked, remaining) => {
      now += 200;
      left.push(remaining());
      registry.end(1, A);
    });
    const first = registry.closeAll(1_500, clock);
    expect(left).toEqual([1_300]);
    // The view said it ended; its picture may still be there, so no computer action runs yet.
    expect(registry.active()).toBe(false);
    expect(registry.onScreen).toBe(true);
    let second: boolean | undefined;
    const again = registry.closeAll(1_500, clock).then((closed) => (second = closed));
    await Promise.resolve();
    expect(second).toBeUndefined();
    for (const run of timers) run();
    expect(await first).toBe(true);
    expect(await again).toBe(true);
    expect(registry.onScreen).toBe(false);
  });

  it("waits for a viewer window that is still being made (2034)", async () => {
    const registry = new ScreenViewingRegistry();
    const opened = registry.beginOpening();
    registry.closeWith(() => queueMicrotask(opened));
    expect(await registry.closeAll(1_000)).toBe(true);
  });
});
