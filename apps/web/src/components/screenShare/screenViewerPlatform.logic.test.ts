/**
 * 2018 AC-09, AC-11, AC-12: viewing and controlling a Linux machine. What goes there at its lock
 * screen, at its login screen and before its banner is up; and which words it gets.
 */
import {
  encodeScreenShareFrame,
  SCREEN_SHARE_RECORD as records,
  SCREEN_SHARE_UNLOCK_EVERY_MS,
  ScreenShareEndReason,
  type ScreenShareInputEvent,
  type ScreenShareSessionState,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  initialScreenViewer,
  reduceScreenViewer as step,
  screenViewerControlBlockWords,
  screenViewerEndWords,
  screenViewerPhaseWords,
  type ScreenViewerEvent,
  type ScreenViewerModel,
} from "./screenViewer.logic";
import {
  screenViewerLockInputReady,
  screenViewerLockKeysReady,
  screenViewerLockWords,
} from "./screenViewerLock.logic";
import { measureDesktopInput } from "./screenViewerMeasure.logic";
import { screenViewerHostPlatform, screenViewerSurface } from "./screenViewerPlatform.logic";

const now = 1_000_000;
const live = {
  phase: "live",
  platform: "linux",
  displays: [{ id: "one", label: "Display", primary: true }],
  displayId: "one",
  features: ["viewport", "control", "control_status", "keys2", "lock_screen"],
  endsAt: now + 60_000,
} as const;
const record = (type: number, payload: unknown): ScreenViewerEvent => ({
  t: "record",
  type,
  data: new TextEncoder().encode(JSON.stringify(payload)),
  now,
});
const hear = (model: ScreenViewerModel, value: ScreenShareSessionState) =>
  step(model, record(records.state, value)).model;
const frame = (seq: number): ScreenViewerEvent => ({
  t: "record",
  type: records.frame,
  now,
  data: encodeScreenShareFrame(
    { seq, displayId: "one", width: 800, height: 600 },
    new Uint8Array([1]),
  ),
});
const down = { t: "key", code: "KeyA", down: true } as const;
const up = { t: "key", code: "KeyA", down: false } as const;
const click = { t: "button", button: "left", x: 0.4, y: 0.6, down: true } as const;
/** The input record this view sends for these events; null when none goes. */
const sent = (model: ScreenViewerModel, ...events: ScreenShareInputEvent[]) => {
  const effect = step(model, { t: "input", displayId: "one", events, n: 7 }).effects.find(
    (each) => each.t === "send" && each.type === records.input,
  );
  return effect?.t === "send" ? effect.body : null;
};
/** Controlling the unlocked desktop, with a picture of it. */
const desktop = (): ScreenViewerModel => {
  let model = step(initialScreenViewer(now, true), {
    t: "handshake",
    code: "012345",
    machineKey: "test-key",
    pinned: true,
  }).model;
  model = step(model, {
    t: "viewport",
    viewport: { width: 800, height: 600, picture: "auto" },
  }).model;
  model = hear(model, live);
  model = step(model, { t: "request_control" }).model;
  model = step(model, record(records.control, { mode: "controlling" })).model;
  return step(model, frame(1)).model;
};

describe("a Linux lock screen", () => {
  it("takes only the password: no key or click goes there, with its picture shown or not", () => {
    const locked = hear(desktop(), { ...live, lockScreen: { state: "locked", picture: true } });
    const shown = step(locked, frame(2)).model;
    expect(shown.hasPicture).toBe(true);
    for (const model of [locked, shown]) {
      expect(sent(model, down)).toBeNull();
      expect(sent(model, click)).toBeNull();
      expect(sent(model, { t: "move", x: 0.5, y: 0.5 })).toBeNull();
      // What was held on the desktop is still let go.
      expect(sent(model, down, up)?.events).toEqual([up]);
      expect(screenViewerLockInputReady(model)).toBe(true);
      expect(screenViewerLockKeysReady(model)).toBe(false);
      expect(step(model, { t: "submit_unlock", now }).effects).toEqual([{ t: "send_unlock" }]);
    }
    // A Mac's lock screen takes keys as before.
    const { platform: _linux, ...mac } = live;
    const onMac = hear(desktop(), { ...mac, lockScreen: { state: "locked", picture: true } });
    expect(sent(onMac, down)?.events).toEqual([down]);
  });

  it("says why an Unlock failed, and that it is paused after the third", () => {
    const tried = step(
      hear(desktop(), { ...live, lockScreen: { state: "locked", picture: false } }),
      { t: "submit_unlock", now },
    ).model;
    const words = (
      lockScreen: NonNullable<Extract<ScreenShareSessionState, { phase: "live" }>["lockScreen"]>,
      at = now + SCREEN_SHARE_UNLOCK_EVERY_MS,
    ) => {
      const waiting = hear(tried, { ...live, lockScreen: { state: "unlocking", picture: false } });
      return screenViewerLockWords(hear(waiting, { ...live, lockScreen }), at)?.status;
    };
    const failed = { state: "still_locked", picture: false } as const;
    expect(words({ ...failed, failure: "wrong_password" })).toContain("not the login password");
    expect(words({ ...failed, failure: "wrong_password" }, now + 1)).toContain("Wait");
    expect(words({ ...failed, failure: "unavailable" })).toContain("could not check");
    expect(words({ ...failed, failure: "a_later_reason" })).toContain("still locked");
    expect(
      words({
        state: "paused",
        picture: false,
        failure: "wrong_password",
        pausedUntil: now + 900_000,
      }),
    ).toContain("paused");
  });
});

describe("a Linux login screen", () => {
  it("takes keys and clicks, unnumbered and untimed, and nothing crosses to the desktop", () => {
    const before = desktop();
    const login = hear(before, { ...live, loginScreen: true });
    // The last picture was of another session.
    expect(login.hasPicture).toBe(false);
    expect(sent(login, down, click)).toEqual({ displayId: "one", events: [down, click] });
    expect(sent(before, down)).toHaveProperty("n", 7);
    expect(measureDesktopInput(login, login)).toBe(false);
    expect(measureDesktopInput(before, before)).toBe(true);
    expect(screenViewerSurface(login)).not.toBe(screenViewerSurface(before));
  });
});

describe("the desktop after an unlock or a sign-in", () => {
  it("waits for the banner: only releases go until the first picture", () => {
    for (const from of [
      hear(desktop(), { ...live, lockScreen: { state: "unlocking", picture: false } }),
      hear(desktop(), { ...live, loginScreen: true }),
      hear(desktop(), { phase: "locked" }),
    ]) {
      // Said twice: a repeated state does not end the wait.
      const waiting = hear(hear(from, live), live);
      expect(screenViewerPhaseWords(waiting.phase, "linux")).toContain("Waiting for the banner");
      expect(sent(waiting, down)).toBeNull();
      expect(sent(waiting, up)?.events).toEqual([up]);
      const shown = step(waiting, frame(3)).model;
      expect(screenViewerPhaseWords(shown.phase, "linux")).toBe("");
      expect(sent(shown, down)?.events).toEqual([down]);
    }
    const { platform: _linux, ...mac } = live;
    const onMac = hear(hear(desktop(), { phase: "locked" }), mac);
    expect(sent(onMac, down)?.events).toEqual([down]);
  });
});

describe("words for a Linux machine", () => {
  const MAC_ONLY = /Mac\b|System Settings|Privacy|Accessibility|Dock|Touch ID|\{permission\}/;

  it("never sends a person to a macOS setting", () => {
    for (const reason of ScreenShareEndReason.literals)
      for (const platform of ["linux", null] as const)
        expect(screenViewerEndWords({ kind: "reason", reason }, platform).detail).not.toMatch(
          platform === "linux" ? MAC_ONLY : /System Settings|Privacy/,
        );
    for (const block of ["no_display", "other_session", "login_screen", "a_later_reason"]) {
      const model = desktop();
      const viewing = step(model, { t: "stop_control" }).model;
      const blocked = hear(viewing, { ...live, controlBlocked: block });
      expect(screenViewerControlBlockWords(blocked)).not.toMatch(MAC_ONLY);
      const hidden = hear(model, { phase: "locked", block });
      const shown = screenViewerPhaseWords(hidden.phase, "linux");
      expect(shown).not.toMatch(MAC_ONLY);
      expect(shown).not.toContain("is locked");
      expect(shown).not.toBe("");
    }
  });

  it("believes the sealed state over the environment, and keeps it once the view is over", () => {
    expect(screenViewerHostPlatform(initialScreenViewer(now), "linux")).toBe("linux");
    expect(screenViewerHostPlatform(initialScreenViewer(now), "windows")).toBeNull();
    expect(screenViewerHostPlatform(initialScreenViewer(now))).toBe("darwin");
    const over = hear(desktop(), { phase: "ended", reason: "app_quit" });
    expect(screenViewerHostPlatform(over, "darwin")).toBe("linux");
    const { platform: _linux, ...mac } = live;
    expect(screenViewerHostPlatform(hear(desktop(), mac), "linux")).toBe("darwin");
  });
});
