/**
 * The Ask Persi global shortcut. A new chord is checked before the settings save it, taken
 * before the old one is let go, and the old one stays active when the new one cannot be had, so a
 * saved shortcut is always the one that works or the save is refused.
 */
import {
  LIVE_AGENT_SETUP_REFUSALS,
  LIVE_AGENT_WINDOWS,
  liveAgentAvailableOn,
  type LiveAgentBridgeError,
  type LiveAgentConfig,
} from "@specweave-studio/shared/liveAgent/protocol";
import type { StartResult } from "./LiveAgentSession.ts";
import { ShortcutSuppression, type SuppressingContents } from "../snapShot/shortcutSuppression.ts";

import {
  canonicalAccelerator,
  type GlobalShortcutRegistry,
} from "../quickEntry/GlobalShortcutRegistry.ts";

export const LIVE_AGENT_SHORTCUT_OWNER = "live-agent";

type ShortcutConfig = Pick<LiveAgentConfig, "enabled" | "shortcut">;

/**
 * The chord a settings patch would leave active: its own `enabled` and `shortcut`, the current
 * config's for what it leaves out. Undefined when the patch leaves something out and the current
 * config is unknown.
 */
export function shortcutAfter(
  patch: unknown,
  current: ShortcutConfig | null,
): string | null | undefined {
  const fields =
    typeof patch === "object" && patch !== null ? (patch as Record<string, unknown>) : {};
  const enabled = typeof fields.enabled === "boolean" ? fields.enabled : current?.enabled;
  const shortcut = typeof fields.shortcut === "string" ? fields.shortcut : current?.shortcut;
  if (enabled === false) return null;
  if (enabled === undefined || shortcut === undefined) return undefined;
  return shortcut;
}

/** A chord taken while its settings save runs (L1): kept when the save holds, let go if not. */
export interface ShortcutReservation {
  /** False when the chord could not be taken: nothing is saved. */
  readonly ok: boolean;
  /** The save held: follow the saved config. False when its chord is not the active one. */
  readonly commit: (saved: ShortcutConfig) => boolean;
  /** The save failed: let go of the reserved chord; the old one keeps working. */
  readonly rollback: () => void;
}

export interface LiveAgentShortcut {
  /** The chord that starts a session now, or null. */
  readonly active: () => string | null;
  /** Report only a lost saved binding, in the spelling displayed by setup. */
  readonly onLost: (listener: (shortcut: string) => void) => () => void;
  /** Previous registration to restore after a failed save, even during recording. */
  readonly retained: () => string | null;
  /** A shortcut in the patch must be available to this owner now. */
  readonly admits: (patch: unknown) => boolean;
  /**
   * Takes the chord a save would make active before the save runs, so no other app can claim it
   * between a check and the save. `wanted` is `shortcutAfter` of the patch.
   */
  readonly reserve: (wanted: string | null) => ShortcutReservation;
  /** Follows a saved config. False when its shortcut could not be taken; the old one stays. */
  readonly sync: (config: ShortcutConfig) => boolean;
  readonly release: () => void;
  readonly recording: () => boolean;
  /**
   * Whether AltGr plus this chord's key types a character on the PC's active keyboard layout,
   * so setup can warn and offer Change (increment 1954, D-10). Undefined where the check does
   * not apply (macOS, Linux, Windows while Persi Jarvis is off there) or cannot be read.
   */
  readonly altGrClash: (shortcut: string) => Promise<boolean | undefined>;
}

/**
 * Windows reads Control+Alt as AltGr, so on many European layouts Control+Alt+<key> is the key
 * that types a character (German AltGr+Q types `@`). A global shortcut on such a chord takes
 * that character from every app. `virtualKey` is the Win32 virtual-key code Electron registers
 * for the chord's key; `shift` is set when the chord also holds Shift.
 */
export interface AltGrChord {
  readonly virtualKey: number;
  readonly shift: boolean;
}

/**
 * Answers whether AltGr (with Shift when the chord holds it) plus the key types a character,
 * dead keys included, on the active keyboard layout. Undefined when it cannot tell.
 */
export type AltGrProbe = (chord: AltGrChord) => boolean | undefined;

// Win32 virtual-key codes for the punctuation keys, as Electron maps accelerator characters
// (US positions; the layout decides what each one types).
const WINDOWS_PUNCTUATION_KEYS: ReadonlyMap<string, number> = new Map([
  [";", 0xba],
  ["=", 0xbb],
  [",", 0xbc],
  ["-", 0xbd],
  [".", 0xbe],
  ["/", 0xbf],
  ["`", 0xc0],
  ["[", 0xdb],
  ["\\", 0xdc],
  ["]", 0xdd],
  ["'", 0xde],
]);

// The shifted characters Electron registers as Shift plus the base key on Windows
// (`KeyboardCodeFromCharCode`): `Control+Alt+@` is Control+Alt+Shift+2.
const WINDOWS_SHIFTED_KEYS: ReadonlyMap<string, number> = new Map([
  [")", 0x30],
  ["!", 0x31],
  ["@", 0x32],
  ["#", 0x33],
  ["$", 0x34],
  ["%", 0x35],
  ["^", 0x36],
  ["&", 0x37],
  ["*", 0x38],
  ["(", 0x39],
  [":", 0xba],
  ["Plus", 0xbb],
  ["<", 0xbc],
  ["_", 0xbd],
  [">", 0xbe],
  ["?", 0xbf],
  ["~", 0xc0],
  ["{", 0xdb],
  ["|", 0xdc],
  ["}", 0xdd],
  ['"', 0xde],
]);

/**
 * The key half of a canonical chord as a Win32 virtual-key code, for keys that can type a
 * character: letters, digits, punctuation and Space. Null for a named key that never types
 * under AltGr (F-keys, arrows, Enter, Tab, Escape and the like). Undefined for a single
 * character this table does not know, so the check answers "unknown" rather than "no clash".
 * Shifted characters (`Plus`, `@`, `~` and the like) are the base key with Shift, as Electron
 * registers them.
 */
export function windowsTypingKeyOf(
  key: string,
): { readonly virtualKey: number; readonly shift: boolean } | null | undefined {
  if (/^[A-Z]$/.test(key) || /^[0-9]$/.test(key))
    return { virtualKey: key.charCodeAt(0), shift: false };
  if (key === "Space") return { virtualKey: 0x20, shift: false };
  const shifted = WINDOWS_SHIFTED_KEYS.get(key);
  if (shifted !== undefined) return { virtualKey: shifted, shift: true };
  const punctuation = WINDOWS_PUNCTUATION_KEYS.get(key);
  if (punctuation !== undefined) return { virtualKey: punctuation, shift: false };
  return [...key].length === 1 ? undefined : null;
}

/**
 * The AltGr chord a Windows accelerator stands for: its modifiers are exactly Control and Alt,
 * with or without Shift, and its key can type. Null for every other chord, which never clashes.
 * Undefined for a Control+Alt chord on a single character the key table does not know.
 */
export function altGrChordOf(accelerator: string): AltGrChord | null | undefined {
  const canonical = canonicalAccelerator(accelerator, "win32");
  if (canonical === null) return null;
  const parts = canonical.split("+");
  const key = parts.pop();
  if (key === undefined) return null;
  const modifiers = new Set(parts);
  if (!modifiers.has("Control") || !modifiers.has("Alt")) return null;
  const shift = modifiers.has("Shift");
  if (modifiers.size !== (shift ? 3 : 2)) return null;
  const typing = windowsTypingKeyOf(key);
  if (typing == null) return typing;
  return { virtualKey: typing.virtualKey, shift: shift || typing.shift };
}

/**
 * The AltGr check, decided without the operating system: true when the chord is an AltGr chord
 * on a Windows machine where Persi Jarvis is on and the probe says it types; false when it is
 * not an AltGr chord or the probe says it does not type; undefined off Windows, with the switch
 * off, with no probe, or when the probe cannot tell or fails. Undefined never warns: setup's
 * shortcut test still proves a press reaches Persi.
 */
export function altGrClashFor(
  accelerator: string,
  platform: NodeJS.Platform,
  probe: AltGrProbe | undefined,
  windows: boolean = LIVE_AGENT_WINDOWS,
): boolean | undefined {
  if (platform !== "win32" || !liveAgentAvailableOn(platform, windows)) return undefined;
  const chord = altGrChordOf(accelerator);
  if (chord === null) return false;
  if (chord === undefined || probe === undefined) return undefined;
  try {
    const types = probe(chord);
    return typeof types === "boolean" ? types : undefined;
  } catch {
    return undefined;
  }
}

/** The Win32 calls the AltGr probe makes, so its reading is tested without user32. */
export interface WindowsKeyboardApi {
  /** `GetKeyboardLayout` of the foreground window's thread, else of the calling thread. */
  readonly activeLayout: () => bigint;
  /** `MapVirtualKeyExW(virtualKey, MAPVK_VK_TO_VSC, layout)`. */
  readonly scanCodeOf: (virtualKey: number, layout: bigint) => number;
  /**
   * `ToUnicodeEx` with flag 4, so the thread's dead-key state is left alone. Writes UTF-16 into
   * `out` and answers its count: above zero for characters, below zero for a dead key.
   */
  readonly toUnicode: (
    virtualKey: number,
    scanCode: number,
    keyState: Buffer,
    out: Buffer,
    layout: bigint,
  ) => number;
}

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LSHIFT = 0xa0;
const VK_LCONTROL = 0xa2;
const VK_RMENU = 0xa5;
const KEY_DOWN = 0x80;

/** Reads the AltGr probe off the keyboard calls: a printable character or a dead key types. */
export function altGrProbeWithApi(api: WindowsKeyboardApi): AltGrProbe {
  return ({ virtualKey, shift }) => {
    const layout = api.activeLayout();
    const keyState = Buffer.alloc(256);
    // AltGr is Right Alt with the Left Control Windows adds for it.
    for (const down of [VK_CONTROL, VK_MENU, VK_LCONTROL, VK_RMENU]) keyState[down] = KEY_DOWN;
    if (shift) {
      keyState[VK_SHIFT] = KEY_DOWN;
      keyState[VK_LSHIFT] = KEY_DOWN;
    }
    const out = Buffer.alloc(16);
    const count = api.toUnicode(
      virtualKey,
      api.scanCodeOf(virtualKey, layout),
      keyState,
      out,
      layout,
    );
    if (count < 0) return true;
    if (count === 0) return false;
    const text = out.subarray(0, Math.min(count, out.byteLength / 2) * 2).toString("utf16le");
    // A control character is what Control alone makes, not a character AltGr types.
    return [...text].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    });
  };
}

let windowsAltGrProbe: Promise<AltGrProbe> | undefined;

/**
 * The real probe, through the same `ffi-rs` route to user32 the desktop already uses for the
 * foreground window (`electron/WindowsForeground.ts`). Loaded on first use, on Windows only.
 */
export function loadWindowsAltGrProbe(): Promise<AltGrProbe> {
  windowsAltGrProbe ??= loadProbeOnce().catch((error: unknown) => {
    // A failed load is not remembered: the next check tries again.
    windowsAltGrProbe = undefined;
    throw error;
  });
  return windowsAltGrProbe;
}

function loadProbeOnce(): Promise<AltGrProbe> {
  return import("ffi-rs").then(({ DataType, load, open }) => {
    const user32 = "studio-user32-keyboard";
    open({ library: user32, path: "user32.dll" });
    const MAPVK_VK_TO_VSC = 0;
    const TOUNICODE_KEEP_KEYBOARD_STATE = 0x4;
    return altGrProbeWithApi({
      activeLayout: () => {
        const window = load({
          library: user32,
          funcName: "GetForegroundWindow",
          retType: DataType.BigInt,
          paramsType: [],
          paramsValue: [],
        }) as bigint;
        const thread =
          window === 0n
            ? 0
            : load({
                library: user32,
                funcName: "GetWindowThreadProcessId",
                retType: DataType.U32,
                paramsType: [DataType.BigInt, DataType.BigInt],
                paramsValue: [window, 0n],
              });
        return load({
          library: user32,
          funcName: "GetKeyboardLayout",
          retType: DataType.BigInt,
          paramsType: [DataType.U32],
          paramsValue: [thread],
        }) as bigint;
      },
      scanCodeOf: (virtualKey, layout) =>
        load({
          library: user32,
          funcName: "MapVirtualKeyExW",
          retType: DataType.U32,
          paramsType: [DataType.U32, DataType.U32, DataType.BigInt],
          paramsValue: [virtualKey, MAPVK_VK_TO_VSC, layout],
        }),
      toUnicode: (virtualKey, scanCode, keyState, out, layout) =>
        load({
          library: user32,
          funcName: "ToUnicodeEx",
          retType: DataType.I32,
          paramsType: [
            DataType.U32,
            DataType.U32,
            DataType.U8Array,
            DataType.U8Array,
            DataType.I32,
            DataType.U32,
            DataType.BigInt,
          ],
          paramsValue: [
            virtualKey,
            scanCode,
            keyState,
            out,
            out.byteLength / 2,
            TOUNICODE_KEEP_KEYBOARD_STATE,
            layout,
          ],
        }),
    });
  });
}

/** How the shortcut reads the AltGr check. Both are for tests; the defaults are the real ones. */
export interface AltGrCheckOptions {
  /** The build switch, `LIVE_AGENT_WINDOWS` unless a test injects it. */
  readonly windows?: boolean;
  /** Loads the probe; `loadWindowsAltGrProbe` unless a test injects one. */
  readonly probe?: () => Promise<AltGrProbe>;
}

export function makeLiveAgentShortcut(
  registry: () => GlobalShortcutRegistry,
  open: (shortcut: string) => void,
  platform: NodeJS.Platform,
  onChanged?: () => void,
  altGr: AltGrCheckOptions = {},
): LiveAgentShortcut {
  const windows = altGr.windows ?? LIVE_AGENT_WINDOWS;
  const altGrClash = async (shortcut: string): Promise<boolean | undefined> => {
    // Decided first without a probe: off Windows nothing loads, and a chord that is not
    // Control+Alt never needs the layout.
    const known = altGrClashFor(shortcut, platform, undefined, windows);
    if (known !== undefined || platform !== "win32" || !liveAgentAvailableOn(platform, windows))
      return known;
    const probe = await (altGr.probe ?? loadWindowsAltGrProbe)().catch(() => undefined);
    return altGrClashFor(shortcut, platform, probe, windows);
  };
  let held: string | null = null;
  const same = (a: string | null, b: string | null) =>
    a !== null &&
    b !== null &&
    canonicalAccelerator(a, platform) === canonicalAccelerator(b, platform);
  const register = (wanted: string) =>
    registry().register(LIVE_AGENT_SHORTCUT_OWNER, wanted, () => {
      // A retired callback or a reservation that has not committed is never a press.
      if (held && same(wanted, held) && owned(wanted) && !registry().isRecordingSuppressed())
        open(held);
    }).ok;
  const sync = (config: ShortcutConfig): boolean => {
    const wanted = config.enabled ? config.shortcut : null;
    const shortcuts = registry();
    // The registry can lose a chord (another app took it during shortcut recording): then the
    // same config takes it again rather than trusting the remembered one (L-02).
    if (held !== null && shortcuts.ownerOf(held) !== LIVE_AGENT_SHORTCUT_OWNER) held = null;
    if (wanted !== null && shortcuts.isRecordingSuppressed()) return false;
    if (wanted === held) return true;
    if (wanted === null) {
      shortcuts.unregister(LIVE_AGENT_SHORTCUT_OWNER);
      held = null;
      onChanged?.();
      return true;
    }
    // Take the new chord first: if it is refused, the old one keeps working.
    if (!register(wanted)) return false;
    if (held !== null && !same(held, wanted)) shortcuts.unregister(LIVE_AGENT_SHORTCUT_OWNER, held);
    held = wanted;
    onChanged?.();
    return true;
  };
  const owned = (chord: string) => registry().ownerOf(chord) === LIVE_AGENT_SHORTCUT_OWNER;
  const retained = () => (held !== null && owned(held) ? held : null);
  return {
    retained,
    altGrClash,
    onLost: (listener) =>
      registry().onLost((owner, chord) => {
        // The registry normalizes aliases and modifier order. A pending reservation
        // can also be lost, but its save already reports that failure.
        if (owner === LIVE_AGENT_SHORTCUT_OWNER && held && same(held, chord)) listener(held);
      }),
    recording: () => registry().isRecordingSuppressed(),
    active: () => (registry().isRecordingSuppressed() ? null : retained()),
    admits: (patch) => {
      if (typeof patch !== "object" || patch === null) return true;
      const wanted = (patch as { readonly shortcut?: unknown }).shortcut;
      if (typeof wanted !== "string") return true;
      if (registry().isRecordingSuppressed()) return false;
      if (wanted === held && registry().ownerOf(wanted) === LIVE_AGENT_SHORTCUT_OWNER) return true;
      return registry().probe(LIVE_AGENT_SHORTCUT_OWNER, wanted).ok;
    },
    reserve: (wanted) => {
      const settle: ShortcutReservation = { ok: true, commit: sync, rollback: () => undefined };
      if (wanted === null) return settle;
      // A suppressed registry records a preference without actually securing the chord.
      if (registry().isRecordingSuppressed())
        return { ok: false, commit: () => false, rollback: () => undefined };
      // Already ours (taken earlier and never let go): nothing to take, nothing to give back.
      if (owned(wanted)) return settle;
      if (!register(wanted)) return { ok: false, commit: () => false, rollback: () => undefined };
      let pending = true;
      const rollback = () => {
        if (!pending) return;
        pending = false;
        registry().unregister(LIVE_AGENT_SHORTCUT_OWNER, wanted);
      };
      return {
        ok: true,
        commit: (saved) => {
          if (!pending) return sync(saved);
          pending = false;
          if (!saved.enabled || !same(saved.shortcut, wanted)) {
            // The service saved something else: give the reserved chord back, follow the save.
            if (owned(wanted)) registry().unregister(LIVE_AGENT_SHORTCUT_OWNER, wanted);
            return sync(saved);
          }
          // The reservation is checked again at commit (round 3 review, L1): shortcut recording
          // may have let it go and another app taken it. Then the old chord is kept and the
          // saved one is taken now or reported as not active.
          if (registry().isRecordingSuppressed()) {
            if (owned(wanted)) registry().unregister(LIVE_AGENT_SHORTCUT_OWNER, wanted);
            return false;
          }
          if (!owned(wanted)) return sync(saved);
          if (held !== null && !same(held, wanted))
            registry().unregister(LIVE_AGENT_SHORTCUT_OWNER, held);
          held = wanted;
          onChanged?.();
          return true;
        },
        rollback,
      };
    },
    sync,
    release: () => {
      const had = held !== null;
      if (had) registry().unregister(LIVE_AGENT_SHORTCUT_OWNER);
      held = null;
      if (had) onChanged?.();
    },
  };
}

/** Keep the OS registration throughout setup. Only the talk callback changes destination.
 * Each document holds its own claim through blur/hide, until close, navigation or a crash.
 * The sidebar button, the menu and the shortcut share this one activation: the same start, the
 * same "bring a running session forward", and the same routing of a refusal to setup. */
export function makeLiveAgentActivation(options: {
  start: () => Promise<StartResult>;
  tested: (shortcut: string, taken?: boolean) => void;
  opened: () => void;
  refused: (reason: LiveAgentBridgeError) => void;
}) {
  const setup = new ShortcutSuppression(() => undefined);
  let opening: {
    talk: boolean;
    quiet: boolean;
    showSetup: (() => void) | undefined;
    done: Promise<StartResult>;
  } | null = null;
  /**
   * Starts or brings forward a session. A refusal with its next step in setup calls `showSetup`;
   * any other is told as a notice, unless `quiet`: the sidebar button tells its own. Answers the
   * start's result; a call that joins a pending one answers that one's.
   */
  const open = (showSetup?: () => void, talk = false, quiet = false): Promise<StartResult> => {
    if (setup.suppressed) {
      // The setup window is open and testing the shortcut: it is the next step already.
      showSetup?.();
      return Promise.resolve({ ok: false, error: "not_configured" });
    }
    if (opening) {
      // A shortcut may join a pending menu launch. The menu and the sidebar never listen. A menu
      // or shortcut press that joins a sidebar start takes over its refusal: main reveals setup or
      // tells the notice, once. A sidebar click that joins a shortcut start may tell it again,
      // which is rare and harmless.
      // Each talk press toggles the mic (M3-07), so presses that join a pending start keep their
      // parity: an even number asks for no listening.
      if (talk) opening.talk = !opening.talk;
      if (opening.quiet && !quiet) {
        opening.quiet = false;
        opening.showSetup = showSetup ?? opening.showSetup;
      }
      return opening.done;
    }
    const request = { talk, quiet, showSetup };
    const done = options.start().then(
      (result) => {
        opening = null;
        if (result.ok) {
          if (request.talk && !setup.suppressed) options.opened();
          return result;
        }
        if (request.showSetup && LIVE_AGENT_SETUP_REFUSALS.includes(result.error))
          request.showSetup();
        else if (!request.quiet) options.refused(result.error);
        return result;
      },
      () => {
        opening = null;
        if (!request.quiet) options.refused("unavailable");
        return { ok: false, error: "unavailable" } as const;
      },
    );
    // The same object, so a shortcut that joins turns on listening for this start.
    opening = Object.assign(request, { done });
    return done;
  };
  return {
    open,
    test: (contents: SuppressingContents, active: boolean) => setup.set({ contents }, active),
    lost: (shortcut: string) => {
      if (setup.suppressed) options.tested(shortcut, true);
      else options.refused("shortcut_taken");
    },
    press: (shortcut: string, showSetup: () => void) => {
      if (setup.suppressed) options.tested(shortcut);
      else void open(showSetup, true);
    },
  };
}
