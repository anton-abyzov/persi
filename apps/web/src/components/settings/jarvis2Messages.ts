/**
 * Plain Persi words for Jarvis 2 (2069) bridge refusals and turn outcomes, shared by
 * Settings > Persi Jarvis and the "Type a request" panel so both say the same thing.
 */

/** Turn outcomes that did what was asked; every other status is a refusal or a stop. */
const COMPLETED_TURN_STATUSES: ReadonlySet<string> = new Set([
  "completed_instant",
  "completed_planned",
  "ignored",
]);

/** Fallback words per stopped-turn status when the turn gave no reply text. */
function stoppedTurnText(status: string): string {
  switch (status) {
    case "busy":
      return "Persi Jarvis is still working on another request. Wait for it to finish or click Stop.";
    case "halted_takeover":
      return "Persi Jarvis stopped because you moved the mouse or pressed a key.";
    case "blocked_lock":
      return "Classic Persi Jarvis or Live Control is using this Mac. Stop it first, then try again.";
    case "denied_approval":
      return "The action was cancelled, so Persi Jarvis did not run it.";
    case "action_failed":
      return "Persi Jarvis could not finish the action.";
    case "planner_error":
      return "Persi Jarvis could not plan this request.";
    case "cancelled_screen_changed":
      return "The screen changed, so Persi Jarvis cancelled the action.";
    case "budget_exhausted":
      return "Persi Jarvis stopped after the most steps one request may take.";
    default:
      return "Persi Jarvis did not run this request.";
  }
}

export type Jarvis2TurnView =
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "refused"; readonly text: string };

/**
 * Reads the value of a `runTurn` that returned `ok: true`. A turn that was refused, denied or
 * stopped still returns `ok: true` with its outcome, so it is shown as a refusal, not a reply.
 */
export function jarvis2TurnViewOf(value: unknown): Jarvis2TurnView {
  const outcome =
    typeof value === "object" && value !== null
      ? (value as { readonly status?: unknown; readonly replyText?: unknown })
      : {};
  const reply =
    typeof outcome.replyText === "string" && outcome.replyText.trim().length > 0
      ? outcome.replyText
      : null;
  const status = typeof outcome.status === "string" ? outcome.status : null;
  if (status === null || COMPLETED_TURN_STATUSES.has(status)) {
    return { kind: "reply", text: reply ?? "Done." };
  }
  return { kind: "refused", text: reply ?? stoppedTurnText(status) };
}

/**
 * Plain words for a bridge error code. A server refusal that carries its own Persi message
 * (`refusedReason`, e.g. a spend cap or a model with no reviewed price) is shown as given.
 */
export function jarvis2ErrorText(error: string, refusedReason?: string): string {
  return (
    jarvis2KnownErrorText(error, refusedReason) ?? `Persi Jarvis could not run this request: ${error}`
  );
}

/**
 * The same words for use after a prefix such as "Could not save Persi Jarvis setting:"; an
 * unknown code is shown as is.
 */
export function jarvis2ErrorDetail(error: string, refusedReason?: string): string {
  return jarvis2KnownErrorText(error, refusedReason) ?? error;
}

function jarvis2KnownErrorText(error: string, refusedReason?: string): string | null {
  switch (error) {
    case "jarvis2_preview_disabled":
      return "Persi Jarvis is off. Turn it on in Settings > Persi Jarvis first.";
    case "old_jarvis_running":
      return "Classic Persi Jarvis is running. Stop it first; only one voice controller runs at once.";
    case "jarvis2_starting_up":
      return "Persi Jarvis is still starting. Try again in a moment.";
    case "jarvis2_turn_in_progress":
      return "Another typed request is still running. Wait for it to finish or click Stop.";
    case "forbidden":
      return "Persi Jarvis accepts requests only from the Persi window on this Mac.";
    case "approve_on_native_panel":
      return "Approve on the floating Persi Jarvis panel at the top of the screen. It cannot be approved here or by voice.";
    case "approval_not_found":
      return "That action is no longer waiting for approval.";
    case "consent_required":
      return "Approve who receives screen and audio data in Settings > Persi Jarvis first.";
    case "locked":
      return "Unlock this Mac and try again.";
    case "remote_control":
      return "Another of your devices controls this Mac. End that first.";
    case "remote_view":
      return "Another of your devices is viewing this Mac. End that view first.";
    case "showing_remote":
      return "Another machine's screen is still open on this Mac. Try again, or close that view first.";
    case "input_may_be_held":
      return "A key or mouse button may still be held down. Release it when Persi asks, then try again.";
    case "live_control_busy":
      return "Live Control is using this Mac. Wait for it to close, then try again.";
    case "local_base_url_not_local":
      return (
        refusedReason ??
        "Persi Jarvis did not call the local model: its address is not on this Mac or your local network. Fix it in Settings > Persi Jarvis."
      );
    case "unpriced_model":
      return (
        refusedReason ??
        "Persi Jarvis has no reviewed price for this model, so it cannot keep your spend cap. Pick a listed model in Settings > Persi Jarvis."
      );
    case "spend_cap_reached":
      return (
        refusedReason ??
        "Persi Jarvis did not call the per-token planner: this month's spend cap would be passed. Raise the cap in Settings > Persi Jarvis."
      );
    case "empty_transcript":
      return "Type a request first.";
    default:
      return refusedReason !== undefined && refusedReason.trim().length > 0 ? refusedReason : null;
  }
}
