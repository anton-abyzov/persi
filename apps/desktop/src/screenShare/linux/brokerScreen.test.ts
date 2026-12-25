/**
 * 2018: a picture under way when the banner is drawn again is not to be sent, and is no lock. One
 * under way when the session changed is refused as a lock, even when all looks as before again.
 */
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { ToBrokerMessage } from "./brokerMessages.ts";
import { BrokerScreen, COVER_MS } from "./brokerScreen.ts";

const DISPLAY = {
  id: "card1-DP-1",
  label: "Studio Display",
  primary: true,
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  scale: 1,
};

describe("a picture under way on Linux", () => {
  let asked: Array<Extract<ToBrokerMessage, { t: "capture" }>>;
  let screen: BrokerScreen;
  const session = (generation: number, locked: boolean, armed = false) =>
    screen.heardSession({ generation, session: "user", locked, armed });
  const answer = (generation: number) =>
    screen.heardPicture({
      header: {
        id: asked.at(-1)!.id,
        kind: "frame",
        generation,
        width: 1280,
        height: 720,
        digest: "d",
        nonBlack: true,
        grabMs: 4,
        encodeMs: 6,
        quality: 60,
      },
      jpeg: Uint8Array.of(1),
    });
  beforeEach(() => {
    asked = [];
    screen = new BrokerScreen(
      { send: (message) => void (message.t === "capture" && asked.push(message)) },
      () => () => {},
    );
    screen.heardDisplays({ displays: [DISPLAY], reason: null });
    session(7, false);
  });

  it("is out of date, not locked, once the banner is drawn again", async () => {
    const before = screen.generation();
    const look = screen.grab(DISPLAY.id);
    screen.invalidate();
    answer(7);
    expect((await look).kind).toBe("frame");
    expect(screen.generation()).not.toBe(before);
  });

  it("is not locked either when only the promise to lock again changed", async () => {
    const look = screen.grab(DISPLAY.id);
    session(7, false, true);
    answer(7);
    expect((await look).kind).toBe("frame");
  });

  it("is refused as a lock after one that came and went, with or without a new banner", async () => {
    const before = screen.generation();
    const look = screen.grab(DISPLAY.id);
    screen.invalidate();
    session(8, true);
    session(9, false);
    answer(9);
    expect((await look).kind).toBe("locked");
    expect(screen.generation()).not.toBe(before);
  });
});

describe("the first moment after a lock on Linux", () => {
  const LOCK_LOOK = { previousDigest: null, lockScreenView: true, viewport: null } as const;
  const start = () => {
    const captures: string[] = [];
    const timers: Array<{ ms: number; run: () => void; on: boolean }> = [];
    const screen = new BrokerScreen(
      { send: (message) => void (message.t === "capture" && captures.push(message.want)) },
      (ms, run) => {
        const timer = { ms, run, on: true };
        timers.push(timer);
        return () => {
          timer.on = false;
        };
      },
    );
    screen.heardDisplays({ displays: [DISPLAY], reason: null });
    const session = (generation: number, locked: boolean) =>
      screen.heardSession({ generation, session: "user", locked, armed: false });
    session(1, false);
    const covers = () => timers.filter(({ ms }) => ms === COVER_MS);
    return { screen, session, captures, covers };
  };

  it("asks for no picture while the desktop may still show, and for one after that", async () => {
    const { screen, session, captures, covers } = start();
    session(2, true);
    expect(await screen.grab(DISPLAY.id, LOCK_LOOK)).toEqual({ kind: "locked", picture: false });
    expect(captures).toEqual([]);
    covers()[0]!.run();
    void screen.grab(DISPLAY.id, LOCK_LOOK);
    expect(captures).toEqual(["lock"]);
  });

  it("does not wait again when a locked session only changes otherwise", () => {
    const { session, covers } = start();
    session(2, true);
    session(3, true);
    expect(covers()).toHaveLength(1);
  });

  it("waits the whole time again after a second lock, and never holds the desktop", () => {
    const { screen, session, captures, covers } = start();
    session(2, true);
    session(3, false);
    void screen.grab(DISPLAY.id);
    expect(captures).toEqual(["desktop"]);
    session(4, true);
    expect(covers().map(({ on }) => on)).toEqual([false, true]);
    void screen.grab(DISPLAY.id, LOCK_LOOK);
    expect(captures).toEqual(["desktop"]);
  });
});
