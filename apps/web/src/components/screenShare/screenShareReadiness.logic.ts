/**
 * What another machine still needs before this device can view and control
 * it (1519), as a line for its card and the steps for the person there.
 * Every step starts with the machine it is done on: only a person at that
 * machine can turn sharing on or grant macOS permissions.
 */
import {
  SCREEN_SHARE_ASK_SETUP_EVERY_MS,
  type ScreenShareAskSetupResult,
  type ScreenShareAskState,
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
  /** 2081: sentences under the summary: the one missing step, or a reason the summary leaves out. */
  readonly lines: ReadonlyArray<ReadinessWords>;
  /** Whether "Remind me on" can reach a person there. */
  readonly askable: boolean;
}

/** 2081: says what the missing steps mean for this device. It names the screen itself, so it needs no label. */
export const CANNOT_VIEW = "You can't view {machine}'s screen yet";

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
  const viewing =
    answer.app === "attached" && answer.supported && answer.enabled && ready?.screenRecording;
  /** `fix` is the only step, as a sentence. While the screen cannot be viewed, the reason goes under the summary. */
  const missing = (
    reason: string,
    steps: ReadonlyArray<string>,
    { fix }: { readonly fix?: string } = {},
  ): MachineReadinessModel => ({
    tone: "missing",
    summary: { text: viewing ? reason : CANNOT_VIEW, params: at },
    steps: steps.map((text) => ({ text, params: at })),
    lines: [...(viewing ? [] : [reason]), ...(fix === undefined ? [] : [fix])].map((text) => ({
      text,
      params: at,
    })),
    // Its screen service has no window to remind in: the relay could only answer "cannot".
    askable: false,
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
    );
  if (ready === undefined)
    return {
      tone: "unknown",
      summary: { ...UPDATE, params: at },
      steps: [],
      lines: [],
      askable: false,
    };
  switch (reason ?? ready.control) {
    case undefined:
    case null:
      return ready.screenRecording
        ? {
            tone: "ready",
            summary: { text: "Ready to view and control." },
            steps: [],
            lines: [],
            askable: false,
          }
        : missing("{machine} cannot show its screen right now.", []);
    case "no_display":
      return missing(
        "No display is connected to {machine}.",
        ["On {machine}: connect a display."],
        {
          fix: "Connect a display there.",
        },
      );
    case "other_session":
      return missing(
        "Another session is in front on {machine}.",
        ["On {machine}: go back to your own session."],
        { fix: "Go back to your own session there." },
      );
    case "login_screen":
      return missing("{machine} is at its login screen.", ["On {machine}: sign in."], {
        fix: "Sign in there.",
      });
    case "helper_missing":
      return missing(
        viewing
          ? "Viewing ready · control needs an update on {machine}"
          : "{machine} cannot show its screen right now.",
        ["On {machine}: update Persi."],
        { fix: "Update Persi there." },
      );
    default:
      return missing(
        viewing
          ? "{machine} cannot be controlled right now."
          : "{machine} cannot show its screen right now.",
        [],
      );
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
    return {
      tone: "unknown",
      summary: { ...UPDATE, params: at },
      steps: [],
      lines: [],
      askable: false,
    };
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
      lines: [],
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
      lines: [],
      askable: false,
    };
  if (answer === "unreachable")
    return {
      tone: "unknown",
      summary: { text: "Cannot reach {machine} to see what screen sharing needs.", params: at },
      steps: [],
      lines: [],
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
      summary: { text: CANNOT_VIEW, params: at },
      steps: [{ text: "On {machine}: open Persi.", params: at }],
      // A reminder kept there already says that Persi is not open.
      lines:
        answer.ask?.state === "held"
          ? []
          : [{ text: "Persi is not open on {machine}. Open it there.", params: at }],
      // The server there keeps an ask for 24 hours and hands it over when Persi opens. One it
      // is keeping needs no second; one that was answered earlier may be followed by another.
      askable: answer.ask?.state !== "held",
    };
  if (answer.app === "connecting")
    return {
      tone: "unknown",
      summary: { text: "Checking what {machine} needs…", params: at },
      steps: [],
      lines: [],
      askable: false,
    };
  if (!answer.supported)
    return {
      tone: "unknown",
      summary: { text: "{machine} cannot share its screen.", params: at },
      steps: [],
      lines: [],
      askable: false,
    };
  const ready = answer.readiness;
  if (ready === undefined)
    return {
      tone: "unknown",
      summary: { ...UPDATE, params: at },
      steps: [],
      lines: [],
      askable: false,
    };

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
        : { text: CANNOT_VIEW, params: at };
  // Exactly one step reads as a sentence, without a list of one.
  const only: ReadinessWords = !answer.enabled
    ? {
        text: "Screen sharing is off there. It is turned on at {machine}, with Touch ID or the password.",
        params: at,
      }
    : !ready.screenRecording
      ? {
          text: "Persi needs Screen Recording there. At {machine}, allow it in System Settings > Privacy & Security > Screen & System Audio Recording, then quit and reopen Persi.",
          params: at,
        }
      : { text: "Update Persi there." };
  return {
    tone: viewing && control ? "ready" : "missing",
    summary,
    steps,
    lines: steps.length === 1 ? [only] : [],
    askable: steps.length > 0,
  };
}

/**
 * 2081: what the screen button of a machine's card knows. `off`: sharing is off there. `cannot`:
 * something else there keeps the screen from being shown. `unknown`: that machine has not said.
 * `offline`: this window is not connected to it.
 */
export type ViewScreenState = "ready" | "off" | "cannot" | "unknown" | "offline";

/** `answer` is undefined before the first read. */
export function viewScreenState(
  answer: MachineReadinessAnswer | undefined,
  connected: boolean,
): ViewScreenState {
  if (!connected) return "offline";
  if (answer === undefined || typeof answer === "string" || answer.app === "connecting")
    return "unknown";
  const ready = answer.readiness;
  const reason = ready?.reason ?? answer.reason;
  // Only Linux says this, and also while its screen service is not running.
  if (reason === "service_off") return "off";
  // `enabled` means nothing while the app there is closed.
  if (answer.app === "not_running" || !answer.supported) return "cannot";
  // An app from before 1519 does not say what it needs.
  if (ready === undefined) return "unknown";
  if (!answer.enabled) return "off";
  if (!ready.screenRecording) return "cannot";
  // Linux reports no permission for its screen, but why there is nothing of it to show. At the
  // login screen a device allowed there may still view it, so that one is left to the viewer.
  const block = reason ?? ready.control;
  return block === "no_display" || block === "other_session" ? "cannot" : "ready";
}

export interface ViewScreenAction {
  readonly label: "View screen" | "Screen is off" | "Can't view yet";
  readonly enabled: boolean;
  /** `view` opens the screen; `line` opens the card at its screen line, which says what to do. */
  readonly press: "view" | "line";
  /** Whether the other ways to view are offered beside it. */
  readonly ways: boolean;
}

/** The screen button in each state. An unknown one views, and the machine itself refuses. */
export function viewScreenAction(state: ViewScreenState): ViewScreenAction {
  switch (state) {
    case "ready":
    case "unknown":
      return { label: "View screen", enabled: true, press: "view", ways: true };
    case "offline":
      return { label: "View screen", enabled: false, press: "view", ways: false };
    case "off":
      return { label: "Screen is off", enabled: true, press: "line", ways: false };
    case "cannot":
      return { label: "Can't view yet", enabled: true, press: "line", ways: false };
  }
}

/** What a machine answered an ask, or why there is no answer (see `askMachineToSetUp`). */
export type AskSetupAnswer = ScreenShareAskSetupResult | "refused" | "unreachable";

export interface AskSetupWords {
  readonly kind: "success" | "info" | "error";
  readonly title: ReadinessWords;
  readonly description?: ReadinessWords;
}

/** The limit in minutes, for a server from before 2081 that does not say how long is left. */
const ASK_AGAIN_MINUTES = SCREEN_SHARE_ASK_SETUP_EVERY_MS / 60_000;

/** What the card says after "Remind me on". It claims only what that machine confirmed (2081). */
export function askSetupWords(result: AskSetupAnswer | null, machine: string): AskSetupWords {
  const words = (
    kind: AskSetupWords["kind"],
    title: string,
    description?: string,
    params: Readonly<Record<string, string>> = { machine },
  ): AskSetupWords => ({
    kind,
    title: { text: title, params },
    ...(description === undefined ? {} : { description: { text: description, params } }),
  });
  if (result === "refused")
    return words("error", "This device is not on {machine}'s approved list.");
  if (result === null || result === "unreachable")
    return words("error", "Could not reach {machine}.");
  if (result.asked)
    switch (result.delivery) {
      case "queued":
        return words("success", "Reminder waiting on {machine}", "Nobody has seen it yet.");
      case "shown":
        return words("success", "Seen on {machine}", "Persi showed it there just now.");
      case undefined:
        return words(
          "info",
          "Update Persi on {machine} first",
          "It got one macOS notification, which may not show. A newer Persi keeps the reminder in its window.",
        );
    }
  switch (result.reason) {
    case "too_soon": {
      const minutes =
        result.retryInMs === undefined
          ? ASK_AGAIN_MINUTES
          : Math.max(1, Math.ceil(result.retryInMs / 60_000));
      return minutes === 1
        ? words("info", "Already asked. You can remind {machine} again in 1 minute.")
        : words(
            "info",
            "Already asked. You can remind {machine} again in {minutes} minutes.",
            undefined,
            { machine, minutes: String(minutes) },
          );
    }
    case "not_running":
      switch (result.delivery) {
        case "held":
          return words(
            "info",
            "Persi is not open on {machine}",
            "The reminder will show when it opens.",
          );
        case "cannot":
          return words(
            "info",
            "{machine} cannot show a reminder",
            "Turn screen sharing on at that machine.",
          );
        case "no_answer":
          return words(
            "error",
            "Persi on {machine} did not answer",
            "You can remind it again now.",
          );
        case undefined:
          return words("info", "Persi is not open on {machine}.");
      }
    case "old_app":
      return words("info", "Update Persi on {machine} first.");
    case "nothing_missing":
      return words("info", "{machine} is already set up.");
  }
}

/**
 * When something happened, for the card's ask line: only the time when `at` is on the same local
 * day as `now`, else the date too. Both in epoch milliseconds; `locale` defaults to the browser's.
 */
export function askTime(at: number, now: number, locale?: string): string {
  const then = new Date(at);
  const today = then.toDateString() === new Date(now).toDateString();
  return then.toLocaleString(locale, {
    ...(today ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Where this device's own ask stands between presses (2081), from the machine's readiness, or
 * null when there is none to speak of. `formatTime` takes epoch milliseconds.
 */
export function askStateLine(
  answer: MachineReadinessAnswer,
  machine: string,
  formatTime: (at: number) => string,
): {
  readonly state: ScreenShareAskState["state"];
  readonly title: ReadinessWords;
  readonly description: ReadinessWords;
} | null {
  if (typeof answer === "string" || answer.ask === undefined) return null;
  const { state, at, seenAt } = answer.ask;
  const params = { machine };
  switch (state) {
    case "held":
      return {
        state,
        title: { text: "Persi is not open on {machine}", params },
        description: { text: "The reminder will show when it opens." },
      };
    case "queued":
      return {
        state,
        title: { text: "Reminder waiting on {machine}", params },
        description: {
          text: "Sent {time}. Nobody has seen it yet.",
          params: { time: formatTime(at) },
        },
      };
    case "shown":
      return {
        state,
        title: { text: "Seen on {machine}", params },
        description: {
          text: "Shown in Persi at {time}.",
          params: { time: formatTime(seenAt ?? at) },
        },
      };
  }
}
