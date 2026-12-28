/**
 * The words of the reminder a device's ask leaves in this Mac's own window (2081): who asked,
 * the one thing that is missing here, and the one action that helps.
 */
import {
  type ScreenSharePendingAsk,
  screenShareControlListName,
} from "@specweave-studio/contracts";

import type { ReadinessWords } from "./screenShareReadiness.logic";

export interface ScreenShareReminderModel {
  readonly title: ReadinessWords;
  readonly body: ReadinessWords;
  readonly action: {
    /** `turn-on` runs the switch's own system authentication; `open-settings` only opens a page. */
    readonly kind: "turn-on" | "open-settings";
    readonly label: string;
  };
}

const OPEN_SETTINGS = { kind: "open-settings", label: "Open Screen sharing" } as const;

export function screenShareReminderModel(ask: ScreenSharePendingAsk): ScreenShareReminderModel {
  const params = { device: ask.label };
  const title: ReadinessWords = { text: "{device} wants to view this Mac's screen", params };
  switch (ask.missing) {
    case "off":
      return {
        title,
        body: {
          text: "Screen sharing is off here. Turning it on asks for Touch ID or your password.",
        },
        action: { kind: "turn-on", label: "Turn on…" },
      };
    case "screen_recording":
      return {
        title,
        body: { text: "Persi needs Screen Recording on this Mac before its screen can be shown." },
        action: OPEN_SETTINGS,
      };
    case "control":
      return {
        // Only control is missing, so viewing already works.
        title: { text: "{device} wants to control this Mac", params },
        body: {
          text: "Persi needs {permission} on this Mac before it can be controlled.",
          params: { permission: screenShareControlListName(ask.controlList) },
        },
        action: OPEN_SETTINGS,
      };
  }
}
