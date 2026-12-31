/** How the screen viewer reads at a glance when it has no picture: its tone and its header badge (2074). */
import type { ScreenShareEndReason } from "@specweave-studio/contracts";

import type { ScreenViewerEnd, ScreenViewerPhase } from "./screenViewer.logic";

/** How a state without a picture reads at a glance; each has its own mark and colour. */
export type ScreenViewerTone = "neutral" | "progress" | "caution" | "error" | "security";

/**
 * An end someone chose or a limit reached is neutral, one that needs a step somewhere is a
 * caution, and a link that broke is an error. A record, so a new reason must be given a tone.
 */
const REASON_TONES: Readonly<Record<ScreenShareEndReason, ScreenViewerTone>> = {
  viewer_ended: "neutral",
  stopped_at_machine: "neutral",
  time_limit: "neutral",
  off: "caution",
  busy: "caution",
  cooldown: "caution",
  unsupported: "caution",
  no_host: "caution",
  no_permission: "caution",
  denied: "caution",
  prompt_timeout: "caution",
  device_removed: "caution",
  turned_off: "caution",
  wrong_code: "caution",
  grant_removed: "caution",
  host_refused: "caution",
  host_replaced: "caution",
  refusals_lost: "caution",
  viewer_silent: "error",
  handshake_failed: "error",
  protocol_error: "error",
  banner_lost: "error",
  app_quit: "error",
};

export const screenViewerEndTone = (end: ScreenViewerEnd): ScreenViewerTone => {
  switch (end.kind) {
    case "ended_here":
      return "neutral";
    case "reason":
      if (end.reason === "busy" && end.busy === "preempted" && end.wasLive !== false) {
        return "neutral";
      }
      return REASON_TONES[end.reason];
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

/**
 * A link that was up and went away, as against a view that never started or was refused. A
 * machine that could not keep its notice up chose to stop: its link did not drop.
 */
const lostLink = (end: ScreenViewerEnd): boolean =>
  end.kind === "connection_lost" ||
  (end.kind === "reason" && (end.reason === "viewer_silent" || end.reason === "app_quit"));

export const screenViewerHeaderState = (
  phase: ScreenViewerPhase,
): ScreenViewerHeaderState | null => {
  switch (phase.kind) {
    case "connecting":
      return { label: "Connecting", variant: "info" };
    case "waiting_for_approval":
      return { label: "Waiting", variant: "info" };
    case "needs_code":
      return { label: phase.sent ? "Checking" : "Code needed", variant: "info" };
    case "live":
      return null;
    case "ended": {
      const tone = screenViewerEndTone(phase.end);
      if (tone === "neutral") return { label: "Ended", variant: "outline" };
      if (lostLink(phase.end)) return { label: "Disconnected", variant: "error" };
      return { label: "Not shown", variant: tone === "error" ? "error" : "warning" };
    }
  }
};
