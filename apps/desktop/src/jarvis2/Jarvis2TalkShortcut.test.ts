import type { DesktopJarvis2Result } from "@specweave-studio/contracts";
import type { Jarvis2TalkShortcutPreference } from "@specweave-studio/shared/jarvis2/protocol";
import { describe, expect, it } from "vite-plus/test";

import { makeGlobalShortcutRegistry } from "../quickEntry/GlobalShortcutRegistry.ts";
import {
  JARVIS2_SHORTCUT_HELD_BY_PERSI_JARVIS_MESSAGE,
  makeJarvis2TalkShortcut,
  makeJarvis2TalkToggle,
} from "./Jarvis2TalkShortcut.ts";

/** A fake of Electron's globalShortcut: chords in `taken` belong to another app. */
function fakeGlobalShortcut(taken: ReadonlyArray<string> = []) {
  const live = new Map<string, () => void>();
  const log: string[] = [];
  return {
    live,
    log,
    backend: {
      register: (accelerator: string, onPress: () => void) => {
        if (taken.includes(accelerator) || live.has(accelerator)) return false;
        live.set(accelerator, onPress);
        log.push(`+${accelerator}`);
        return true;
      },
      unregister: (accelerator: string) => {
        live.delete(accelerator);
        log.push(`-${accelerator}`);
      },
    },
  };
}

const pref = (
  accelerator: string,
  persiJarvis: Jarvis2TalkShortcutPreference["persiJarvis"] = null,
  source: Jarvis2TalkShortcutPreference["source"] = "default",
): Jarvis2TalkShortcutPreference => ({ accelerator, source, persiJarvis });

function setup(taken: ReadonlyArray<string> = [], platform: NodeJS.Platform = "darwin") {
  const gs = fakeGlobalShortcut(taken);
  const registry = makeGlobalShortcutRegistry(gs.backend, platform);
  let presses = 0;
  const shortcut = makeJarvis2TalkShortcut({
    registry: () => registry,
    platform,
    onPress: () => {
      presses += 1;
    },
  });
  return { gs, registry, shortcut, presses: () => presses };
}

describe("Jarvis 2 talk shortcut registration", () => {
  it("registers only while Jarvis 2 is on, and a press reaches the toggle", () => {
    const t = setup();
    expect(t.shortcut.sync({ enabled: false, preference: pref("Control+Alt+H") }).kind).toBe("off");
    expect(t.gs.live.size).toBe(0);
    expect(t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") }).kind).toBe("active");
    expect(t.registry.ownerOf("Control+Alt+H")).toBe("jarvis2");
    t.gs.live.get("Control+Alt+H")!();
    expect(t.presses()).toBe(1);
    expect(t.shortcut.sync({ enabled: false, preference: pref("Control+Alt+H") }).kind).toBe("off");
    expect(t.gs.live.size).toBe(0);
  });

  it("never registers off macOS", () => {
    const t = setup([], "linux");
    expect(t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") }).kind).toBe("off");
    expect(t.gs.log).toEqual([]);
  });

  it("leaves the chord to Persi Jarvis while it is on and holds it", () => {
    const t = setup();
    const state = t.shortcut.sync({
      enabled: true,
      preference: pref("Control+Alt+H", { enabled: true, shortcut: null }, "persi-jarvis"),
    });
    expect(state.kind).toBe("held_by_persi_jarvis");
    expect(t.gs.log).toEqual([]);
    expect(t.shortcut.status().message).toMatch(/Persi Jarvis is on/);
    // A different explicit chord does not collide.
    expect(
      t.shortcut.sync({
        enabled: true,
        preference: pref("Control+Alt+K", { enabled: true, shortcut: null }, "jarvis2"),
      }).kind,
    ).toBe("active");
  });

  it("reports the conflict when Persi Jarvis already owns the chord in the registry", () => {
    const t = setup();
    t.registry.register("live-agent", "Control+Alt+H", () => undefined);
    expect(t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") }).kind).toBe(
      "held_by_persi_jarvis",
    );
    expect(t.registry.ownerOf("Control+Alt+H")).toBe("live-agent");
  });

  it("yields to Persi Jarvis turning on later and reports it", () => {
    const t = setup();
    t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") });
    expect(t.registry.register("live-agent", "Control+Alt+H", () => undefined).ok).toBe(true);
    expect(t.registry.ownerOf("Control+Alt+H")).toBe("live-agent");
    expect(t.shortcut.state().kind).toBe("held_by_persi_jarvis");
    // Releasing Jarvis 2 leaves Persi Jarvis's chord in place.
    t.shortcut.release();
    expect(t.registry.ownerOf("Control+Alt+H")).toBe("live-agent");
    expect(t.gs.live.has("Control+Alt+H")).toBe(true);
  });

  it("register returning false reports shortcut in use and touches no other binding", () => {
    const t = setup(["Control+Alt+H"]);
    t.registry.register("quick-ask", "Alt+Shift+Space", () => undefined);
    const logBefore = [...t.gs.log];
    const state = t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") });
    expect(state.kind).toBe("in_use");
    expect(t.shortcut.status().state).toBe("in_use");
    expect(t.shortcut.status().message).toBeTruthy();
    expect(t.gs.log).toEqual(logBefore);
    expect(t.registry.ownerOf("Alt+Shift+Space")).toBe("quick-ask");
    t.shortcut.release();
    expect(t.gs.log).toEqual(logBefore);
  });

  it("refuses a chord another Persi feature owns and leaves it alone", () => {
    const t = setup();
    t.registry.register("quick-ask", "Control+Alt+H", () => undefined);
    expect(t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") }).kind).toBe("in_use");
    t.shortcut.release();
    expect(t.registry.ownerOf("Control+Alt+H")).toBe("quick-ask");
    expect(t.gs.live.has("Control+Alt+H")).toBe(true);
  });

  it("swaps chords and on release unregisters exactly its own", () => {
    const t = setup();
    t.registry.register("snap-shot", "Command+Shift+2", () => undefined);
    t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+H") });
    t.shortcut.sync({ enabled: true, preference: pref("Control+Alt+K", null, "jarvis2") });
    expect(t.gs.live.has("Control+Alt+H")).toBe(false);
    expect(t.registry.ownerOf("Control+Alt+K")).toBe("jarvis2");
    t.shortcut.release();
    expect(t.gs.live.has("Control+Alt+K")).toBe(false);
    expect(t.registry.ownerOf("Command+Shift+2")).toBe("snap-shot");
    expect(t.gs.log.filter((l) => l.startsWith("-"))).toEqual(["-Control+Alt+H", "-Control+Alt+K"]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function toggleHarness(gate: { enabled: boolean; consentValid: boolean }) {
  const calls: string[] = [];
  let active = false;
  let startResult: () => Promise<DesktopJarvis2Result> = async () => ({ ok: true, value: {} });
  let readGate: () => Promise<{ enabled: boolean; consentValid: boolean }> = async () => gate;
  const toggle = makeJarvis2TalkToggle({
    readGate: () => readGate(),
    isActive: () => active,
    start: async () => {
      calls.push("start");
      const res = await startResult();
      if (res.ok) active = true;
      return res;
    },
    stop: async () => {
      calls.push("stop");
      active = false;
    },
    notify: (kind, detail) => calls.push(`${kind}:${detail}`),
    openSettings: () => calls.push("settings"),
  });
  return {
    calls,
    toggle,
    setStart: (fn: () => Promise<DesktopJarvis2Result>) => {
      startResult = fn;
    },
    setReadGate: (fn: () => Promise<{ enabled: boolean; consentValid: boolean }>) => {
      readGate = fn;
    },
  };
}

describe("Jarvis 2 talk toggle", () => {
  it("starts, then stops on the next press", async () => {
    const h = toggleHarness({ enabled: true, consentValid: true });
    expect(await h.toggle.toggle()).toBe("started");
    expect(await h.toggle.toggle()).toBe("stopped");
    expect(h.calls).toEqual(["start", "stop"]);
  });

  it("does not start while Jarvis 2 is off or consent is missing", async () => {
    const off = toggleHarness({ enabled: false, consentValid: true });
    expect(await off.toggle.toggle()).toBe("disabled");
    expect(off.calls).toEqual(["settings"]);
    const noConsent = toggleHarness({ enabled: true, consentValid: false });
    expect(await noConsent.toggle.toggle()).toBe("consent_required");
    expect(noConsent.calls).not.toContain("start");
  });

  it("reports the mutual-exclusion refusal from the start handler", async () => {
    const h = toggleHarness({ enabled: true, consentValid: true });
    h.setStart(async () => ({ ok: false, error: "old_jarvis_running" }));
    expect(await h.toggle.toggle()).toBe("refused");
    expect(h.calls.some((c) => c.includes("Persi Jarvis is running"))).toBe(true);
  });

  it("names Persi Jarvis and a real Settings path in what the shortcut tells the user", async () => {
    const noConsent = toggleHarness({ enabled: true, consentValid: false });
    await noConsent.toggle.toggle();
    expect(noConsent.calls).toContain(
      "error:Approve the screen and audio recipients in Settings > Persi Jarvis before talking to Persi Jarvis.",
    );
    const busy = toggleHarness({ enabled: true, consentValid: true });
    busy.setStart(async () => ({ ok: false, error: "old_jarvis_running" }));
    await busy.toggle.toggle();
    const failed = toggleHarness({ enabled: true, consentValid: true });
    failed.setStart(async () => ({ ok: false, error: "helper_missing" }));
    await failed.toggle.toggle();
    expect(failed.calls).toContain("error:Could not start Persi Jarvis: helper_missing");
    const shown = [...noConsent.calls, ...busy.calls, ...failed.calls, JARVIS2_SHORTCUT_HELD_BY_PERSI_JARVIS_MESSAGE];
    expect(busy.calls).toContain(
      "error:Classic Persi Jarvis is running. Stop it before talking to Persi Jarvis; only one voice controller runs at once.",
    );
    for (const text of shown) expect(text).not.toContain("Jarvis 2");
  });

  it("a second press while the gate is read stops and nothing starts", async () => {
    const h = toggleHarness({ enabled: true, consentValid: true });
    const gate = deferred<{ enabled: boolean; consentValid: boolean }>();
    h.setReadGate(() => gate.promise);
    const first = h.toggle.toggle();
    expect(await h.toggle.toggle()).toBe("stopped");
    gate.resolve({ enabled: true, consentValid: true });
    expect(await first).toBe("stopped");
    expect(h.calls).toEqual(["stop"]);
  });

  it("a second press while start is in flight stops it", async () => {
    const h = toggleHarness({ enabled: true, consentValid: true });
    const start = deferred<DesktopJarvis2Result>();
    h.setStart(() => start.promise);
    const first = h.toggle.toggle();
    await Promise.resolve();
    await Promise.resolve();
    expect(await h.toggle.toggle()).toBe("stopped");
    start.resolve({ ok: false, error: "cancelled_during_startup" });
    expect(await first).toBe("stopped");
    expect(h.calls).toEqual(["start", "stop"]);
  });

  it("a second press whose stop ran before the start came up still ends stopped", async () => {
    const h = toggleHarness({ enabled: true, consentValid: true });
    const start = deferred<DesktopJarvis2Result>();
    h.setStart(() => start.promise);
    const first = h.toggle.toggle();
    await Promise.resolve();
    await Promise.resolve();
    expect(await h.toggle.toggle()).toBe("stopped");
    // The start handler had not taken the session yet, so it came up anyway.
    start.resolve({ ok: true, value: {} });
    expect(await first).toBe("stopped");
    expect(h.calls).toEqual(["start", "stop", "stop"]);
  });
});
