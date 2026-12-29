/**
 * 2018: what differs in the viewer when the machine runs Linux. A Mac names no platform (or
 * `darwin`) and keeps every word, key and action it had; nothing in here changes it.
 *
 * - The sealed live state's `platform` decides. Before it, the environment's own system is used,
 *   for words only: no key and no input depends on what the server says.
 * - Linux has no Accessibility list, Dock or Mission Control. Its password goes to the system,
 *   never to the lock screen, so no key or click goes there while it is locked.
 */
import {
  type ScreenShareEndReason,
  type ScreenShareHostPlatform,
  type ScreenShareInputEvent,
  screenShareHostPlatformOf,
} from "@specweave-studio/contracts";

import type { ScreenViewerModel } from "./screenViewer.logic";

/** The viewed machine's system; null for one this build does not know, which gets neutral words. */
export const screenViewerHostPlatform = (
  model: ScreenViewerModel,
  /** The environment's `platform.os`, until the machine itself said. */
  hostOs?: string,
): ScreenShareHostPlatform | null =>
  model.platform === undefined ? screenShareHostPlatformOf(hostOs) : model.platform;

/** Whether the picture is the machine's login screen, where nobody is signed in. */
export const screenViewerAtLogin = (model: ScreenViewerModel): boolean =>
  model.phase.kind === "live" && model.phase.loginScreen === true;

/** Unlocked or signed in, and the machine sends no picture until its banner is up. */
export const screenViewerAwaitsBanner = (model: ScreenViewerModel): boolean =>
  model.phase.kind === "live" && model.phase.awaitsBanner === true;

/**
 * What input is for now. A press made for one must never arrive at another: a password typed at
 * the login screen would end up in an app.
 */
export const screenViewerSurface = (model: ScreenViewerModel): "lock" | "login" | "desktop" =>
  model.phase.kind === "live" && model.phase.lockScreen !== null
    ? "lock"
    : screenViewerAtLogin(model)
      ? "login"
      : "desktop";

/** Why a machine shows nothing (`ScreenShareHostBlock`), in words; null for a value not known here. */
export const screenViewerBlockWords = (block: string | null | undefined): string | null => {
  switch (block) {
    case "no_display":
      return "No display is connected to {machine}. Connect one there to see its screen.";
    case "other_session":
      return "Another session is in front on {machine}. Its screen is shown again once your own session is back in front.";
    case "login_screen":
      return "{machine} is at its login screen. Sign in there, or allow this device to sign in from Screen sharing settings on {machine}.";
    default:
      return null;
  }
};

/** Why a Linux machine cannot be controlled now; null for a value not known here. */
export const screenViewerControlBlockLinuxWords = (block: string | null): string | null => {
  switch (block) {
    case "no_display":
      return "{machine} cannot be controlled now: no display is connected to it.";
    case "other_session":
      return "{machine} cannot be controlled now: another session is in front there.";
    case "login_screen":
      return "{machine} cannot be controlled now: it is at its login screen, and this device may not sign in there.";
    default:
      return null;
  }
};

const LINUX_REASONS: Readonly<Partial<Record<ScreenShareEndReason, string>>> = {
  unsupported:
    "{machine} cannot show its screen. Screen sharing on Linux needs Persi installed there from the .deb package.",
  no_host:
    "Screen sharing is not running on {machine}. At that machine, turn it on in Persi under Settings > Machines.",
  no_permission: "{machine} cannot show its screen right now. Check it at that machine.",
  app_quit: "Screen sharing on {machine} stopped or restarted. Try again in a moment.",
};

/** The words for an end that a Mac's words do not fit; null when they do. */
export const screenViewerEndWordsOn = (
  platform: ScreenShareHostPlatform | null,
  reason: ScreenShareEndReason,
): string | null =>
  platform === "linux"
    ? (LINUX_REASONS[reason] ?? null)
    : platform === null && reason === "no_permission"
      ? LINUX_REASONS.no_permission!
      : null;

/**
 * Keys the viewer's menu presses on a Linux machine, let go at once. Super has no key here when
 * Command is Control, and this device's own system may keep Alt+Tab and Super+L.
 */
export const SCREEN_VIEWER_LINUX_KEYS = [
  { name: "super", label: "Send Super", codes: ["MetaLeft"] },
  { name: "switch_window", label: "Switch window (Alt+Tab)", codes: ["AltLeft", "Tab"] },
  { name: "lock", label: "Lock screen (Super+L)", codes: ["MetaLeft", "KeyL"] },
] as const;

/** The keys pressed in order and let go in the opposite order. */
export const screenViewerPressEvents = (
  codes: ReadonlyArray<string>,
): Array<ScreenShareInputEvent> => [
  ...codes.map((code) => ({ t: "key", code, down: true }) as const),
  ...codes.toReversed().map((code) => ({ t: "key", code, down: false }) as const),
];
