import { describe, expect, it } from "vite-plus/test";

import {
  CHROME_PAIRING_STEPS,
  NOT_OWNER_PANE_NOTE,
  toolReadiness,
  type ToolReadinessInput,
} from "./toolReadiness.logic";

const READY: ToolReadinessInput = {
  online: true,
  os: "darwin",
  runtimeMode: "full-access",
  planMode: false,
  owner: true,
  computer: {
    enabled: true,
    teamRulesLocked: false,
    permissions: { screenRecording: true, accessibility: true },
    local: true,
  },
  chrome: { kind: "paired", profiles: ["Work"] },
};

const withComputer = (patch: Partial<ToolReadinessInput["computer"]>): ToolReadinessInput => ({
  ...READY,
  computer: { ...READY.computer, ...patch },
});
const item = (input: ToolReadinessInput, tool: "computer-use" | "chrome") =>
  toolReadiness(input).items.find((entry) => entry.tool === tool)!;

describe("toolReadiness", () => {
  it("reports both tools ready on a supported, paired Mac with Full access", () => {
    const readiness = toolReadiness(READY);
    expect(readiness.level).toBe("ready");
    expect(readiness.modeNote).toContain("ordinary apps on {machine} without an app card");
    expect(readiness.modeNote).toContain("Keychain Access, Passwords and sign-in prompts");
    expect(item(READY, "chrome").summary).toContain("Chrome (Work)");
    expect(item(READY, "computer-use").panes).toEqual([]);
  });

  it("says agents ask per app in the other modes", () => {
    const input = { ...READY, runtimeMode: "approval-required" as const };
    expect(toolReadiness(input).modeNote).toContain("Each app asks on a card");
    expect(item(input, "computer-use").summary).toContain("once you allow each app on a card");
  });

  it("says Full access does not skip app cards in Plan mode", () => {
    const input = { ...READY, planMode: true };
    expect(toolReadiness(input).modeNote).toContain("only in Build mode");
    expect(item(input, "computer-use").summary).toContain("once you allow each app");
  });

  it("marks computer use unavailable on Windows and Linux with the platform reason", () => {
    for (const os of ["win32", "linux"]) {
      const entry = item({ ...READY, os }, "computer-use");
      expect(entry.level).toBe("unavailable");
      expect(entry.summary).toContain("macOS only");
      expect(entry.panes).toEqual([]);
    }
  });

  it("is unknown while offline or before the machine reports its OS, never ready", () => {
    expect(item({ ...READY, online: false }, "computer-use").level).toBe("unknown");
    expect(item({ ...READY, os: undefined }, "computer-use").level).toBe("unknown");
    expect(item(withComputer({ enabled: undefined }), "computer-use").level).toBe("unknown");
  });

  it("names team rules and the off switch", () => {
    expect(item(withComputer({ teamRulesLocked: true }), "computer-use").level).toBe("unavailable");
    const off = item(withComputer({ enabled: false }), "computer-use");
    expect(off.level).toBe("restricted");
    expect(off.settings).toBe("computer-access");
    expect(
      item({ ...withComputer({ enabled: false }), owner: false }, "computer-use").settings,
    ).toBe(null);
  });

  it("links the owner to each missing macOS pane on this Mac", () => {
    const entry = item(
      withComputer({ permissions: { screenRecording: false, accessibility: true } }),
      "computer-use",
    );
    expect(entry.level).toBe("restricted");
    expect(entry.summary).toContain("Screen Recording");
    expect(entry.summary).not.toContain("Accessibility");
    expect(entry.panes).toEqual([{ pane: "screen-recording", opensHere: true }]);
    const both = item(
      withComputer({ permissions: { screenRecording: false, accessibility: false } }),
      "computer-use",
    );
    expect(both.panes.map((step) => step.pane)).toEqual(["screen-recording", "accessibility"]);
  });

  it("gives a non-owner no pane links", () => {
    const entry = item(
      {
        ...withComputer({ permissions: { screenRecording: false, accessibility: false } }),
        owner: false,
      },
      "computer-use",
    );
    expect(entry.panes).toEqual([]);
    expect(entry.detail).toBe(NOT_OWNER_PANE_NOTE);
  });

  it("does not read another machine's permissions from this window", () => {
    const entry = item(withComputer({ local: false, permissions: null }), "computer-use");
    expect(entry.level).toBe("unknown");
    expect(entry.detail).toContain("On {machine}:");
    expect(entry.panes).toEqual([
      { pane: "screen-recording", opensHere: false },
      { pane: "accessibility", opensHere: false },
    ]);
  });

  it("waits for the first local permission read", () => {
    expect(item(withComputer({ permissions: null }), "computer-use").level).toBe("unknown");
  });

  it("blocks control on a locked Mac", () => {
    const entry = item(withComputer({ screenLocked: true }), "computer-use");
    expect(entry.level).toBe("restricted");
    expect(entry.detail).toContain("never type the password");
  });

  it("shows pairing guidance when no Chrome profile is paired", () => {
    for (const kind of ["not-set-up", "waiting"] as const) {
      const entry = item({ ...READY, chrome: { kind, profiles: [] } }, "chrome");
      expect(entry.level).toBe("restricted");
      expect(entry.detail).toBe(CHROME_PAIRING_STEPS);
      expect(entry.settings).toBe("chrome");
    }
    const readiness = toolReadiness({ ...READY, chrome: { kind: "not-set-up", profiles: [] } });
    expect(readiness.level).toBe("restricted");
  });

  it("separates paired but not connected, missing Chrome, team rules and unreadable status", () => {
    const of = (kind: ToolReadinessInput["chrome"]["kind"]) =>
      item({ ...READY, chrome: { kind, profiles: [] } }, "chrome").level;
    expect(of("not-answering")).toBe("restricted");
    expect(of("approval")).toBe("restricted");
    // A pending peer request does not stop a connected profile.
    const asked = item({ ...READY, chrome: { kind: "approval", profiles: ["Work"] } }, "chrome");
    expect(asked.level).toBe("ready");
    expect(asked.summary).toContain("Chrome (Work)");
    expect(of("chrome-missing")).toBe("unavailable");
    expect(of("team-rules")).toBe("unavailable");
    expect(of("not-allowed")).toBe("unknown");
    expect(of("loading")).toBe("unknown");
    expect(of("offline")).toBe("unknown");
  });
});
