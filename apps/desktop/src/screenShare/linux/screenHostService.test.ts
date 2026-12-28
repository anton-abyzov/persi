// @effect-diagnostics nodeBuiltinImport:off -- Reads the service's own files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { SCREEN_SHARE_RECORD as R, packScreenShareUnlock } from "@specweave-studio/contracts";
import {
  deviceLongIdOfThumbprint,
  deviceShortIdOfThumbprint,
} from "@specweave-studio/shared/deviceShortId";
import { describe, expect, it } from "vite-plus/test";

import { makeDevice as anyDevice, SID, SID2, type Device } from "../screenShareSession.testkit.ts";
import { parseToWindows } from "./desktopSocket.ts";
import { PASSWORD, screenHost, type ScreenHost } from "./screenHost.testkit.ts";

const LOCK_VIEW = { width: 1280, height: 720, picture: "auto", lockScreen: true };
const press = (n: number) => ({
  displayId: "card1-DP-1",
  n,
  events: [
    { t: "key", code: "KeyA", down: true },
    { t: "key", code: "KeyA", down: false },
  ],
});

/** With the short ID of its own key: the service turns any other away. */
const makeDevice = async (): Promise<Device> => {
  const made = await anyDevice();
  const shortId = deviceShortIdOfThumbprint(made.device.thumbprint)!;
  return { ...made, device: { ...made.device, shortId } };
};

/** A device its owner linked on the server; the lock and login screens need that too. */
const linked = async (): Promise<Device> => {
  const device = await makeDevice();
  return { ...device, device: { ...device.device, linked: true } };
};
type Viewer = NonNullable<Awaited<ReturnType<ScreenHost["view"]>>>;
const unlock = (viewer: Viewer, password: string) =>
  viewer.tellBytes(R.unlock, packScreenShareUnlock(password) as Uint8Array<ArrayBuffer>);
const shows = (viewer: Viewer) => new Set(viewer.frames.map((f) => Buffer.from(f.jpeg).toString()));

describe("the Linux screen service (2018)", () => {
  it("attaches by signature and says what this machine is", async () => {
    const h = await screenHost();
    expect(h.statuses.at(-1)).toMatchObject({
      enabled: true,
      supported: true,
      busy: false,
      // 2081: it answers an ask to set up, with "cannot": it has no window for a reminder.
      answersAsks: true,
      readiness: { platform: "linux", screenRecording: true, controlList: "", control: null },
    });
    h.broker.tell({ t: "displays", displays: [], reason: "no_display" });
    await h.settle();
    expect(h.statuses.at(-1)).toMatchObject({
      readiness: { control: "no_display", reason: "no_display" },
    });
  });

  it("shows the desktop after a prompt, the system's dialog and the code, with the banner up", async () => {
    const h = await screenHost();
    const { agent, windows } = await h.desktop();
    const device = await makeDevice();
    const viewer = (await h.view(device, false))!;
    expect(h.broker.told(agent, "windows_needed").at(-1)).toEqual({
      t: "windows_needed",
      on: true,
    });
    expect(h.broker.asked).toEqual([]);
    h.broker.say(windows, { t: "answer", sid: SID, answer: "once" });
    await h.settle();
    const shortId = deviceLongIdOfThumbprint(device.device.thumbprint);
    expect(h.broker.asked).toMatchObject([
      { action: "view", device: "Work laptop", shortId, once: true },
    ]);
    expect(h.broker.captures).toEqual([]);
    await viewer.tell(R.confirmCode, { code: viewer.code });
    await h.advance(500);
    await viewer.drain();
    const live = viewer.states.find((state) => state.phase === "live");
    expect(live).toMatchObject({ platform: "linux", features: expect.any(Array) });
    const { features } = live as unknown as { features: Array<string> };
    for (const missing of ["actions", "text", "fn", "window_keys", "gestures"])
      expect(features).not.toContain(missing);
    expect(features).toContain("keys2");
    expect(shows(viewer)).toEqual(new Set(["picture of the desktop"]));
    expect(h.store.grants).toEqual([]);
  });

  it("turns away a device under another key's short ID, before anyone is asked", async () => {
    const device = await makeDevice();
    const h = await screenHost();
    await h.desktop();
    const named = { ...device, device: { ...device.device, shortId: "2222" } };
    expect(await h.view(named)).toBeNull();
    expect(h.closes).toEqual([{ sid: SID, reason: "handshake_failed" }]);
    expect(h.broker.asked).toEqual([]);
  });

  it("asks the system about a lasting permission in other words than about one time", async () => {
    const h = await screenHost();
    const { windows } = await h.desktop();
    await h.view(await makeDevice());
    h.broker.say(windows, { t: "answer", sid: SID, answer: "always" });
    await h.settle();
    expect(h.broker.asked).toMatchObject([{ action: "view", once: false }]);
  });

  it("gives control without unlock when only the second dialog is refused", async () => {
    const device = await linked();
    const { thumbprint } = device.device;
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    h.broker.person = null;
    h.broker.say(windows, { t: "answer", sid: SID, answer: "always", unlock: true });
    await h.settle();
    h.broker.tell({ t: "ask_answer", id: h.broker.asked.at(-1)!.id, result: "approved" });
    await h.settle();
    expect(h.broker.asked.map(({ action }) => action)).toEqual(["control", "unlock"]);
    h.broker.tell({ t: "ask_answer", id: h.broker.asked.at(-1)!.id, result: "denied" });
    await h.settle();
    await viewer.drain();
    expect(viewer.controls.at(-1)).toMatchObject({ mode: "controlling" });
    expect(h.store.hasControlGrant(thumbprint)).toBe(true);
    expect(h.store.hasUnlockGrant(thumbprint)).toBe(false);
  });

  it.each(["silent", "denied", "unavailable"] as const)(
    "a system dialog that ends %s allows nothing",
    async (result) => {
      const h = await screenHost();
      h.broker.person = result;
      const { windows } = await h.desktop();
      await h.view(await makeDevice());
      for (let click = 0; click < 3; click += 1) {
        h.broker.say(windows, { t: "answer", sid: SID, answer: "always" });
        await h.advance(4_000);
      }
      expect(h.broker.asked).toHaveLength(3);
      expect(h.broker.captures).toEqual([]);
      expect(h.store.grants).toEqual([]);
      expect(h.closes).toEqual([{ sid: SID, reason: "denied" }]);
    },
  );

  it("sends no picture and ends when the banner is never drawn", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    h.broker.draws = false;
    await h.desktop();
    const viewer = (await h.view(device))!;
    await h.advance(60_000);
    expect(viewer.frames).toEqual([]);
    expect(h.broker.captures).toEqual([]);
    expect(h.closes).toEqual([{ sid: SID, reason: "banner_lost" }]);
  });

  it("counts only the banner it asked for, and ends when the windows program goes", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    h.broker.draws = false;
    const { windows } = await h.desktop();
    await h.view(device);
    const { id } = h.broker.told(windows, "banner").at(-1) as { id: number };
    h.broker.say(windows, { t: "banner_ready", id: id + 1 });
    await h.advance(1_000);
    expect(h.broker.captures).toEqual([]);
    h.broker.say(windows, { t: "banner_ready", id });
    await h.advance(1_000);
    expect(h.broker.captures.length).toBeGreaterThan(0);
    h.broker.disconnect(windows);
    await h.settle();
    expect(h.closes).toEqual([{ sid: SID, reason: "banner_lost" }]);
  });

  it("shows nothing after a display came until the banner was drawn again", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    const viewer = (await h.view(device))!;
    await h.advance(1_000);
    await viewer.tell(R.frameReceived, { seq: 1 });
    const before = h.broker.told(windows, "banner").at(-1) as { id: number };
    h.broker.draws = false;
    h.broker.addDisplay();
    await h.settle();
    const looks = h.broker.captures.length;
    await h.advance(2_000);
    expect(h.broker.captures).toHaveLength(looks);
    const { id, displays } = h.broker.told(windows, "banner").at(-1) as {
      id: number;
      displays: number;
    };
    expect(displays).toBe(2);
    expect(id).toBeGreaterThan(before.id);
    h.broker.say(windows, { t: "banner_ready", id });
    await h.advance(2_000);
    expect(h.broker.captures.length).toBeGreaterThan(looks);
    expect(h.closes).toEqual([]);
  });

  it("asks for the banners again when the same displays are joined or mirrored", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    const viewer = (await h.view(device))!;
    await h.advance(1_000);
    await viewer.tell(R.frameReceived, { seq: 1 });
    const asked = () =>
      h.broker.told(windows, "banner").map((banner) => (banner as { displays: number }).displays);
    h.broker.addDisplay();
    await h.settle();
    expect(asked().at(-1)).toBe(2);
    h.broker.draws = false;
    h.broker.addDisplay(true);
    await h.settle();
    expect(asked().at(-1)).toBe(1);
    const looks = h.broker.captures.length;
    await h.advance(2_000);
    expect(h.broker.captures).toHaveLength(looks);
    h.broker.draws = true;
    h.broker.addDisplay();
    await h.settle();
    expect(asked().at(-1)).toBe(2);
    const count = asked().length;
    h.broker.addDisplay();
    await h.settle();
    expect(asked()).toHaveLength(count);
    await h.advance(2_000);
    expect(h.broker.captures.length).toBeGreaterThan(looks);
    expect(h.closes).toEqual([]);
  });

  it("numbers the displays anew when one takes another's place, not for new words", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    const viewer = (await h.view(device))!;
    await h.advance(1_000);
    await viewer.tell(R.frameReceived, { seq: 1 });
    const last = () => {
      const message = parseToWindows(h.broker.told(windows, "banner").at(-1));
      if (message?.t !== "banner") throw new Error("not a banner the windows program takes");
      return message;
    };
    const first = last();
    h.broker.swapDisplay();
    await h.settle();
    const second = last();
    expect(second.id).toBeGreaterThan(first.id);
    expect(second.displays).toBe(first.displays);
    expect(second.set).not.toBe(first.set);
    h.broker.swapDisplay();
    await h.settle();
    expect(last()).toEqual(second);
    expect(h.closes).toEqual([]);
  });

  it("sends the broker no half of a surrogate pair out of a device's name", async () => {
    const made = await makeDevice();
    const device = { ...made, device: { ...made.device, label: "Phone \ud83d" } };
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    await h.view(device);
    await h.advance(1_000);
    expect(h.broker.told(windows, "banner")).not.toHaveLength(0);
    const settings = h.broker.connect("settings");
    h.broker.say(settings, { t: "get" });
    await h.advance(1_000);
    expect(JSON.stringify(h.broker.told(settings, "state"))).toContain("Phone \ufffd");
    expect(h.exits).toEqual([]);
  });

  it("answers Settings about a permission only once the person has", async () => {
    const device = await linked();
    const { thumbprint } = device.device;
    const h = await screenHost({ grants: { device, control: true } });
    h.broker.person = null;
    const settings = h.broker.connect("settings");
    h.broker.say(settings, { t: "set_unlock", thumbprint, on: true });
    await h.advance(5_000);
    expect(h.broker.told(settings, "state")).toEqual([]);
    h.broker.tell({ t: "ask_answer", id: h.broker.asked.at(-1)!.id, result: "approved" });
    await h.advance(1_000);
    expect(h.broker.told(settings, "state").at(-1)).toMatchObject({
      state: { unlockGrants: [{ thumbprint }] },
    });
  });

  it("passes input only after control was approved and the banner says so", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    const { windows } = await h.desktop();
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    await viewer.tell(R.input, press(1));
    expect(h.broker.posted).toEqual([]);
    h.broker.say(windows, { t: "answer", sid: SID, answer: "always", unlock: true });
    await h.settle();
    // One dialog for each permission: neither is given under the other's name.
    expect(h.broker.asked.map(({ action }) => action)).toEqual(["control", "unlock"]);
    await viewer.drain();
    expect(viewer.controls.at(-1)).toMatchObject({ mode: "controlling" });
    expect(h.broker.told(windows, "banner").at(-1)).toMatchObject({ view: { controlling: true } });
    await viewer.tell(R.input, press(2));
    expect(h.broker.posted).toEqual(["down:KeyA", "up:KeyA"]);
    expect(h.store.hasUnlockGrant(device.device.thumbprint)).toBe(true);
  });

  it("unlocks from the lock screen, waits for the banner, and Stop locks again", async () => {
    const device = await linked();
    const h = await screenHost({ grants: { device, control: true, unlock: true } });
    const { windows } = await h.desktop();
    h.broker.show("user", true);
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    await h.advance(2_000);
    await viewer.drain();
    expect(shows(viewer)).toEqual(new Set(["picture of the lock"]));
    // The next picture waits until this one was drawn.
    await viewer.tell(R.frameReceived, { seq: 1 });
    // Ordinary keys never reach a locked screen.
    await viewer.tell(R.input, press(1));
    expect(h.broker.posted).toEqual([]);
    h.broker.draws = false;
    const looks = h.broker.captures.length;
    await unlock(viewer, PASSWORD);
    await h.advance(1_000);
    expect(h.broker.locked).toBe(false);
    expect(h.broker.captures.slice(looks).filter(({ want }) => want === "desktop")).toEqual([]);
    await viewer.tell(R.input, press(2));
    expect(h.broker.posted).toEqual([]);
    const banner = h.broker.told(windows, "banner").at(-1) as { id: number };
    expect(banner).toMatchObject({ view: { unlocked: true } });
    h.broker.say(windows, { t: "banner_ready", id: banner.id });
    await h.advance(1_000);
    await viewer.drain();
    expect(shows(viewer)).toEqual(new Set(["picture of the lock", "picture of the desktop"]));
    await viewer.tell(R.input, press(3));
    expect(h.broker.posted).toEqual(["down:KeyA", "up:KeyA"]);
    h.broker.say(windows, { t: "stop" });
    await h.advance(3_000);
    expect(h.closes).toEqual([{ sid: SID, reason: "stopped_at_machine" }]);
    expect(h.broker.locked).toBe(true);
    expect(h.store.audit.flatMap((row) => row.lock ?? []).map(({ event }) => event)).toContain(
      "relocked",
    );
  });

  it("keeps failed Unlocks across a restart, and pauses at the third", async () => {
    const device = await linked();
    const first = await screenHost({ grants: { device, control: true, unlock: true } });
    first.broker.show("user", true);
    const wrong = async (h: ScreenHost, sid: string, tries: number) => {
      const viewer = (await h.view(device, true, sid))!;
      await viewer.tell(R.viewport, LOCK_VIEW);
      await viewer.tell(R.controlRequest, {});
      for (let attempt = 0; attempt < tries; attempt += 1) {
        await unlock(viewer, "wrong");
        await h.advance(10_000);
      }
      await viewer.drain();
      return viewer;
    };
    await wrong(first, SID, 2);
    await first.service.stop();
    const again = await screenHost({ dir: first.dir, now: first.now() });
    again.broker.show("user", true);
    const viewer = await wrong(again, SID2, 1);
    expect(viewer.states.at(-1)).toMatchObject({ lockScreen: { state: "paused" } });
    await unlock(viewer, PASSWORD);
    expect(again.broker.lines.filter(({ t }) => t === "unlock")).toHaveLength(1);
    expect(again.broker.locked).toBe(true);
  });

  it("takes a lock that opened by itself for nobody's Unlock", async () => {
    const device = await linked();
    const h = await screenHost({ grants: { device, control: true, unlock: true } });
    const { windows } = await h.desktop();
    h.broker.show("user", true);
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await unlock(viewer, "wrong");
      await h.advance(10_000);
    }
    // Someone unlocks at the machine, or a program only says so.
    h.broker.show("user", false);
    await h.advance(3_000);
    const events = () =>
      h.store.audit.flatMap((row) => row.lock ?? []).map(({ event }) => event as string);
    expect(events()).not.toContain("unlock_ok");
    expect(h.broker.told(windows, "banner").at(-1)).not.toMatchObject({ view: { unlocked: true } });
    // The two tries still count: the next wrong one pauses.
    h.broker.show("user", true);
    await h.advance(1_000);
    await unlock(viewer, "wrong");
    await h.advance(10_000);
    await viewer.drain();
    expect(viewer.states.at(-1)).toMatchObject({ lockScreen: { state: "paused" } });
    // Nothing was opened from here, so leaving locks nothing.
    h.broker.show("user", false);
    await h.advance(3_000);
    h.broker.say(windows, { t: "stop" });
    await h.advance(3_000);
    expect(h.broker.locked).toBe(false);
  });

  it("keeps a view through a display that changes while no session is in front", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    await h.desktop();
    const viewer = (await h.view(device))!;
    await h.advance(1_000);
    await viewer.tell(R.frameReceived, { seq: 1 });
    h.broker.show("none");
    h.broker.addDisplay();
    await h.advance(1_000);
    expect(h.closes).toEqual([]);
    const looks = h.broker.captures.length;
    h.broker.show("user");
    await h.advance(3_000);
    expect(h.closes).toEqual([]);
    expect(h.broker.captures.length).toBeGreaterThan(looks);
  });

  it("types no password when the attempt cannot be written, or the kept ones do not read", async () => {
    const device = await linked();
    const grants = { device, control: true, unlock: true } as const;
    const tried = async (h: ScreenHost) => {
      h.broker.show("user", true);
      const viewer = (await h.view(device))!;
      await viewer.tell(R.viewport, LOCK_VIEW);
      await viewer.tell(R.controlRequest, {});
      await unlock(viewer, PASSWORD);
      return h.broker.lines.filter(({ t }) => t === "unlock").length;
    };
    const unwritable = await screenHost({ grants, attempts: "unwritable" });
    expect(await tried(unwritable)).toBe(0);
    NodeFS.writeFileSync(NodePath.join(unwritable.dir, "attempts.json"), "{");
    expect(await tried(await screenHost({ dir: unwritable.dir }))).toBe(0);
  });

  it("gives the login screen only to a device allowed there, and locks after a sign-in", async () => {
    const device = await linked();
    const without = await screenHost({ grants: { device, control: true, unlock: true } });
    without.broker.show("greeter");
    await without.view(device);
    await without.advance(1_000);
    expect(without.closes).toEqual([{ sid: SID, reason: "denied" }]);
    expect(without.broker.captures).toEqual([]);

    const h = await screenHost({
      grants: { device, control: true, unlock: true, login: true },
    });
    h.broker.show("greeter");
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    await h.advance(1_000);
    await viewer.drain();
    expect(shows(viewer)).toEqual(new Set(["picture of the login"]));
    expect(viewer.states.at(-1)).toMatchObject({ loginScreen: true });
    await viewer.tell(R.input, press(1));
    expect(h.broker.posted).toEqual(["down:KeyA", "up:KeyA"]);

    // The desktop starts: no picture and no input until its banner is drawn, however slow it is.
    h.broker.show("user");
    await h.advance(30_000);
    await viewer.tell(R.frameReceived, { seq: 1 });
    expect(h.broker.captures.filter(({ want }) => want === "desktop")).toEqual([]);
    await viewer.tell(R.input, press(2));
    expect(h.broker.posted).toHaveLength(2);
    const { windows } = await h.desktop();
    await h.advance(1_000);
    expect(h.broker.captures.filter(({ want }) => want === "desktop").length).toBeGreaterThan(0);
    h.broker.say(windows, { t: "stop" });
    await h.advance(3_000);
    expect(h.broker.locked).toBe(true);
  });

  it("ends when somebody else signs in at the login screen", async () => {
    const device = await linked();
    const h = await screenHost({ grants: { device, control: true, unlock: true, login: true } });
    h.broker.show("greeter");
    await h.view(device);
    h.broker.show("other");
    await h.advance(1_000);
    expect(h.closes).toEqual([{ sid: SID, reason: "busy" }]);
    expect(h.broker.captures.filter(({ want }) => want !== "login")).toEqual([]);
  });

  it("gives a hostile Settings nothing without a person, and takes away at once", async () => {
    const device = await linked();
    const { thumbprint } = device.device;
    const h = await screenHost({ grants: { device, control: true } });
    h.broker.person = "silent";
    const settings = h.broker.connect("settings");
    h.broker.say(settings, { t: "set_unlock", thumbprint, on: true });
    h.broker.say(settings, { t: "set_login", thumbprint, on: true });
    await h.advance(1_000);
    expect(h.broker.asked).toHaveLength(1);
    expect(h.store.unlockGrants).toEqual([]);
    expect(h.store.loginGrants).toEqual([]);
    const { state } = h.broker.told(settings, "state").at(-1) as { state: object };
    expect(state).toMatchObject({ platform: "linux", systemService: "on", enabled: true });
    // It cannot answer for the prompt or say that a banner is drawn: only its own words are read.
    h.broker.say(settings, { t: "banner_ready", id: 1 });
    await h.settle();
    expect(h.broker.programs.has(settings)).toBe(false);

    const real = h.broker.connect("settings");
    h.broker.say(real, { t: "remove_grant", thumbprint });
    await h.settle();
    expect(h.store.controlGrants).toEqual([]);
    expect(h.broker.asked).toHaveLength(1);
  });

  it("turns off from Settings: ends the session, locks again, then tells the broker", async () => {
    const device = await linked();
    const h = await screenHost({ grants: { device, control: true, unlock: true } });
    await h.desktop();
    h.broker.show("user", true);
    const viewer = (await h.view(device))!;
    await viewer.tell(R.viewport, LOCK_VIEW);
    await viewer.tell(R.controlRequest, {});
    await unlock(viewer, PASSWORD);
    await h.settle();
    expect(h.broker.locked).toBe(false);
    h.broker.say(h.broker.connect("settings"), { t: "off" });
    await h.advance(10_000);
    expect(h.closes).toEqual([{ sid: SID, reason: "turned_off" }]);
    expect(h.broker.locked).toBe(true);
    const kinds = h.broker.got.map(({ t }) => t);
    expect(kinds.filter((t) => t === "hosting_off")).toHaveLength(1);
    expect(kinds.lastIndexOf("control_close")).toBeLessThan(kinds.indexOf("hosting_off"));
  });

  it("ends its sessions and itself, not cleanly, when the broker is lost", async () => {
    const device = await makeDevice();
    const h = await screenHost({ grants: { device } });
    await h.desktop();
    await h.view(device);
    h.broker.crash();
    await h.advance(1_000);
    expect(h.closes).toEqual([{ sid: SID, reason: "app_quit" }]);
    expect(h.exits).toEqual([1]);
  });
});
