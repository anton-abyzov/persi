/**
 * The Jarvis 2 talk shortcut and its entry outside Settings.
 *
 * - Registered through the app's one shortcut registry (owner `jarvis2`) only while Jarvis 2 is on,
 *   on macOS. It yields: any other feature that registers the same chord takes it, and Jarvis 2
 *   reports the loss instead of fighting for it.
 * - Never registered while Persi Jarvis is on and holds that chord: Persi Jarvis wins.
 * - A refused chord (another app, the system, the menu) leaves every other binding alone: only a
 *   chord this module registered is ever unregistered, and no system setting changes.
 * - A press toggles: start listening through the same start handler as Settings (with no macOS
 *   permission prompt), or stop.
 */
import {
  persiJarvisHeldShortcut,
  type Jarvis2TalkShortcutPreference,
  type Jarvis2TalkShortcutSource,
} from "@specweave-studio/shared/jarvis2/protocol";
import type { DesktopJarvis2Result } from "@specweave-studio/contracts";

import {
  canonicalAccelerator,
  globalShortcutClaimMessage,
  type GlobalShortcutRegistry,
} from "../quickEntry/GlobalShortcutRegistry.ts";

export const JARVIS2_SHORTCUT_OWNER = "jarvis2";

export type Jarvis2ShortcutRegistry = Pick<
  GlobalShortcutRegistry,
  "register" | "unregister" | "ownerOf" | "onLost"
>;

export type Jarvis2TalkShortcutState =
  | { readonly kind: "off"; readonly accelerator: string | null }
  | { readonly kind: "active"; readonly accelerator: string }
  | { readonly kind: "held_by_persi_jarvis"; readonly accelerator: string }
  | { readonly kind: "in_use"; readonly accelerator: string; readonly message: string };

export interface Jarvis2TalkShortcutStatus {
  readonly accelerator: string | null;
  readonly source: Jarvis2TalkShortcutSource | null;
  readonly state: Jarvis2TalkShortcutState["kind"];
  readonly message: string | null;
}

export interface Jarvis2TalkShortcut {
  /** Follows the preference: registers, swaps or releases the chord. Answers the new state. */
  readonly sync: (input: {
    readonly enabled: boolean;
    readonly preference: Jarvis2TalkShortcutPreference | null;
  }) => Jarvis2TalkShortcutState;
  readonly state: () => Jarvis2TalkShortcutState;
  readonly status: () => Jarvis2TalkShortcutStatus;
  /** Unregisters exactly the chord this module registered, if it still holds it. */
  readonly release: () => void;
}

export const JARVIS2_SHORTCUT_HELD_BY_PERSI_JARVIS_MESSAGE =
  "Classic Persi Jarvis is on and uses this shortcut, so it starts Classic Persi Jarvis. Choose another shortcut for Persi Jarvis, or turn Classic Persi Jarvis off.";

export function makeJarvis2TalkShortcut(options: {
  readonly registry: () => Jarvis2ShortcutRegistry;
  readonly platform: NodeJS.Platform;
  readonly onPress: () => void;
  readonly onChanged?: (state: Jarvis2TalkShortcutState) => void;
}): Jarvis2TalkShortcut {
  const { platform } = options;
  let held: string | null = null;
  let source: Jarvis2TalkShortcutSource | null = null;
  let current: Jarvis2TalkShortcutState = { kind: "off", accelerator: null };
  let lostSubscribed = false;

  const same = (a: string | null, b: string | null) => {
    if (a === null || b === null) return false;
    const left = canonicalAccelerator(a, platform);
    return left !== null && left === canonicalAccelerator(b, platform);
  };
  const owned = (chord: string) => options.registry().ownerOf(chord) === JARVIS2_SHORTCUT_OWNER;

  const set = (next: Jarvis2TalkShortcutState) => {
    const changed =
      next.kind !== current.kind ||
      next.accelerator !== current.accelerator ||
      ("message" in next ? next.message : null) !== ("message" in current ? current.message : null);
    current = next;
    if (changed) options.onChanged?.(next);
    return next;
  };

  const releaseHeld = () => {
    const chord = held;
    held = null;
    // Only ever our own chord: the registry leaves another owner's alone, and we check first.
    if (chord !== null && owned(chord)) {
      options.registry().unregister(JARVIS2_SHORTCUT_OWNER, chord);
    }
  };

  const subscribeLost = () => {
    if (lostSubscribed) return;
    lostSubscribed = true;
    options.registry().onLost((owner, chord) => {
      if (owner !== JARVIS2_SHORTCUT_OWNER || !same(held, chord)) return;
      // Another feature took the chord (Persi Jarvis turning on, or recording ended with it gone).
      const lostChord = held ?? chord;
      held = null;
      const taker = options.registry().ownerOf(chord);
      set(
        taker === "live-agent"
          ? { kind: "held_by_persi_jarvis", accelerator: lostChord }
          : {
              kind: "in_use",
              accelerator: lostChord,
              message:
                taker !== undefined
                  ? (globalShortcutClaimMessage({ ok: false, reason: "owned", owner: taker }) ??
                    "This shortcut is in use.")
                  : "This shortcut is in use by another app or the system.",
            },
      );
    });
  };

  const sync: Jarvis2TalkShortcut["sync"] = ({ enabled, preference }) => {
    source = preference?.source ?? null;
    const wanted =
      enabled && platform === "darwin" && preference !== null ? preference.accelerator : null;
    if (held !== null && !owned(held)) held = null;
    if (wanted === null) {
      releaseHeld();
      return set({ kind: "off", accelerator: preference?.accelerator ?? null });
    }
    const persiJarvisChord = persiJarvisHeldShortcut(preference?.persiJarvis ?? null);
    const registry = options.registry();
    if (same(persiJarvisChord, wanted) || registry.ownerOf(wanted) === "live-agent") {
      releaseHeld();
      return set({ kind: "held_by_persi_jarvis", accelerator: wanted });
    }
    if (held !== null && same(held, wanted)) {
      return set({ kind: "active", accelerator: wanted });
    }
    subscribeLost();
    const chord = wanted;
    const claim = registry.register(
      JARVIS2_SHORTCUT_OWNER,
      chord,
      () => {
        // A retired chord never presses.
        if (held !== null && same(held, chord) && owned(chord)) options.onPress();
      },
      { yields: true },
    );
    if (!claim.ok) {
      // Refused: nothing of anyone else's was touched. Our older chord no longer matches the
      // preference, so it goes.
      releaseHeld();
      return set({
        kind: "in_use",
        accelerator: wanted,
        message:
          claim.reason === "owned" && claim.owner === "live-agent"
            ? JARVIS2_SHORTCUT_HELD_BY_PERSI_JARVIS_MESSAGE
            : (globalShortcutClaimMessage(claim) ?? "This shortcut is in use."),
      });
    }
    if (held !== null && !same(held, wanted)) releaseHeld();
    held = wanted;
    return set({ kind: "active", accelerator: wanted });
  };

  return {
    sync,
    state: () => current,
    status: () => ({
      accelerator: current.accelerator,
      source,
      state: current.kind,
      message:
        current.kind === "in_use"
          ? current.message
          : current.kind === "held_by_persi_jarvis"
            ? JARVIS2_SHORTCUT_HELD_BY_PERSI_JARVIS_MESSAGE
            : null,
    }),
    release: () => {
      releaseHeld();
      set({ kind: "off", accelerator: current.accelerator });
    },
  };
}

export interface Jarvis2TalkToggleDeps {
  /** Whether Jarvis 2 is on and its recipients are approved, read fresh for each press. */
  readonly readGate: () => Promise<{ readonly enabled: boolean; readonly consentValid: boolean }>;
  /** A session runs or is starting. */
  readonly isActive: () => boolean;
  /** The Settings start handler, asked to listen without any macOS permission prompt. */
  readonly start: () => Promise<DesktopJarvis2Result>;
  readonly stop: () => Promise<void>;
  readonly notify: (kind: "status" | "error", detail: string) => void;
  /** Opens the Jarvis 2 settings, for a press that needs a step only Settings offers. */
  readonly openSettings: () => void;
}

export type Jarvis2TalkToggleOutcome =
  | "started"
  | "stopped"
  | "disabled"
  | "consent_required"
  | "refused";

/**
 * One activation for the talk shortcut and the "Talk to Persi Jarvis" menu item: each press
 * starts listening or stops. A press while a start is pending stops it.
 */
export function makeJarvis2TalkToggle(deps: Jarvis2TalkToggleDeps) {
  let pendingStart = false;
  let stopRequestedDuringStart = false;
  return {
    toggle: async (): Promise<Jarvis2TalkToggleOutcome> => {
      if (pendingStart || deps.isActive()) {
        if (pendingStart) stopRequestedDuringStart = true;
        await deps.stop();
        return "stopped";
      }
      pendingStart = true;
      stopRequestedDuringStart = false;
      try {
        const gate = await deps.readGate();
        // A second press while the gate was read: that press stops, and nothing starts.
        if (stopRequestedDuringStart) return "stopped";
        if (!gate.enabled) {
          deps.openSettings();
          return "disabled";
        }
        if (!gate.consentValid) {
          deps.notify(
            "error",
            "Approve the screen and audio recipients in Settings > Persi Jarvis before talking to Persi Jarvis.",
          );
          deps.openSettings();
          return "consent_required";
        }
        const res = await deps.start();
        if (stopRequestedDuringStart) {
          // The stop may have run before the start took the session, so a start that still
          // came up is stopped here: a double tap never leaves Persi Jarvis listening.
          if (res.ok) await deps.stop();
          return "stopped";
        }
        if (!res.ok) {
          // The held-input prompt is already on screen for `input_may_be_held`.
          if (res.error !== "cancelled_during_startup" && res.error !== "input_may_be_held") {
            deps.notify(
              "error",
              res.error === "old_jarvis_running"
                ? "Classic Persi Jarvis is running. Stop it before talking to Persi Jarvis; only one voice controller runs at once."
                : `Could not start Persi Jarvis: ${res.error}`,
            );
          }
          return "refused";
        }
        return "started";
      } finally {
        pendingStart = false;
      }
    },
  };
}
