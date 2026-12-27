/** How the screen viewer reads at a glance when it has no picture: its tone and its header badge (2074). */
import type { ScreenShareEndReason } from "@specweave-studio/contracts";

import type { ScreenViewerEnd, ScreenViewerPhase } from "./screenViewer.logic";

/** How a state without a picture reads at a glance; each has its own mark and colour (2074). */
export type ScreenViewerTone = "neutral" | "progress" | "caution" | "error" | "security";

const NEUTRAL_REASONS: ReadonlySet<ScreenShareEndReason> = new Set([
  "viewer_ended",
  "stopped_at_machine",
  "time_limit",
]);
const BROKEN_REASONS: ReadonlySet<ScreenShareEndReason> = new Set([
  "viewer_silent",
  "handshake_failed",
  "protocol_error",
]);

/** An end someone chose is neutral, one that needs a step is a caution, a broken link is an error. */
export const screenViewerEndTone = (end: ScreenViewerEnd): ScreenViewerTone => {
  switch (end.kind) {
    case "ended_here":
      return "neutral";
    case "reason":
      return NEUTRAL_REASONS.has(end.reason)
        ? "neutral"
        : BROKEN_REASONS.has(end.reason)
          ? "error"
          : "caution";
    case "machine_key_changed":
    case "wrong_machine":
    case "code_mismatch":
      return "security";
    case "handshake":
    case "connection_lost":
    case "not_let_in":
      return "error";
    case "signed_out":
    case "no_device_key":
      return "caution";
  }
};

/** The header's one badge before and after a view; a live view words its own. */
export interface ScreenViewerHeaderState {
  readonly label: string;
  readonly variant: "info" | "warning" | "error" | "outline";
}

export const screenViewerHeaderState = (
  phase: ScreenViewerPhase,
): ScreenViewerHeaderState | null => {
  switch (phase.kind) {
    case "connecting":
      return { label: "Connecting", variant: "info" };
    case "waiting_for_approval":
      return { label: "Waiting for approval", variant: "warning" };
    case "needs_code":
      return phase.sent
        ? { label: "Checking the code", variant: "info" }
        : { label: "Code needed", variant: "warning" };
    case "live":
      return null;
    case "ended": {
      const tone = screenViewerEndTone(phase.end);
      return tone === "neutral"
        ? { label: "Ended", variant: "outline" }
        : { label: "Not shown", variant: tone === "error" ? "error" : "warning" };
    }
  }
};
