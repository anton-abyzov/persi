import type { LiveAgentConnectionCode } from "@specweave-studio/shared/liveAgent/modelRoutes";
import { LIVE_AGENT_NAME } from "@specweave-studio/shared/liveAgent/names";
import type { LiveAgentPlanChoice } from "@specweave-studio/shared/liveAgent/planStatus";
import {
  isLiveAgentShare,
  LIVE_AGENT_SHAREABLE_APPS_MAX,
  LIVE_AGENT_WINDOWS,
  liveAgentAvailableOn,
  type LiveAgentShareableApp,
} from "@specweave-studio/shared/liveAgent/protocol";
import type {
  PracticeSignal,
  LiveAgentBridge,
  LiveAgentBridgeResult,
  LiveAgentConfig,
  LiveAgentConfigPatch,
  LiveAgentPermissionAction,
  LiveAgentPermissionName,
  LiveAgentPermissionReport,
  LiveAgentPlatform,
} from "@specweave-studio/shared/liveAgent/protocol";

import { useCallback, useLayoutEffect, useRef } from "react";
import type { useTx } from "../../i18n";
import { randomUUID } from "../../lib/utils";

/**
 * An optional bridge method for the permission buttons. The frozen bridge only checks; when the
 * desktop preload also offers this, each row gets Allow, Open System Settings and Show in Finder.
 */
type PermissionActions = {
  readonly testShortcut?: (listener: (shortcut: string, taken: boolean) => void) => () => void;
  readonly permissionAction?: (
    name: LiveAgentPermissionName,
    action: Exclude<LiveAgentPermissionAction, "check"> | "elevenLabsCheck" | "rehearsalCheck",
    practice?: {
      readonly id: string;
      readonly onReady: () => void;
      readonly inline?: "silent" | "reply";
      readonly onSignal?: (signal: PracticeSignal) => void;
    },
  ) => Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>>;
  readonly cancelVoiceCheck?: (id: string) => Promise<unknown>;
  /**
   * The ChatGPT plan check; `recheck` runs a new one. Absent on desktop builds before it. The
   * value is read with `parsePlanStatus` before anything is shown.
   */
  readonly planStatus?: (recheck: boolean) => Promise<LiveAgentBridgeResult<unknown>>;
  /** Saves the plan's speed tier or model; answers the plan status, read with `parsePlanStatus`. */
  readonly planChoose?: (choice: LiveAgentPlanChoice) => Promise<LiveAgentBridgeResult<unknown>>;
  /**
   * The ChatGPT voice check. `run: false` reads the last result for this Mac; `run: true` runs a
   * new check, which uses some of the plan's voice allowance, so only a click asks for it. It plays
   * a test sentence made on this Mac into the hidden voice window, never the microphone. Absent
   * on desktop builds before it. The value is read with `parsePlanVoiceCheck`.
   */
  readonly planVoiceCheck?: (
    run: boolean,
    /** Only with `run`: each step of the running check, as the desktop names it. */
    onStep?: (step: string) => void,
  ) => Promise<LiveAgentBridgeResult<unknown>>;
  /**
   * The sidebar button's start: the same activation as the File menu and the talk shortcut, in
   * the desktop's main process. Absent on desktop builds before it, which use `start`.
   */
  readonly activate?: () => Promise<LiveAgentBridgeResult<unknown>>;
  /**
   * The helper's platform, from its hello reply. A Windows desktop sends `"windows"`; a macOS
   * desktop leaves it out, which reads as macOS.
   */
  readonly platform?: LiveAgentPlatform;
};

/**
 * The talk shortcut's local state beside the saved settings. `shortcutTaken`: another feature or
 * app owns it. `altGrClash` (Windows only): on the active keyboard layout the chord is AltGr plus
 * a key that types a character, so pressing it would also type. The desktop computes it; absent
 * means no clash, as on macOS and on desktops from before it.
 */
export type LiveAgentShortcutStatus = {
  readonly shortcutTaken?: true;
  readonly altGrClash?: boolean;
};
export type HandsConfig = LiveAgentConfig & LiveAgentShortcutStatus;

export type HandsBridge = Omit<LiveAgentBridge, "getConfig" | "saveConfig"> &
  PermissionActions & {
    /** Local registration state is never written to the server. */
    getConfig(): Promise<LiveAgentBridgeResult<HandsConfig>>;
    saveConfig(patch: LiveAgentConfigPatch): Promise<LiveAgentBridgeResult<HandsConfig>>;
  };

/** The client platform Electron's preload reports, or undefined in a browser and in tests. */
function clientPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const read = window.desktopBridge?.getClientPlatform;
    return typeof read === "function" ? read() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which helper this bridge drives: the bridge's own `platform` first, then the desktop's client
 * platform. Anything else reads as macOS, so every macOS screen stays as it was.
 */
export function liveAgentPlatform(
  bridge?: Pick<HandsBridge, "platform"> | null,
): LiveAgentPlatform {
  if (bridge?.platform === "windows") return "windows";
  if (bridge?.platform === "macos") return "macos";
  return clientPlatform() === "win32" ? "windows" : "macos";
}

/**
 * Windows copy for a sentence written for the Mac: "Mac" becomes "PC". The macOS text is returned
 * unchanged, so the consent wording stays word for word apart from that one word.
 */
export function forPlatform(text: string, platform: LiveAgentPlatform): string {
  return platform === "windows" ? text.replace(/\bMac\b/g, "PC") : text;
}

/**
 * A translator whose sentences say "PC" where the Mac ones say "Mac", on Windows only. The values
 * filled in (an app's or a server's name) are never rewritten. On macOS it is `tx` itself.
 */
export function platformTx<V extends Readonly<Record<string, string | number>>>(
  tx: (phrase: string, values?: V) => string,
  platform: LiveAgentPlatform,
): (phrase: string, values?: V) => string {
  if (platform !== "windows") return tx;
  return (phrase, values) => {
    if (!values) return forPlatform(tx(phrase), platform);
    const names = Object.keys(values).filter((name) => typeof values[name] === "string");
    const marked = { ...values } as Record<string, string | number>;
    names.forEach((name, i) => (marked[name] = `\u0000${i}\u0000`));
    return names.reduce(
      (text, name, i) => text.split(`\u0000${i}\u0000`).join(String(values[name])),
      forPlatform(tx(phrase, marked as V), platform),
    );
  };
}

/** A talk shortcut as the platform writes it: Option and Command on a Mac, Ctrl and Alt on a PC. */
export function platformShortcut(shortcut: string, platform: LiveAgentPlatform): string {
  if (platform !== "windows") return macStyleShortcut(shortcut);
  return shortcut
    .split("+")
    .map((part) => WINDOWS_KEY_NAMES[part] ?? part)
    .join(" + ");
}

/** PC key names, the same as the key caps `talkKeyParts` draws in TalkShortcut. */
const WINDOWS_KEY_NAMES: Readonly<Record<string, string>> = {
  Control: "Ctrl",
  CmdOrCtrl: "Ctrl",
  CommandOrControl: "Ctrl",
  Option: "Alt",
  Command: "Win",
  Cmd: "Win",
  Super: "Win",
  Meta: "Win",
  Return: "Enter",
};

/** The same mapping as `macShortcut` in HandsArtwork, kept here so this module imports no art. */
function macStyleShortcut(shortcut: string): string {
  return shortcut
    .split("+")
    .map((part) =>
      part === "Alt"
        ? "Option"
        : part === "CmdOrCtrl" || part === "CommandOrControl"
          ? "Command"
          : part,
    )
    .join(" + ");
}

/** Whether the desktop says this shortcut clashes with AltGr on the active Windows layout. */
export function shortcutClashesWithAltGr(
  config: LiveAgentShortcutStatus | null | undefined,
  platform: LiveAgentPlatform,
): boolean {
  return platform === "windows" && config?.altGrClash === true;
}

/**
 * What replaces the macOS grants on Windows (design 7.1): capture, UI Automation and the stop
 * hooks need no Windows setting, so their rows only say so. `{name}` is the agent's name. The
 * microphone row sends `permissionAction("microphone", "request")` while it reads `missing` and
 * `"openPane"` once refused; the Windows helper opens `ms-settings:privacy-microphone` for that
 * (design 5.1), as the macOS helper opens System Settings.
 */
export const WINDOWS_ACCESS_ROWS = [
  {
    name: "screen",
    text: "Screen capture: no Windows setting needed. Windows shows a yellow border while {name} looks.",
  },
  { name: "accessibility", text: "Reading apps: no Windows setting needed." },
  { name: "inputMonitoring", text: "Stop keys: no Windows setting needed." },
] as const satisfies readonly { name: LiveAgentPermissionName; text: string }[];

/** A failed list never changes the saved share or offers arbitrary URLs as app icons. */
export async function listShareableApps(
  bridge: HandsBridge,
): Promise<readonly LiveAgentShareableApp[]> {
  try {
    const result = await bridge.shareableApps?.();
    if (
      !result?.ok ||
      !Array.isArray(result.value) ||
      result.value.length > LIVE_AGENT_SHAREABLE_APPS_MAX
    )
      return [];
    // A PC lists app ids and .exe paths: each row is checked in the form of the bridge's helper.
    const platform = liveAgentPlatform(bridge);
    return result.value.filter(
      ({ bundleId, name, path, icon }) =>
        isLiveAgentShare({ kind: "app", bundleId, name, path }, platform) &&
        (icon === null ||
          (typeof icon === "string" && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(icon))),
    );
  } catch {
    return [];
  }
}

/** Only the surface that opened this microphone check may stop it. */
export function useVoicePractice(bridge: HandsBridge) {
  const current = useRef<string | null>(null);
  const stop = useCallback(() => {
    const id = current.current;
    current.current = null;
    if (id) void bridge.cancelVoiceCheck?.(id).catch(() => undefined);
  }, [bridge]);
  useLayoutEffect(() => stop, [stop]);
  async function start(
    action: "voiceCheck" | "elevenLabsCheck" | "rehearsalCheck",
    onReady: () => void,
    inline?: { mode: "silent" | "reply"; onSignal: (signal: PracticeSignal) => void },
  ) {
    if (!bridge.permissionAction || !bridge.cancelVoiceCheck || !globalThis.crypto?.getRandomValues)
      return { ok: false, error: "unavailable" } as const;
    if (current.current) return { ok: false, error: "busy" } as const;
    const id = randomUUID();
    current.current = id;
    try {
      const result = await bridge.permissionAction("microphone", action, {
        id,
        ...(inline
          ? {
              inline: inline.mode,
              onSignal: (signal: PracticeSignal) => {
                if (current.current === id) inline.onSignal(signal);
              },
            }
          : {}),
        onReady: () => {
          if (current.current === id) onReady();
        },
      });
      if (current.current === id) return result;
    } catch {
      if (current.current === id) return { ok: false, error: "unavailable" } as const;
    } finally {
      if (current.current === id) current.current = null;
    }
    // Stop and unmount discard both late replies and cancellation errors.
    return undefined;
  }
  return { start, stop };
}

export const HANDS_WELCOME = "persi-hands-welcome";
/** Sent when the first-run window closes, so the sidebar's chevron can come home. */
export const HANDS_WELCOME_CLOSED = "persi-hands-welcome-closed";
type Origin = { x: number; y: number; width: number; height: number };
let flight: { origin: Origin; at: number } | null = null;
let resume = false;
const clock = () => (typeof performance === "undefined" ? Date.now() : performance.now());
/**
 * Opens the first-run window. `origin` is where the chevron leaves from, on screen. `resume`:
 * the sidebar button, the talk shortcut or the File menu was refused for something setup fixes,
 * so the window opens on the step still needed, not on Welcome. Settings opens it from the start.
 */
export function showHandsWelcome(origin?: Origin, options?: { readonly resume?: boolean }) {
  flight = origin
    ? {
        origin: { x: origin.x, y: origin.y, width: origin.width, height: origin.height },
        at: clock(),
      }
    : null;
  resume = options?.resume === true;
  window.dispatchEvent(new Event(HANDS_WELCOME));
}
/** Whether the window that opens now resumes an activation, once. */
export function takeHandsResume(): boolean {
  const taken = resume;
  resume = false;
  return taken;
}
/** The chevron's starting point, once, if the window opened from it in the last few seconds. */
export function takeHandsFlight(): Origin | null {
  const taken = flight;
  flight = null;
  return taken && clock() - taken.at < 4_000 ? taken.origin : null;
}
/** Whether a flight is still waiting for the window to take it, as when the window never opened. */
export function handsFlightPending(): boolean {
  return flight !== null;
}

/**
 * The talk shortcut as setup or Settings last read it, for the launcher's tooltip: the launcher
 * never reads the settings just to draw itself. Undefined until one of them has read it; null
 * while the feature is off, when the shortcut does nothing.
 */
let knownShortcut: string | null | undefined;
export function rememberLiveAgentShortcut(config: {
  enabled: boolean;
  shortcut: string;
  shortcutTaken?: true;
}) {
  knownShortcut = config.enabled && !config.shortcutTaken ? config.shortcut : null;
}
export function knownLiveAgentShortcut(): string | null | undefined {
  return knownShortcut;
}

const BRIDGE_METHODS = ["getConfig", "saveConfig", "status", "permissions", "start"] as const;

/**
 * The bridge the desktop preload exposes on macOS, or null anywhere else. On Windows it opens only
 * with the build switch (`windows`, `LIVE_AGENT_WINDOWS` unless a test injects it); with the switch
 * off a Windows client shows nothing new, even if a bridge were exposed.
 */
export function readLiveAgentBridge(windows: boolean = LIVE_AGENT_WINDOWS): HandsBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window.desktopBridge as { readonly liveAgent?: unknown } | undefined)
    ?.liveAgent;
  if (typeof candidate !== "object" || candidate === null) return null;
  const methods = candidate as Record<string, unknown>;
  if (!BRIDGE_METHODS.every((name) => typeof methods[name] === "function")) return null;
  const bridge = candidate as HandsBridge;
  if (liveAgentPlatform(bridge) === "windows" && !liveAgentAvailableOn("win32", windows))
    return null;
  return bridge;
}

/** The server read the model list with the saved key and OpenAI refused that key. */
export function keyRejected(error: string): boolean {
  return error === "key_rejected";
}

/** Setup discovery and the fresh access check at session start use the same recovery steps. */
export const CLAUDE_CONNECTION_PROBLEMS: Record<
  Exclude<LiveAgentConnectionCode, "listed" | "ok">,
  string
> = {
  key_missing: "Enter your Anthropic API key to list models.",
  key_rejected: "Anthropic refused this key. Check its access or enter another Anthropic API key.",
  model_missing:
    "No supported Claude model with image access and known prices was found. Check model access in Anthropic Console or try another key.",
  billing: "Check your credits and spending limit in Anthropic Console before trying again.",
  rate_limited: "Anthropic’s rate limit was reached. Wait and try again.",
  overloaded: "Anthropic is busy. Try again later.",
  timeout: "Anthropic took too long to answer. Try again.",
  unreachable: "Couldn’t reach Anthropic. Check your connection and try again.",
  not_compatible: "Couldn’t read Anthropic’s model list. Update Persi and try again.",
};

/**
 * Whether Persi Jarvis settings may read this desktop's bridge: on a Windows client only with the
 * build switch (`windows`, `LIVE_AGENT_WINDOWS` unless a test injects it). Everywhere else this
 * is true, so macOS opens as before; a browser or Linux has no bridge and shows the setup note.
 */
export function liveAgentSettingsOpenHere(windows: boolean = LIVE_AGENT_WINDOWS): boolean {
  return clientPlatform() !== "win32" || liveAgentAvailableOn("win32", windows);
}

/**
 * Every bridge, route and start refusal as one plain sentence. Unknown codes get a generic one.
 * On Windows (`platform`) the sentences say "PC" where the Mac ones say "Mac"; the macOS text is
 * unchanged.
 */
export function liveAgentErrorText(
  error: string,
  tx: ReturnType<typeof useTx>,
  platform: LiveAgentPlatform = "macos",
): string {
  const name = LIVE_AGENT_NAME;
  // A Windows build with the switch off answers `not_macos`; that sentence stays as it is.
  if (error === "not_macos") return tx("{name} works only on a Mac.", { name });
  return forPlatform(errorSentence(error, tx, name), platform);
}

function errorSentence(error: string, tx: ReturnType<typeof useTx>, name: string): string {
  switch (error) {
    case "unavailable":
      return tx("The Persi app could not reach {name}. Try again.", { name });
    case "not_windows_ready":
      // A Windows desktop whose helper is missing or too old for this Persi.
      return tx("{name} isn’t ready on this PC yet. Update Persi, then try again.", { name });
    case "timeout":
      return tx("The Persi app did not answer in time. Try again.");
    case "unauthorized":
    case "forbidden":
      return tx("Only the Persi app on this Mac can change {name}.", { name });
    case "bad_request":
      return tx("That value was not accepted. Check it and try again.");
    case "too_large":
      return tx("That value is too long.");
    case "not_found":
      return tx("This Persi service does not have {name} yet. Update Persi.", { name });
    case "disabled":
      return tx("Turn on {name} first.", { name });
    case "not_configured":
      return tx("Finish the setup above first.");
    case "consent_required":
      return tx("Agree to who receives your screen first.");
    case "grant_expired":
    case "grant_revoked":
      return tx("The session ended. Start again.");
    case "rules_hold":
      return tx("Your team's rules hold {name} on this Mac.", { name });
    case "budget":
      return tx("The spend cap is used up.");
    case "busy":
      return tx("Wait for the current {name} check or request to finish.", { name });
    case "permissions":
      return tx("Allow the permissions listed here, then start again.");
    case "locked":
      return tx("Unlock this Mac, then start again.");
    case "remote_control":
      return tx("End remote control of this Mac first.");
    case "remote_view":
      return tx("Close every view of this Mac's screen first.");
    case "showing_remote":
      return tx("Another machine's screen is still open here. Try again, or close that view first.");
    case "voice_check_open":
      return tx("Click Stop to finish the voice check, then start {name}.", { name });
    case "live_control_on":
      return tx("Live Control is open. Wait for it to close, then try again.");
    case "project_call_on":
      return tx("A project call is in progress. Wait for the call to end, then try again.");
    case "computer_action_on":
      return tx("A computer action is running. Wait for it to finish, then try again.");
    case "jarvis2_on":
      return tx("The new Persi Jarvis is running. Stop it, then try again.");
    case "gate_busy":
      return tx("Wait for the current {name} check or session to finish.", { name });
    case "codex_unavailable":
      return tx(
        "Your ChatGPT plan needs the Codex app on this Mac. Install it in Settings > Providers > Codex, or choose an OpenAI key or a compatible server.",
      );
    case "key_rejected":
      return tx("OpenAI did not accept this API key. Paste another key to continue.");
    case "provider_auth":
      return tx(CLAUDE_CONNECTION_PROBLEMS.key_rejected);
    case "provider_model":
      return tx(
        "This Claude model is no longer available to your key. List Claude models and choose another.",
      );
    case "provider_billing":
      return tx(CLAUDE_CONNECTION_PROBLEMS.billing);
    case "provider_overloaded":
      return tx(CLAUDE_CONNECTION_PROBLEMS.overloaded);
    case "provider_rate_limited":
      return tx(CLAUDE_CONNECTION_PROBLEMS.rate_limited);
    case "provider_timeout":
      return tx(CLAUDE_CONNECTION_PROBLEMS.timeout);
    case "provider_unavailable":
      return tx(CLAUDE_CONNECTION_PROBLEMS.unreachable);
    case "shortcut_taken":
      return tx(
        "That shortcut is already used by another feature or app. Choose Change to pick another.",
      );
    default:
      return tx("Something went wrong in {name}. Try again.", { name });
  }
}
