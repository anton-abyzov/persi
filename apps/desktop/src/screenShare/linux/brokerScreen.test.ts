/**
 * 2018: a picture under way when the banner is drawn again is not to be sent, and is no lock. One
 * under way when the session changed is refused as a lock, even when all looks as before again.
 */
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { ToBrokerMessage } from "./brokerMessages.ts";
import { BrokerScreen } from "./brokerScreen.ts";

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
