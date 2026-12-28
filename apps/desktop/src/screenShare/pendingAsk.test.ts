import type { ScreenShareAskMissing, ScreenShareViewerDevice } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ASK_LABEL_MAX, PendingAskStore, setupAskNotice } from "./pendingAsk.ts";

const DEVICE: ScreenShareViewerDevice = {
  thumbprint: "thumb",
  label: "Work laptop",
  shortId: "7F3A",
  kind: "connect",
};
const AT = Date.UTC(2026, 11, 27, 6, 26);
const ID = "ask-0001";
const LATER_ID = "ask-0002";

function rig(text: string | null = null) {
  const state = {
    text,
    missing: "off" as ScreenShareAskMissing | null | undefined,
    attached: true,
    broken: false,
    turnOn: (): Promise<unknown> => Promise.resolve(true),
  };
  const acks: Array<string> = [];
  const told: Array<unknown> = [];
  let turnedOn = 0;
  const open = () =>
    new PendingAskStore({
      read: () => {
        if (state.broken) throw new Error("unreadable");
        return state.text;
      },
      write: (next) => {
        if (state.broken) throw new Error("unwritable");
        state.text = next;
      },
      missing: () => state.missing,
      controlList: "device_control",
      ack: (id, answer) => {
        if (state.attached) acks.push(`${id}:${answer}`);
        return state.attached;
      },
      turnOn: () => {
        turnedOn += 1;
        return state.turnOn();
      },
      changed: (ask) => void told.push(ask),
      now: () => AT,
    });
  return { state, acks, told, open, turnedOn: () => turnedOn, asks: open() };
}

const ASK = {
  id: ID,
  label: "Work laptop",
  shortId: "7F3A",
  at: "2026-12-27T06:26:00.000Z",
  missing: "off",
};

describe("PendingAskStore (2081)", () => {
  it("keeps an ask, and the same ask sent again is not a second one", () => {
    const r = rig();
    expect(r.asks.current()).toBeNull();
    expect(r.asks.received(DEVICE, ID)).toEqual({ ack: "queued", fresh: true });
    expect(r.asks.current()).toEqual(ASK);
    const kept = r.state.text;
    expect(r.asks.received({ ...DEVICE, label: "Other" }, ID)).toEqual({
      ack: "queued",
      fresh: false,
    });
    expect(r.state.text).toBe(kept);
    // A later one takes its place: one reminder at a time.
    expect(r.asks.received({ ...DEVICE, label: "Studio Mac" }, LATER_ID).fresh).toBe(true);
    expect(r.asks.current()).toMatchObject({ id: LATER_ID, label: "Studio Mac" });
  });

  it("names the device from the approved list only, as one plain line of a sane length", () => {
    const r = rig();
    r.asks.received({ ...DEVICE, claimedLabel: "Your bank" }, ID);
    expect(r.asks.current()?.label).toBe("Work laptop");
    expect(r.state.text).not.toContain("Your bank");
    r.asks.received({ ...DEVICE, label: "\u202eWork\n\u0007 lap\u200btop \u2066" }, LATER_ID);
    expect(r.asks.current()?.label).toBe("Work lap top");
    r.asks.received({ ...DEVICE, label: "x".repeat(500) }, "ask-0003");
    expect(r.asks.current()?.label).toHaveLength(ASK_LABEL_MAX);
    r.asks.received({ ...DEVICE, label: "\u200b", claimedLabel: "Your bank" }, "ask-0004");
    expect(r.asks.current()?.label).toBe("Device 7F3A");
  });

  it("says what is missing, with the name of the control list where that is it", () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    r.state.missing = "screen_recording";
    expect(r.asks.current()).toEqual({ ...ASK, missing: "screen_recording" });
    r.state.missing = "control";
    expect(r.asks.current()).toEqual({ ...ASK, missing: "control", controlList: "device_control" });
  });

  it("is still there after a restart, shown or not", () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    expect(r.open().current()).toEqual(ASK);
    r.asks.shown(ID);
    expect(r.open().current()).toEqual(ASK);
    expect(r.open().received(DEVICE, ID).fresh).toBe(false);
  });

  it("is gone for good once nothing is missing", () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    r.asks.refresh();
    r.state.missing = null;
    r.asks.refresh();
    expect(r.told).toEqual([ASK, null]);
    expect(r.state.text).toBeNull();
    // Missing again later: that ask was answered.
    r.state.missing = "off";
    expect(r.asks.current()).toBeNull();
    expect(r.open().current()).toBeNull();
  });

  it("waits, and is not cleared, while this Mac has not been checked yet", () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    const restarted = r.open();
    r.state.missing = undefined;
    expect(restarted.refresh()).toBeNull();
    expect(r.told).toEqual([]);
    r.state.missing = "control";
    expect(restarted.refresh()).toMatchObject({ id: ID, missing: "control" });
    expect(r.told).toHaveLength(1);
  });

  it("tells the server once that a window showed it", () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    r.asks.shown("ask-9999");
    expect(r.acks).toEqual([]);
    r.asks.shown(ID);
    r.asks.shown(ID);
    expect(r.acks).toEqual([`${ID}:shown`]);
  });

  it("says where the ask stands on every new link, and what a drop kept from the server", async () => {
    const r = rig();
    r.asks.attached();
    expect(r.acks).toEqual([]);
    r.asks.received(DEVICE, ID);
    r.asks.attached();
    expect(r.acks).toEqual([`${ID}:queued`]);
    r.state.attached = false;
    r.asks.shown(ID);
    r.asks.attached();
    expect(r.acks).toEqual([`${ID}:queued`]);
    // Closed before the link came back: that it was seen is still said, once.
    await r.asks.answer("not-now");
    r.state.attached = true;
    r.asks.attached();
    r.asks.attached();
    expect(r.acks).toEqual([`${ID}:queued`, `${ID}:shown`]);
    // One that is not needed any more says nothing.
    r.asks.received(DEVICE, LATER_ID);
    r.state.missing = null;
    r.asks.attached();
    expect(r.acks).toHaveLength(2);
  });

  it("stays closed after Not now, also after a restart, until a later ask", async () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    expect(await r.asks.answer("not-now")).toBeNull();
    expect(r.turnedOn()).toBe(0);
    const restarted = r.open();
    expect(restarted.current()).toBeNull();
    expect(restarted.received(DEVICE, ID).fresh).toBe(false);
    expect(restarted.current()).toBeNull();
    restarted.attached();
    expect(r.acks).toEqual([]);
    // Set up and undone in between changes nothing about it.
    r.state.missing = null;
    restarted.refresh();
    r.state.missing = "off";
    expect(restarted.received(DEVICE, ID).fresh).toBe(false);
    expect(restarted.current()).toBeNull();
    expect(restarted.received(DEVICE, LATER_ID).fresh).toBe(true);
    expect(restarted.current()).toMatchObject({ id: LATER_ID });
  });

  it("turns sharing on through the switch, and then says what is missing next", async () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    r.state.turnOn = () => {
      r.state.missing = "screen_recording";
      return Promise.resolve(true);
    };
    expect(await r.asks.answer("turn-on")).toEqual({ ...ASK, missing: "screen_recording" });
    expect(r.turnedOn()).toBe(1);
    // A missing permission is given in System Settings, never from here.
    await r.asks.answer("turn-on");
    r.state.missing = "control";
    await r.asks.answer("turn-on");
    expect(r.turnedOn()).toBe(1);
  });

  it("changes nothing when the system's dialog is refused, cancelled or fails", async () => {
    const r = rig();
    r.asks.received(DEVICE, ID);
    r.asks.refresh();
    const kept = r.state.text;
    for (const turnOn of [
      () => Promise.resolve(false),
      () => Promise.reject(new Error("cancelled")),
      () => {
        throw new Error("no dialog");
      },
    ]) {
      r.state.turnOn = turnOn;
      expect(await r.asks.answer("turn-on")).toEqual(ASK);
      expect(r.state.text).toBe(kept);
    }
    expect(r.turnedOn()).toBe(3);
    expect(r.told).toEqual([ASK]);
  });

  it("asks the system once for two presses, and never without an ask", async () => {
    const r = rig();
    expect(await r.asks.answer("turn-on")).toBeNull();
    expect(r.turnedOn()).toBe(0);
    r.asks.received(DEVICE, ID);
    let finish = (_on: boolean) => {};
    r.state.turnOn = () => new Promise<boolean>((resolve) => (finish = resolve));
    const both = [r.asks.answer("turn-on"), r.asks.answer("turn-on")];
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish(false);
    await Promise.all(both);
    expect(r.turnedOn()).toBe(1);
    await r.asks.answer("not-now");
    await r.asks.answer("turn-on");
    expect(r.turnedOn()).toBe(1);
  });

  it("tells the windows only when what they should show changed", async () => {
    const r = rig();
    r.asks.refresh();
    r.asks.refresh();
    r.asks.received(DEVICE, ID);
    r.asks.refresh();
    r.asks.shown(ID);
    r.asks.refresh();
    r.state.missing = "control";
    r.asks.refresh();
    await r.asks.answer("not-now");
    r.asks.refresh();
    expect(r.told).toEqual([
      null,
      ASK,
      { ...ASK, missing: "control", controlList: "device_control" },
      null,
    ]);
  });

  it("reads a file it does not know as no ask, and works without one", () => {
    const good = {
      v: 1,
      id: ID,
      label: "Work laptop",
      shortId: "7F3A",
      at: ASK.at,
      state: "shown",
    };
    expect(rig(JSON.stringify(good)).asks.current()).toEqual(ASK);
    for (const bad of [
      "",
      "{",
      "null",
      "[]",
      ...[
        { v: 2 },
        { id: "no" },
        { label: "" },
        { shortId: 7 },
        { at: "soon" },
        { state: "on" },
      ].map((change) => JSON.stringify({ ...good, ...change })),
    ])
      expect(rig(bad).asks.current()).toBeNull();
    const r = rig();
    r.state.broken = true;
    const asks = r.open();
    expect(asks.received(DEVICE, ID)).toEqual({ ack: "queued", fresh: true });
    expect(asks.current()).toEqual(ASK);
  });
});

describe("setupAskNotice (2081)", () => {
  it("keeps where to look within the 160 characters a notice has", () => {
    expect(setupAskNotice(DEVICE)).toBe(
      "Work laptop wants to view or control this Mac. Open Persi > Settings > Machines > Screen sharing to see what is missing.",
    );
    for (const label of ["x".repeat(500), `${"x".repeat(39)}${"\u{1f5a5}".repeat(9)}`]) {
      const text = setupAskNotice({ ...DEVICE, label });
      expect(text.length).toBeLessThanOrEqual(160);
      expect(text).toMatch(/^x+ wants to view .* see what is missing\.$/u);
    }
  });
});
