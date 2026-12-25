/**
 * What another machine still needs before this device can view and control
 * it (1519), as a line for its card and the steps for the person there.
 * Every step starts with the machine it is done on: only a person at that
 * machine can turn sharing on or grant macOS permissions.
 */
import {
  type ScreenShareAskSetupResult,
  type ScreenShareMachineReadiness,
  screenShareControlListName,
} from "@specweave-studio/contracts";

/** A machine's readiness, or why it did not say (see `readMachineReadiness`). */
export type MachineReadinessAnswer =
  | ScreenShareMachineReadiness
  | "old"
  | "refused"
  | "unreachable"
  /** The machine says it cannot share its screen: Windows so far (AC-25). */
  | "unsupported";

/**
 * What a machine's card says without asking it, when it does not share: Windows cannot
 * (AC-25), and a Mac without the capability runs an app from before screen sharing. A Linux
 * machine reports it only while its screen service is on (2018), so `false` there means off.
 * An app that predates the capability still reports its system, so the system decides.
 */
export const readinessWithoutAsking = (environment: {
  readonly capabilities?: { readonly screenShare?: boolean | undefined } | undefined;
  readonly platform: { readonly os: string };
}): MachineReadinessAnswer =>
  environment.platform.os === "linux" && environment.capabilities?.screenShare === false
    ? {
        app: "not_running",
        supported: false,
        enabled: false,
        platform: "linux",
        reason: "service_off",
      }
    : environment.platform.os === "linux" || environment.platform.os === "darwin"
      ? environment.capabilities?.screenShare === false
        ? "unsupported"
        : "old"
      : "unsupported";

/** Text with `{placeholders}`, for `tx`. */
export interface ReadinessWords {
  readonly text: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface MachineReadinessModel {
  readonly tone: "ready" | "missing" | "unknown";
  readonly summary: ReadinessWords;
  readonly steps: ReadonlyArray<ReadinessWords>;
  /** Whether "Ask to set up" can reach a person there. */
  readonly askable: boolean;
}

const UPDATE: ReadinessWords = {
  text: "Update Persi on {machine} to see what screen sharing needs there.",
};

/** 2018: what a Linux machine still needs. It has no permission lists, so no macOS step fits. */
function linuxReadinessModel(
  answer: ScreenShareMachineReadiness,
  machine: string,
): MachineReadinessModel {
  const at = { machine };
  const ready = answer.readiness;
  const missing = (
    summary: string,
    steps: ReadonlyArray<string>,
    askable = false,
  ): MachineReadinessModel => ({
    tone: "missing",
    summary: { text: summary, params: at },
    steps: steps.map((text) => ({ text, params: at })),
    askable,
  });
  const reason = ready?.reason ?? answer.reason;
  if (answer.app !== "attached" || !answer.supported || !answer.enabled || reason === "service_off")
    return missing(
      reason === "service_off" || (answer.app === "attached" && answer.supported)
        ? "Screen sharing is off on {machine}."
        : "Screen sharing is not running on {machine}.",
      [
        "On {machine}: turn on Screen sharing in Persi > Settings > Machines. It asks for the administrator password there.",
        "On {machine}: if there is no switch, install the latest Persi from the .deb package. The AppImage cannot share the screen.",
      ],
      answer.app === "attached" && ready !== undefined && !answer.enabled,
    );
  if (ready === undefined)
    return { tone: "unknown", summary: { ...UPDATE, params: at }, steps: [], askable: false };
  switch (reason ?? ready.control) {
    case undefined:
    case null:
      return ready.screenRecording
        ? {
            tone: "ready",
            summary: { text: "Ready to view and control." },
            steps: [],
            askable: false,
          }
        : missing("{machine} cannot show its screen right now.", []);
    case "no_display":
      return missing("No display is connected to {machine}.", ["On {machine}: connect a display."]);
    case "other_session":
      return missing("Another session is in front on {machine}.", [
        "On {machine}: go back to your own session.",
      ]);
    case "login_screen":
      return missing("{machine} is at its login screen.", ["On {machine}: sign in."]);
    case "helper_missing":
      return missing("Viewing ready · control needs an update on {machine}", [
        "On {machine}: update Persi.",
      ]);
    default:
      return missing("{machine} cannot be controlled right now.", []);
  }
}

export function machineReadinessModel(
  answer: MachineReadinessAnswer,
  machine: string,
  /** The machine's `platform.os`, for when its answer names none. */
  os?: string,
): MachineReadinessModel {
  const at = { machine };
  if (answer === "old")
    return { tone: "unknown", summary: { ...UPDATE, params: at }, steps: [], askable: false };
  if (answer === "unsupported")
    return {
      tone: "unknown",
      summary: {
        text:
          os === undefined
            ? "{machine} cannot share its screen."
            : "{machine} cannot share its screen. That needs a Mac or a Linux computer.",
        params: at,
      },
      steps: [],
      askable: false,
    };
  if (answer === "refused")
    return {
      tone: "unknown",
      summary: {
        text: "This device is not on {machine}'s approved list, so it cannot see what screen sharing needs there.",
        params: at,
      },
      steps: [],
      askable: false,
    };
  if (answer === "unreachable")
    return {
      tone: "unknown",
      summary: { text: "Cannot reach {machine} to see what screen sharing needs.", params: at },
      steps: [],
      askable: false,
    };
  if (
    answer.app !== "connecting" &&
    (answer.readiness?.platform ?? answer.platform ?? os) === "linux"
  )
    return linuxReadinessModel(answer, machine);
  if (answer.app === "not_running")
    return {
      tone: "missing",
      summary: { text: "Persi is not open on {machine}.", params: at },
      steps: [{ text: "On {machine}: open Persi.", params: at }],
      askable: false,
    };
  if (answer.app === "connecting")
    return {
      tone: "unknown",
      summary: { text: "Checking what {machine} needs…", params: at },
      steps: [],
      askable: false,
    };
  if (!answer.supported)
    return {
      tone: "unknown",
      summary: { text: "{machine} cannot share its screen.", params: at },
      steps: [],
      askable: false,
    };
  const ready = answer.readiness;
  if (ready === undefined)
    return { tone: "unknown", summary: { ...UPDATE, params: at }, steps: [], askable: false };

  const permission = screenShareControlListName(ready.controlList);
  const steps: Array<ReadinessWords> = [];
  if (!answer.enabled)
    steps.push({
      text: "On {machine}: turn on Screen sharing in Persi > Settings > Machines.",
      params: at,
    });
  if (!ready.screenRecording)
    steps.push({
      text: "On {machine}: allow Persi in System Settings > Privacy & Security > Screen & System Audio Recording, then quit and reopen Persi.",
      params: at,
    });
  if (ready.control === "accessibility") {
    steps.push({
      text: "On {machine}: turn on Persi in System Settings > Privacy & Security > {permission}.",
      params: { machine, permission },
    });
    steps.push({
      text: ready.controlWasAllowed
        ? "On {machine}: if it already reads as on, the switch is likely left from an earlier version. Turn it off and on again. If control is still refused, click Reset and ask again in Screen sharing settings, or remove Persi from that list and add it again."
        : "On {machine}: if it already reads as on, turn it off and on again. If control is still refused, click Reset and ask again in Screen sharing settings, or remove Persi from that list and add it again.",
      params: at,
    });
  } else if (ready.control !== null)
    steps.push({ text: "On {machine}: update Persi.", params: at });

  const viewing = answer.enabled && ready.screenRecording;
  const control = ready.control === null;
  const summary: ReadinessWords =
    viewing && control
      ? { text: "Ready to view and control." }
      : viewing
        ? ready.control === "accessibility"
          ? {
              text: "Viewing ready · control needs {permission} on {machine}",
              params: { machine, permission },
            }
          : { text: "Viewing ready · control needs an update on {machine}", params: at }
        : !answer.enabled
          ? { text: "Screen sharing is off on {machine}.", params: at }
          : { text: "Viewing needs Screen Recording on {machine}", params: at };
  return {
    tone: viewing && control ? "ready" : "missing",
    summary,
    steps,
    askable: steps.length > 0,
  };
}

/** What the card says after "Ask to set up". */
export function askSetupWords(
  result: ScreenShareAskSetupResult | null,
  machine: string,
): { readonly kind: "success" | "info" | "error"; readonly title: ReadinessWords } {
  const at = { machine };
  if (result === null)
    return { kind: "error", title: { text: "Could not reach {machine}.", params: at } };
  if (result.asked)
    return {
      kind: "success",
      title: { text: "Asked. A notice is up on {machine} for whoever is there.", params: at },
    };
  switch (result.reason) {
    case "too_soon":
      return {
        kind: "info",
        title: { text: "Already asked. You can ask {machine} again in 10 minutes.", params: at },
      };
    case "not_running":
      return {
        kind: "info",
        title: { text: "Persi is not open on {machine}.", params: at },
      };
    case "old_app":
      return {
        kind: "info",
        title: { text: "Update Persi on {machine} first.", params: at },
      };
    case "nothing_missing":
      return { kind: "info", title: { text: "{machine} is already set up.", params: at } };
  }
}
