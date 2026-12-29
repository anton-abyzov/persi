import { describe, expect, it } from "vite-plus/test";

import {
  CHROME_PAIRING_STEPS,
  chromePeerFor,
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
    server: null,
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
    expect(readiness.modeNote).toContain("Keychain Access, Passwords and devices still ask");
    expect(readiness.modeNote).toContain("sign-in prompts are owner-only");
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

  it("reads another machine's permissions from its server and names that machine", () => {
    const remote = withComputer({
      local: false,
      permissions: null,
      server: {
        state: "ready",
        platform: "macos",
        permissions: { screenRecording: true, accessibility: false },
        locked: false,
        checkedAt: "2026-12-08T00:00:00.000Z",
      },
    });
    const entry = item(remote, "computer-use");
    expect(entry.level).toBe("restricted");
    expect(entry.summary).toContain("Accessibility");
    expect(entry.detail).toContain("On {machine}:");
    expect(entry.panes).toEqual([{ pane: "accessibility", opensHere: false }]);
    const ready = item(
      withComputer({
        local: false,
        permissions: null,
        server: {
          state: "ready",
          platform: "macos",
          permissions: { screenRecording: true, accessibility: true },
          checkedAt: "x",
        },
      }),
      "computer-use",
    );
    expect(ready.level).toBe("ready");
  });

  it("prefers the server's reading over this window's own", () => {
    const entry = item(
      withComputer({
        server: {
          state: "ready",
          platform: "macos",
          permissions: { screenRecording: false, accessibility: true },
          checkedAt: "x",
        },
      }),
      "computer-use",
    );
    expect(entry.panes).toEqual([{ pane: "screen-recording", opensHere: true }]);
  });

  it("falls back to this Mac's reading when an older server cannot answer", () => {
    expect(item(withComputer({ server: "failed" }), "computer-use").level).toBe("ready");
    const remote = item(
      withComputer({ server: "failed", local: false, permissions: null }),
      "computer-use",
    );
    expect(remote.level).toBe("unknown");
    expect(remote.detail).toContain("update it there");
  });

  it("says when the desktop app is not open, busy or not answering", () => {
    const of = (state: "no-host" | "busy" | "error") =>
      item(
        withComputer({
          local: false,
          permissions: null,
          server: { state, platform: "macos", checkedAt: "x" },
        }),
        "computer-use",
      );
    expect(of("no-host")).toMatchObject({ level: "restricted" });
    expect(of("no-host").summary).toContain("not open on {machine}");
    expect(of("busy").summary).toContain("An agent is using the desktop");
    expect(of("error").level).toBe("unknown");
    // On the local Mac, a server error must not fall back to local permissions and claim Ready.
    const localError = item(
      withComputer({
        local: true,
        permissions: { screenRecording: true, accessibility: true },
        server: { state: "error", platform: "macos", checkedAt: "x" },
      }),
      "computer-use",
    );
    expect(localError.level).toBe("unknown");
    expect(localError.summary).toContain("did not answer");
    // When busy includes last-known missing permissions, keep showing the pane link.
    const busyWithMissing = item(
      withComputer({
        local: false,
        permissions: null,
        server: {
          state: "busy",
          platform: "macos",
          permissions: { screenRecording: false, accessibility: true },
          checkedAt: "x",
        },
      }),
      "computer-use",
    );
    expect(busyWithMissing.level).toBe("restricted");
    expect(busyWithMissing.panes).toEqual([{ pane: "screen-recording", opensHere: false }]);
  });

  it("reports the server's team rules and unsupported OS", () => {
    const teamRules = item(
      withComputer({ server: { state: "team-rules", platform: "macos", checkedAt: "x" } }),
      "computer-use",
    );
    expect(teamRules.level).toBe("unavailable");
    const linux = item(
      withComputer({ server: { state: "unsupported", platform: "linux", checkedAt: "x" } }),
      "computer-use",
    );
    expect(linux.summary).toContain("Linux");
  });

  it("waits for the first permission read", () => {
    expect(item(withComputer({ permissions: null }), "computer-use").level).toBe("unknown");
  });

  it("blocks control on a locked Mac and names the screen saver separately", () => {
    const locked = item(
      withComputer({ server: { state: "ready", platform: "macos", locked: true, checkedAt: "x" } }),
      "computer-use",
    );
    expect(locked.level).toBe("restricted");
    expect(locked.detail).toContain("never type the password");
    const saver = item(
      withComputer({
        server: {
          state: "ready",
          platform: "macos",
          locked: false,
          screenSaver: true,
          checkedAt: "x",
        },
      }),
      "computer-use",
    );
    expect(saver.summary).toContain("screen saver");
  });

  it("distinguishes Chrome another machine allowed, waits on, or declined", () => {
    const none = { kind: "not-set-up" as const, profiles: [] };
    const allowed = item(
      {
        ...READY,
        chrome: { ...none, peers: [{ machine: "Desk", state: "allowed", profiles: ["Work"] }] },
      },
      "chrome",
    );
    // The peer's Allow is proven, reaching it now is not: never Ready.
    expect(allowed.level).toBe("unknown");
    expect(allowed.summary).toContain("Chrome on Desk (Work) has allowed {machine}");
    const pending = item(
      {
        ...READY,
        chrome: { ...none, peers: [{ machine: "Desk", state: "pending", profiles: [] }] },
      },
      "chrome",
    );
    expect(pending.level).toBe("restricted");
    expect(pending.detail).toContain("waiting for its owner to allow {machine}");
    const declined = item(
      {
        ...READY,
        chrome: { ...none, peers: [{ machine: "Desk", state: "declined", profiles: [] }] },
      },
      "chrome",
    );
    expect(declined.detail).toContain("declined Chrome on Desk");
    // A paired profile here wins over any peer.
    expect(
      item(
        {
          ...READY,
          chrome: {
            ...READY.chrome,
            peers: [{ machine: "Desk", state: "allowed", profiles: ["Work"] }],
          },
        },
        "chrome",
      ).level,
    ).toBe("ready");
  });

  it("matches a peer row by the execution machine's id and takes the newest", () => {
    const status = {
      profiles: [{ label: "Work" }],
      peers: [
        { environmentId: "exec", state: "declined" as const, requestedAt: "2026-12-01T00:00:00Z" },
        { environmentId: "exec", state: "allowed" as const, requestedAt: "2026-12-08T00:00:00Z" },
        { environmentId: "other", state: "pending" as const, requestedAt: "2026-12-09T00:00:00Z" },
        { state: "pending" as const, requestedAt: "2026-12-10T00:00:00Z" },
      ],
    };
    expect(chromePeerFor(status, "exec", "Desk")).toEqual({
      machine: "Desk",
      state: "allowed",
      profiles: ["Work"],
    });
    expect(chromePeerFor(status, "unknown", "Desk")).toBeNull();
    expect(chromePeerFor({ profiles: [] }, "exec", "Desk")).toBeNull();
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

  it("marks Chrome restricted when agent browser access is off even if a profile is paired", () => {
    const off = item({ ...READY, chrome: { ...READY.chrome, enabled: false } }, "chrome");
    expect(off.level).toBe("restricted");
    expect(off.summary).toContain("Agent browser access is off");
    expect(off.settings).toBe("browser-access");
    expect(
      item({ ...READY, owner: false, chrome: { ...READY.chrome, enabled: false } }, "chrome")
        .settings,
    ).toBeNull();
  });

  it("shows an allowed peer Chrome even when Chrome is missing locally or has a pending request", () => {
    const peer = [{ machine: "Desk", state: "allowed" as const, profiles: ["Work"] }];
    const missing = item(
      { ...READY, chrome: { kind: "chrome-missing", profiles: [], peers: peer } },
      "chrome",
    );
    expect(missing.level).toBe("unknown");
    expect(missing.summary).toContain("Chrome on Desk (Work) has allowed {machine}");
    const approval = item(
      { ...READY, chrome: { kind: "approval", profiles: [], peers: peer } },
      "chrome",
    );
    expect(approval.level).toBe("unknown");
    expect(approval.summary).toContain("Chrome on Desk (Work) has allowed {machine}");
  });
});
