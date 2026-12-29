/**
 * What an agent's computer-use action may do while the Mac's console is not
 * the agent's to use (2011): the Mac is locked, or macOS secure keyboard
 * entry is on because a password or sign-in field has focus. Pure, so the
 * rule is tested without macOS.
 *
 * @module consoleGuard.logic
 */
import type { ComputerUseAction } from "@specweave-studio/contracts";

import type { LockState } from "../screenShare/screenCapture.logic.ts";

/** The console as `ioreg -l -w 0 -d 1` reports it; undefined where it could not tell. */
export interface ConsoleState {
  readonly locked: boolean | undefined;
  /** The process holding secure keyboard entry, when one does. */
  readonly secureInputPid: number | undefined;
}

/**
 * Extracts the active console session's dictionary from `IOConsoleUsers` when
 * `kCGSSessionOnConsoleKey` is present, so a background logged-in account's
 * lock or secure-input state is never applied to the active console user.
 */
function activeConsoleSessionText(ioreg: string): string {
  const sessionEntries = ioreg.match(/\{[^{}]*"?kCGSSessionOnConsoleKey"?[^{}]*\}/g);
  if (sessionEntries === null) return ioreg;
  const active = sessionEntries.filter((entry) =>
    /"?kCGSSessionOnConsoleKey"?\s*=\s*Yes\b/.test(entry),
  );
  return active.join("\n");
}

/**
 * Reads the root registry entry: `IOConsoleLocked` (and the active console
 * session's `CGSSessionScreenIsLocked`) for the lock, and
 * `kCGSSessionSecureInputPID` for secure keyboard entry, which macOS turns on
 * while a password field has focus.
 */
export function parseConsoleState(ioreg: string): ConsoleState {
  const consoleLocked = /"IOConsoleLocked"\s*=\s*(Yes|No)/.exec(ioreg)?.[1];
  const sessionText = activeConsoleSessionText(ioreg);
  const screenLocked = /"?CGSSessionScreenIsLocked"?\s*=\s*(Yes|No)/.exec(sessionText)?.[1];
  const locked =
    consoleLocked === "Yes" || screenLocked === "Yes"
      ? true
      : consoleLocked === "No" || screenLocked === "No"
        ? false
        : undefined;
  const pid = /"?kCGSSessionSecureInputPID"?\s*=\s*(\d+)/.exec(sessionText)?.[1];
  const secureInputPid = pid === undefined ? undefined : Number(pid);
  return {
    locked,
    secureInputPid:
      secureInputPid !== undefined && Number.isInteger(secureInputPid) && secureInputPid > 0
        ? secureInputPid
        : undefined,
  };
}

/** Actions that see or change the screen; a locked Mac refuses them all. */
const SEES_OR_CONTROLS: ReadonlySet<ComputerUseAction["kind"]> = new Set([
  "screenshot",
  "click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "open",
]);

/** Actions that send keystrokes; secure keyboard entry refuses them. */
const SENDS_KEYS: ReadonlySet<ComputerUseAction["kind"]> = new Set(["type", "key"]);

export const COMPUTER_USE_LOCKED_REFUSAL =
  "This Mac is locked, so agents cannot see or control it. Only the owner unlocks it, on the Mac or from a remote desktop they control; then take a new screenshot.";

export const secureInputRefusal = (app: string | undefined) =>
  `Secure keyboard entry is on${app === undefined ? "" : ` for ${app}`} (a password or sign-in field has focus, or the app keeps secure entry on), so agents do not type or press keys. The owner types sign-in fields; for a website use chrome_sign_in_needed. Move focus away from the field, or ask the owner, then try again.`;

/**
 * The refusal for one action, or null when it may run. Locked when either the
 * registry or the lock event watch says so; nothing is refused on an answer
 * neither could give, so a failed probe does not stop computer use.
 */
/** Locked when either source says so; unknown only when neither can tell (2011 readiness). */
export function consoleLocked(state: ConsoleState, watched: LockState): boolean | undefined {
  if (state.locked === true || watched === "locked") return true;
  if (state.locked === false || watched === "unlocked") return false;
  return undefined;
}

export function consoleRefusal(
  kind: ComputerUseAction["kind"],
  state: ConsoleState,
  watched: LockState,
  secureInputApp?: string | undefined,
): string | null {
  if (SEES_OR_CONTROLS.has(kind) && (state.locked === true || watched === "locked"))
    return COMPUTER_USE_LOCKED_REFUSAL;
  if (SENDS_KEYS.has(kind) && state.secureInputPid !== undefined)
    return secureInputRefusal(secureInputApp);
  return null;
}
