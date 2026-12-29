import type {
  ScreenShareMachineReadiness,
  ScreenShareReadiness,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askSetupWords,
  askStateLine,
  askTime,
  machineReadinessModel,
  readinessWithoutAsking,
  viewScreenAction,
  viewScreenState,
} from "./screenShareReadiness.logic";

const MACHINE = "Mac Studio";
const ready: ScreenShareReadiness = {
  screenRecording: true,
  control: null,
  controlList: "device_control",
  controlWasAllowed: false,
};
const attached = (
  over: Partial<ScreenShareMachineReadiness> = {},
  readiness: Partial<ScreenShareReadiness> | null = {},
): ScreenShareMachineReadiness => ({
  app: "attached",
  supported: true,
  enabled: true,
  ...(readiness === null ? {} : { readiness: { ...ready, ...readiness } }),
  ...over,
});
const fill = (words: { text: string; params?: Readonly<Record<string, string>> }) =>
  words.text.replace(/\{(\w+)\}/g, (_, key: string) => words.params?.[key] ?? `{${key}}`);

describe("machineReadinessModel (1519)", () => {
  it("is ready with nothing to do", () => {
    const model = machineReadinessModel(attached(), MACHINE);
    expect(model.tone).toBe("ready");
    expect(fill(model.summary)).toBe("Ready to view and control.");
    expect(model.steps).toEqual([]);
    expect(model.askable).toBe(false);
  });

  it("names the control list in that Mac's words, with every step on that machine", () => {
    const model = machineReadinessModel(attached({}, { control: "accessibility" }), MACHINE);
    expect(fill(model.summary)).toBe(
      "Viewing ready · control needs Device Control and Data Access on Mac Studio",
    );
    expect(model.steps.map(fill)).toEqual([
      "On Mac Studio: turn on SpecWithCode in System Settings > Privacy & Security > Device Control and Data Access.",
      "On Mac Studio: if it already reads as on, turn it off and on again. If control is still refused, click Reset and ask again in Screen sharing settings, or remove SpecWithCode from that list and add it again.",
    ]);
    expect(model.askable).toBe(true);
    const older = machineReadinessModel(
      attached({}, { control: "accessibility", controlList: "accessibility" }),
      MACHINE,
    );
    expect(fill(older.steps[0]!)).toContain("Privacy & Security > Accessibility.");
  });

  it("lists every missing step in the order they are done, toggle first for a stale switch", () => {
    const model = machineReadinessModel(
      attached(
        { enabled: false },
        { screenRecording: false, control: "accessibility", controlWasAllowed: true },
      ),
      MACHINE,
    );
    expect(fill(model.summary)).toBe("You can't view Mac Studio's screen yet");
    expect(model.lines).toEqual([]);
    const steps = model.steps.map(fill);
    expect(steps).toHaveLength(4);
    expect(steps.every((step) => step.startsWith("On Mac Studio: "))).toBe(true);
    expect(steps[0]).toContain("turn on Screen sharing");
    expect(steps[1]).toContain("Screen & System Audio Recording, then quit and reopen");
    expect(steps[1]).not.toMatch(/minus|remove/i);
    expect(steps[3]!.indexOf("off and on again")).toBeLessThan(steps[3]!.indexOf("Reset"));
  });

  it("says what it can when the machine cannot answer fully", () => {
    expect(fill(machineReadinessModel("old", MACHINE).summary)).toBe(
      "Update Persi on Mac Studio to see what screen sharing needs there.",
    );
    // Not approved there, or out of reach, is not a reason to update.
    expect(fill(machineReadinessModel("refused", MACHINE).summary)).toContain("approved list");
    expect(fill(machineReadinessModel("unreachable", MACHINE).summary)).toBe(
      "Cannot reach Mac Studio to see what screen sharing needs.",
    );
    expect(machineReadinessModel("refused", MACHINE).askable).toBe(false);
    expect(fill(machineReadinessModel(attached({}, null), MACHINE).summary)).toContain("Update");
    const closed = machineReadinessModel(
      { app: "not_running", supported: false, enabled: false },
      MACHINE,
    );
    expect(closed.steps.map(fill)).toEqual(["On Mac Studio: open Persi."]);
    expect(closed.askable).toBe(true);
    expect(machineReadinessModel(attached({ supported: false }), MACHINE).summary.text).toContain(
      "cannot share",
    );
    // A machine whose capabilities say it cannot share (Windows, Linux) says so on its card (AC-25).
    const other = machineReadinessModel("unsupported", MACHINE);
    expect(fill(other.summary)).toBe("Mac Studio cannot share its screen.");
    expect(other.askable).toBe(false);
    expect(other.steps).toEqual([]);
    const helper = machineReadinessModel(attached({}, { control: "helper_missing" }), MACHINE);
    expect(helper.steps.map(fill)).toEqual(["On Mac Studio: update Persi."]);
  });
});

describe("one missing step (2081)", () => {
  const lines = (...args: Parameters<typeof attached>) =>
    machineReadinessModel(attached(...args), MACHINE).lines.map(fill);

  it("is a sentence, not a list of one", () => {
    expect(lines({ enabled: false })).toEqual([
      "Screen sharing is off there. It is turned on at Mac Studio, with Touch ID or the password.",
    ]);
    expect(lines({}, { screenRecording: false })[0]).toContain("Persi needs Screen Recording");
    expect(lines({}, { control: "helper_missing" })).toEqual(["Update Persi there."]);
  });

  it("keeps the summary when only control is missing", () => {
    const model = machineReadinessModel(attached({}, { control: "accessibility" }), MACHINE);
    expect(fill(model.summary)).toMatch(/^Viewing ready · control needs .* on Mac Studio$/);
    expect(model.steps).toHaveLength(2);
    expect(model.lines).toEqual([]);
  });

  it("does not say twice that Persi is not open", () => {
    const closed = { app: "not_running", supported: false, enabled: false } as const;
    expect(machineReadinessModel(closed, MACHINE).lines.map(fill)).toEqual([
      "Persi is not open on Mac Studio. Open it there.",
    ]);
    expect(
      machineReadinessModel({ ...closed, ask: { state: "held", at: 1 } }, MACHINE).lines,
    ).toEqual([]);
  });
});

describe("reminding a machine whose Persi is closed (2081)", () => {
  const closed = { app: "not_running", supported: false, enabled: false } as const;
  const askable = (over: Partial<ScreenShareMachineReadiness> = {}, os = "darwin") =>
    machineReadinessModel({ ...closed, ...over }, MACHINE, os).askable;

  it("offers it on a Mac unless its server already keeps this device's ask", () => {
    expect(askable()).toBe(true);
    expect(askable({ ask: { state: "held", at: 1 } })).toBe(false);
    // An earlier ask that Persi there took (and may have closed with Not now) can be followed
    // by another: the server answers with the minutes left, or keeps the new one.
    expect(askable({ ask: { state: "queued", at: 1 } })).toBe(true);
    expect(askable({ ask: { state: "shown", at: 1, seenAt: 2 } })).toBe(true);
  });

  it("does not offer it to a Linux machine or while the app connects", () => {
    expect(askable({}, "linux")).toBe(false);
    expect(askable({ platform: "linux" })).toBe(false);
    expect(askable({ app: "connecting" })).toBe(false);
    expect(askable({ app: "connecting" }, "linux")).toBe(false);
  });
});

describe("a Linux machine's readiness (2018)", () => {
  const linux = (
    readiness: Partial<ScreenShareReadiness> = {},
    over: Partial<ScreenShareMachineReadiness> = {},
  ) =>
    machineReadinessModel(
      attached(over, { controlList: "", platform: "linux", ...readiness }),
      "tower",
    );

  it("shows no macOS step, whatever it lacks", () => {
    expect(linux().tone).toBe("ready");
    const models = [
      linux({}, { enabled: false }),
      linux({ reason: "service_off" }),
      linux({ reason: "no_display" }),
      linux({ control: "login_screen" }),
      linux({ control: "accessibility", screenRecording: false }),
      linux({ control: "a_later_reason" }),
      linux({}, { supported: false }),
    ];
    for (const model of models) {
      expect(model.tone).toBe("missing");
      const all = [model.summary, ...model.steps].map(fill).join(" ");
      expect(all).not.toMatch(/System Settings|macOS|Privacy|Accessibility|cannot share its/);
    }
  });

  it("offers no reminder, which has no window to show in, and says what to do there (2081)", () => {
    const off = linux({}, { enabled: false });
    expect(off.askable).toBe(false);
    expect(fill(off.steps[0]!)).toContain("On tower: turn on Screen sharing in Persi");
    expect(linux({}, { enabled: false, supported: false }).askable).toBe(false);
    expect(linux({ reason: "no_display" }).askable).toBe(false);
  });

  it("keeps its reason when the screen cannot be viewed (2081)", () => {
    const off = linux({}, { enabled: false });
    expect(fill(off.summary)).toBe("You can't view tower's screen yet");
    expect(off.lines.map(fill)).toEqual(["Screen sharing is off on tower."]);
    const dark = linux({ screenRecording: false, reason: "no_display" });
    expect(dark.lines.map(fill)).toEqual([
      "No display is connected to tower.",
      "Connect a display there.",
    ]);
    const helper = linux({ screenRecording: false, control: "helper_missing" });
    expect(helper.lines.map(fill).join(" ")).not.toContain("Viewing ready");
  });
});

describe("the screen button (2081)", () => {
  const state = (answer: Parameters<typeof viewScreenState>[0]) => viewScreenState(answer, true);
  const closed = { app: "not_running", supported: false, enabled: false } as const;
  const linux = (
    readiness: Partial<ScreenShareReadiness> = {},
    over: Partial<ScreenShareMachineReadiness> = {},
  ) => attached(over, { controlList: "", platform: "linux", ...readiness });

  it("views a screen that can be shown, also when only control is missing", () => {
    expect(state(attached())).toBe("ready");
    expect(state(attached({}, { control: "accessibility" }))).toBe("ready");
    expect(state(linux())).toBe("ready");
    expect(state(linux({ control: "helper_missing" }))).toBe("ready");
    // A device allowed at the login screen may view it; the viewer refuses any other.
    expect(state(linux({ control: "login_screen" }))).toBe("ready");
  });

  it("tells sharing that is off from a screen that cannot be shown", () => {
    expect(state(attached({ enabled: false }))).toBe("off");
    expect(state(attached({ enabled: false }, { screenRecording: false }))).toBe("off");
    expect(state(linux({}, { enabled: false }))).toBe("off");
    expect(state({ ...closed, platform: "linux", reason: "service_off" })).toBe("off");
    expect(state(attached({}, { screenRecording: false }))).toBe("cannot");
    // A closed app reports sharing as off without knowing.
    expect(state(closed)).toBe("cannot");
    expect(state({ ...closed, platform: "linux" })).toBe("cannot");
    expect(state(attached({ supported: false }))).toBe("cannot");
    expect(state(linux({ reason: "no_display", control: "no_display" }))).toBe("cannot");
    expect(state(linux({ control: "other_session" }))).toBe("cannot");
  });

  it("claims nothing for a machine that has not said", () => {
    expect(state(undefined)).toBe("unknown");
    for (const answer of ["old", "refused", "unreachable", "unsupported"] as const)
      expect(state(answer)).toBe("unknown");
    expect(state({ ...closed, app: "connecting" })).toBe("unknown");
    expect(state(attached({ enabled: false }, null))).toBe("unknown");
  });

  it("is offline without a connection, whatever was read before", () => {
    for (const answer of [undefined, "refused", attached(), attached({ enabled: false })] as const)
      expect(viewScreenState(answer, false)).toBe("offline");
  });

  it("opens the screen only where it may show, else the card's line", () => {
    const view = { label: "View screen", enabled: true, press: "view", ways: true };
    expect(viewScreenAction("ready")).toEqual(view);
    expect(viewScreenAction("unknown")).toEqual(view);
    expect(viewScreenAction("offline")).toMatchObject({ label: "View screen", enabled: false });
    expect(viewScreenAction("off")).toEqual({
      label: "Screen is off",
      enabled: true,
      press: "line",
      ways: false,
    });
    expect(viewScreenAction("cannot")).toMatchObject({ label: "Can't view yet", press: "line" });
  });

  it("never leads to a line that says the screen is ready", () => {
    const unviewable = [
      attached({ enabled: false }),
      attached({}, { screenRecording: false }),
      attached({ supported: false }),
      closed,
      linux({}, { enabled: false }),
      linux({ reason: "no_display" }),
      linux({ control: "other_session" }),
    ];
    for (const answer of unviewable) {
      expect(viewScreenAction(state(answer)).press).toBe("line");
      expect(machineReadinessModel(answer, MACHINE).tone).not.toBe("ready");
    }
  });
});

describe("askSetupWords (1519, 2081)", () => {
  const said = (result: Parameters<typeof askSetupWords>[0]) => {
    const words = askSetupWords(result, MACHINE);
    return [
      words.kind,
      fill(words.title),
      ...(words.description === undefined ? [] : [fill(words.description)]),
    ];
  };

  it("claims only what the machine confirmed", () => {
    expect(said({ asked: true, delivery: "queued" })).toEqual([
      "success",
      "Reminder waiting on Mac Studio",
      "Nobody has seen it yet.",
    ]);
    expect(said({ asked: true, delivery: "shown" })).toEqual([
      "success",
      "Seen on Mac Studio",
      "Persi showed it there just now.",
    ]);
    // An app or a server from before 2081.
    expect(said({ asked: true }).slice(0, 2)).toEqual(["info", "Update Persi on Mac Studio first"]);
  });

  it("tells a closed app from a silent one and from a machine without a window", () => {
    const reason = "not_running";
    expect(said({ asked: false, reason, delivery: "held" })).toEqual([
      "info",
      "Persi is not open on Mac Studio",
      "The reminder will show when it opens.",
    ]);
    expect(said({ asked: false, reason })).toEqual(["info", "Persi is not open on Mac Studio."]);
    expect(said({ asked: false, reason, delivery: "cannot" })).toEqual([
      "info",
      "Mac Studio cannot show a reminder",
      "Turn screen sharing on at that machine.",
    ]);
    expect(said({ asked: false, reason, delivery: "no_answer" })).toEqual([
      "error",
      "Persi on Mac Studio did not answer",
      "You can remind it again now.",
    ]);
  });

  it("says how long is left, and 10 minutes for a server that does not", () => {
    const title = (retryInMs?: number) =>
      said({
        asked: false,
        reason: "too_soon",
        ...(retryInMs === undefined ? {} : { retryInMs }),
      })[1];
    expect(title(6 * 60_000 + 1)).toBe(
      "Already asked. You can remind Mac Studio again in 7 minutes.",
    );
    expect(title(60_000)).toBe("Already asked. You can remind Mac Studio again in 1 minute.");
    expect(title(0)).toContain("in 1 minute.");
    expect(title()).toContain("in 10 minutes.");
  });

  it("says why nothing was sent", () => {
    expect(said({ asked: false, reason: "old_app" })).toEqual([
      "info",
      "Update Persi on Mac Studio first.",
    ]);
    expect(said({ asked: false, reason: "nothing_missing" })).toEqual([
      "info",
      "Mac Studio is already set up.",
    ]);
    expect(said("refused")).toEqual(["error", "This device is not on Mac Studio's approved list."]);
    expect(said("unreachable")).toEqual(["error", "Could not reach Mac Studio."]);
    expect(said(null)).toEqual(said("unreachable"));
  });
});

describe("askStateLine (2081)", () => {
  const line = (ask?: ScreenShareMachineReadiness["ask"]) => {
    const at = askStateLine(
      attached({ enabled: false, ...(ask === undefined ? {} : { ask }) }),
      MACHINE,
      (ms) => `T${ms}`,
    );
    return at === null ? null : [at.state, fill(at.title), fill(at.description)];
  };

  it("says where the ask stands, and nothing without one", () => {
    expect(line({ state: "held", at: 1 })).toEqual([
      "held",
      "Persi is not open on Mac Studio",
      "The reminder will show when it opens.",
    ]);
    expect(line({ state: "queued", at: 1 })).toEqual([
      "queued",
      "Reminder waiting on Mac Studio",
      "Sent T1. Nobody has seen it yet.",
    ]);
    expect(line({ state: "shown", at: 1, seenAt: 2 })).toEqual([
      "shown",
      "Seen on Mac Studio",
      "Shown in Persi at T2.",
    ]);
    expect(line()).toBeNull();
    expect(askStateLine("unreachable", MACHINE, String)).toBeNull();
  });
});

describe("askTime (2081)", () => {
  // Local times, so this holds in every time zone.
  const now = new Date(2026, 11, 10, 9, 30).getTime();
  const at = (day: number, hour: number, minute: number) =>
    askTime(new Date(2026, 11, day, hour, minute).getTime(), now, "en-US").replace(/\s/gu, " ");

  it("is only the time today", () => {
    expect(at(10, 9, 2)).toBe("9:02 AM");
    expect(at(10, 0, 0)).toBe("12:00 AM");
  });

  it("names the day otherwise, even less than 24 hours ago", () => {
    expect(at(9, 23, 59)).toBe("Dec 9, 11:59 PM");
    expect(at(9, 9, 30)).toBe("Dec 9, 9:30 AM");
  });

  it("does not take the same day of another month or year for today", () => {
    const other = (year: number, month: number) =>
      askTime(new Date(year, month, 10, 9, 2).getTime(), now, "en-US");
    expect(other(2026, 10)).toContain("Nov 10");
    expect(other(2025, 11)).toContain("Dec 10");
  });
});

describe("readinessWithoutAsking", () => {
  it("says Windows cannot share, even from an app older than the capability", () => {
    for (const os of ["windows"]) {
      expect(readinessWithoutAsking({ platform: { os }, capabilities: {} })).toBe("unsupported");
      expect(
        readinessWithoutAsking({ platform: { os }, capabilities: { screenShare: false } }),
      ).toBe("unsupported");
    }
  });

  it("says how to turn a Linux machine on, and never that it cannot share (2018)", () => {
    const off = readinessWithoutAsking({
      platform: { os: "linux" },
      capabilities: { screenShare: false },
    });
    const model = machineReadinessModel(off, "tower", "linux");
    expect(model.tone).toBe("missing");
    expect(model.askable).toBe(false);
    expect(model.steps.map(fill)[0]).toContain("On tower: turn on Screen sharing");
    expect(readinessWithoutAsking({ platform: { os: "linux" }, capabilities: {} })).toBe("old");
    const windows = machineReadinessModel("unsupported", "tower", "windows");
    expect(fill(windows.summary)).toContain("a Mac or a Linux computer");
  });

  it("tells a Mac without the capability to update", () => {
    expect(readinessWithoutAsking({ platform: { os: "darwin" }, capabilities: {} })).toBe("old");
    expect(readinessWithoutAsking({ platform: { os: "darwin" } })).toBe("old");
  });
});
