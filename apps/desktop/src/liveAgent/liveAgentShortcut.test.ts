/**
 * The talk shortcut on Windows (increment 1954, T-18, AC-06): Control+Alt+H is registered as on
 * every platform, and setup learns whether AltGr plus the chord's key types a character on the
 * PC's active keyboard layout. The Windows path is exercised by injecting the build switch and a
 * fake keyboard, never by flipping `LIVE_AGENT_WINDOWS`.
 */
import { describe, expect, it, vi } from "vite-plus/test";

const ffi = vi.hoisted(() => ({ opens: 0 }));
vi.mock("ffi-rs", () => ({
  DataType: {},
  load: () => 0,
  open: () => {
    ffi.opens += 1;
    if (ffi.opens === 1) throw new Error("user32.dll not loaded yet");
  },
}));

import { LIVE_AGENT_WINDOWS } from "@specweave-studio/shared/liveAgent/protocol";
import { makeGlobalShortcutRegistry } from "../quickEntry/GlobalShortcutRegistry.ts";
import {
  altGrChordOf,
  altGrClashFor,
  altGrProbeWithApi,
  loadWindowsAltGrProbe,
  makeLiveAgentShortcut,
  type AltGrProbe,
  type WindowsKeyboardApi,
} from "./liveAgentShortcut.ts";

const US = 0x0409_0409n;
const GERMAN = 0x0407_0407n;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;

/**
 * A keyboard with only AltGr rows: what AltGr (and AltGr with Shift) plus each virtual key
 * types. A string types it; -1 is a dead key; missing types nothing. Like Windows, it reads a
 * row only when the key state holds Control and Alt down: without them the key is not AltGr.
 */
function keyboard(rows: Record<number, string | -1>, shiftedRows: Record<number, string> = {}) {
  const calls: Array<{ virtualKey: number; shift: boolean; layout: bigint }> = [];
  const api = (layout: bigint): WindowsKeyboardApi => ({
    activeLayout: () => layout,
    scanCodeOf: (virtualKey) => virtualKey + 0x100,
    toUnicode: (virtualKey, scanCode, keyState, out, used) => {
      expect(scanCode).toBe(virtualKey + 0x100);
      const shift = keyState[VK_SHIFT] === 0x80;
      calls.push({ virtualKey, shift, layout: used });
      if (keyState[VK_CONTROL] !== 0x80 || keyState[VK_MENU] !== 0x80) return 0;
      const typed = shift ? shiftedRows[virtualKey] : rows[virtualKey];
      if (typed === undefined) return 0;
      if (typed === -1) return -1;
      out.write(typed, "utf16le");
      return typed.length;
    },
  });
  return { api, calls };
}

// AltGr rows a German layout has: Q types @, E types €, 7 types {, + types ~.
const german = keyboard({ 0x51: "@", 0x45: "\u20ac", 0x37: "{", 0xbb: "~" });
const germanProbe = altGrProbeWithApi(german.api(GERMAN));
// A US layout has no AltGr rows; Control alone would make control characters, never typed.
const usProbe = altGrProbeWithApi(keyboard({}).api(US));

describe("the AltGr check (D-10)", () => {
  it("finds no clash for the default chord on a US layout", () => {
    expect(altGrClashFor("Control+Alt+H", "win32", usProbe, true)).toBe(false);
    expect(altGrClashFor("Control+Alt+Q", "win32", usProbe, true)).toBe(false);
  });

  it("finds the German AltGr+Q clash and leaves AltGr+H alone", () => {
    expect(altGrClashFor("Control+Alt+Q", "win32", germanProbe, true)).toBe(true);
    expect(altGrClashFor("Ctrl+Alt+e", "win32", germanProbe, true)).toBe(true);
    expect(altGrClashFor("CommandOrControl+Alt+7", "win32", germanProbe, true)).toBe(true);
    expect(altGrClashFor("Control+Alt+H", "win32", germanProbe, true)).toBe(false);
    expect(german.calls.at(-1)).toEqual({ virtualKey: 0x48, shift: false, layout: GERMAN });
    // The rows above answer only because the probe holds AltGr down: the same key with no
    // modifiers, or with Control alone, types nothing from them.
    const api = german.api(GERMAN);
    const plain = Buffer.alloc(256);
    expect(api.toUnicode(0x51, 0x151, plain, Buffer.alloc(16), GERMAN)).toBe(0);
    plain[VK_CONTROL] = 0x80;
    expect(api.toUnicode(0x51, 0x151, plain, Buffer.alloc(16), GERMAN)).toBe(0);
  });

  it("reads Shift, dead keys and control characters off the layout", () => {
    const layout = keyboard({ 0xc0: -1, 0x48: "\b" }, { 0x51: "\u03a9" });
    const probe = altGrProbeWithApi(layout.api(GERMAN));
    // AltGr+Shift+Q types on this layout; AltGr+Q alone does not.
    expect(altGrClashFor("Control+Alt+Shift+Q", "win32", probe, true)).toBe(true);
    expect(altGrClashFor("Control+Alt+Q", "win32", probe, true)).toBe(false);
    // A dead key starts an accent: it types.
    expect(altGrClashFor("Control+Alt+`", "win32", probe, true)).toBe(true);
    // A control character is not a typed character.
    expect(altGrClashFor("Control+Alt+H", "win32", probe, true)).toBe(false);
    // Plus is the = key with Shift, as Electron registers it.
    expect(altGrChordOf("Control+Alt+Plus")).toEqual({ virtualKey: 0xbb, shift: true });
    expect(altGrChordOf("Control+Alt+Shift+Space")).toEqual({ virtualKey: 0x20, shift: true });
  });

  it("probes shifted characters as Shift plus the base key, and never guesses an unknown one", () => {
    // Electron registers Control+Alt+@ as Control+Alt+Shift+2 and Control+Alt+~ as
    // Control+Alt+Shift+` on Windows.
    expect(altGrChordOf("Control+Alt+@")).toEqual({ virtualKey: 0x32, shift: true });
    expect(altGrChordOf("Control+Alt+~")).toEqual({ virtualKey: 0xc0, shift: true });
    expect(altGrChordOf('Control+Alt+"')).toEqual({ virtualKey: 0xde, shift: true });
    const layout = keyboard({}, { 0xc0: "\u2248" });
    const probe = altGrProbeWithApi(layout.api(GERMAN));
    expect(altGrClashFor("Control+Alt+~", "win32", probe, true)).toBe(true);
    expect(altGrClashFor("Control+Alt+@", "win32", probe, true)).toBe(false);
    // A single character outside the key table is unknown, not "no clash".
    const asked = vi.fn<AltGrProbe>(() => false);
    expect(altGrChordOf("Control+Alt+\u00e4")).toBeUndefined();
    expect(altGrClashFor("Control+Alt+\u00e4", "win32", asked, true)).toBeUndefined();
    expect(asked).not.toHaveBeenCalled();
  });

  it("never warns for a chord that is not exactly Control+Alt, without asking the layout", () => {
    const probe = vi.fn<AltGrProbe>(() => true);
    for (const chord of [
      "Control+Shift+Q",
      "Alt+Q",
      "Control+Q",
      "Alt+Shift+Q",
      "Control+Alt+Super+Q",
      "Control+Alt+F5",
      "Control+Alt+Up",
      "Control+Alt+Enter",
      "Command+Alt+Q",
      "AltGr+Q",
      "not a chord",
    ])
      expect(altGrClashFor(chord, "win32", probe, true), chord).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it("never warns on macOS, Linux or a Windows build with the switch off", () => {
    const probe = vi.fn<AltGrProbe>(() => true);
    expect(altGrClashFor("Control+Alt+Q", "darwin", probe, true)).toBeUndefined();
    expect(altGrClashFor("Control+Alt+Q", "linux", probe, true)).toBeUndefined();
    expect(altGrClashFor("Control+Alt+Q", "win32", probe, false)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(LIVE_AGENT_WINDOWS).toBe(false);
    expect(altGrClashFor("Control+Alt+Q", "win32", probe)).toBeUndefined();
  });

  it("claims nothing when the layout cannot be read", () => {
    expect(altGrClashFor("Control+Alt+Q", "win32", undefined, true)).toBeUndefined();
    expect(altGrClashFor("Control+Alt+Q", "win32", () => undefined, true)).toBeUndefined();
    const broken: AltGrProbe = () => {
      throw new Error("user32 refused");
    };
    expect(altGrClashFor("Control+Alt+Q", "win32", broken, true)).toBeUndefined();
  });
});

describe("the user32 probe loader", () => {
  it("tries again after a failed load instead of remembering the failure", async () => {
    await expect(loadWindowsAltGrProbe()).rejects.toThrow("user32.dll not loaded yet");
    const probe = await loadWindowsAltGrProbe();
    expect(typeof probe).toBe("function");
    expect(await loadWindowsAltGrProbe()).toBe(probe);
    expect(ffi.opens).toBe(2);
  });
});

describe("the talk shortcut on win32", () => {
  function backend() {
    const live = new Map<string, () => void>();
    const register = vi.fn((accelerator: string, onPress: () => void) => {
      live.set(accelerator, onPress);
      return true;
    });
    const registry = makeGlobalShortcutRegistry(
      { register, unregister: (accelerator) => void live.delete(accelerator) },
      "win32",
    );
    return { registry, live, register };
  }

  it("registers Control+Alt+H through the global shortcut table as before", () => {
    for (const windows of [false, true]) {
      const { registry, live, register } = backend();
      const open = vi.fn();
      const probe = vi.fn(async () => germanProbe);
      const keeper = makeLiveAgentShortcut(() => registry, open, "win32", undefined, {
        windows,
        probe,
      });
      expect(keeper.sync({ enabled: true, shortcut: "Control+Alt+H" })).toBe(true);
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0]![0]).toBe("Control+Alt+H");
      expect(keeper.active()).toBe("Control+Alt+H");
      live.get("Control+Alt+H")!();
      expect(open).toHaveBeenCalledWith("Control+Alt+H");
      // A German layout clash does not stop the chord: setup warns and offers Change.
      expect(keeper.sync({ enabled: true, shortcut: "Control+Alt+Q" })).toBe(true);
      expect([...live.keys()]).toEqual(["Control+Alt+Q"]);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it("reports altGrClash for setup only with the switch on", async () => {
    const { registry } = backend();
    const probe = vi.fn(async () => germanProbe);
    const on = makeLiveAgentShortcut(() => registry, vi.fn(), "win32", undefined, {
      windows: true,
      probe,
    });
    expect(await on.altGrClash("Control+Alt+H")).toBe(false);
    expect(await on.altGrClash("Control+Alt+Q")).toBe(true);
    expect(await on.altGrClash("Control+Shift+Q")).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);

    const off = makeLiveAgentShortcut(() => registry, vi.fn(), "win32", undefined, { probe });
    expect(await off.altGrClash("Control+Alt+Q")).toBeUndefined();
    const failing = makeLiveAgentShortcut(() => registry, vi.fn(), "win32", undefined, {
      windows: true,
      probe: () => Promise.reject(new Error("no ffi")),
    });
    expect(await failing.altGrClash("Control+Alt+Q")).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("never checks on macOS or Linux", async () => {
    const probe = vi.fn(async () => germanProbe);
    for (const platform of ["darwin", "linux"] as const) {
      const registry = makeGlobalShortcutRegistry(
        { register: () => true, unregister: () => undefined },
        platform,
      );
      const keeper = makeLiveAgentShortcut(() => registry, vi.fn(), platform, undefined, {
        windows: true,
        probe,
      });
      expect(await keeper.altGrClash("Control+Alt+Q")).toBeUndefined();
    }
    expect(probe).not.toHaveBeenCalled();
  });
});
