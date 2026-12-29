/**
 * The words for who may open another machine's screen without asking, and for taking that back from
 * here (2101). "Taken back" is said only when that machine confirmed it.
 */
import type {
  ScreenShareAccess,
  ScreenShareAccessDevice,
  ScreenShareTakeBackResult,
} from "@specweave-studio/contracts";

export type ScreenAccessAnswer = ScreenShareAccess | "old" | "refused" | "unreachable";
export type TakeBackAnswer = ScreenShareTakeBackResult | "refused" | "unreachable";

/** What a device may do there, in the order a person allowed it. */
export const accessKinds = ({ grants }: ScreenShareAccessDevice): ReadonlyArray<string> =>
  grants === undefined
    ? []
    : [
        ...(grants.view ? ["View"] : []),
        ...(grants.control ? ["Control"] : []),
        ...(grants.unlock ? ["Unlock"] : []),
        ...(grants.login ? ["Login screen"] : []),
      ];

/** The line above the list, or null when the list speaks for itself. */
export const accessNote = (answer: ScreenAccessAnswer): string | null => {
  if (answer === "old")
    return "Persi on {machine} is too old to show this. Update it there first.";
  if (answer === "refused") return "{machine} did not accept this device.";
  if (answer === "unreachable") return "{machine} could not be reached, so nothing is shown.";
  if (answer.state === "listed")
    return answer.devices.length === 0
      ? "No device may open the screen of {machine} without asking."
      : null;
  return answer.state === "old_app"
    ? "The Persi app on {machine} is too old to say which devices it lets in. These are its approved devices. One you take back is refused from now on."
    : "The Persi app on {machine} did not answer. These are its approved devices. One you take back is refused from now on.";
};

export interface TakeBackWords {
  readonly kind: "success" | "info" | "error";
  readonly title: string;
  readonly detail: string;
}

export const takeBackWords = (answer: TakeBackAnswer): TakeBackWords => {
  if (answer === "refused")
    return {
      kind: "error",
      title: "Nothing was taken back",
      detail: "{machine} did not accept this device.",
    };
  if (answer === "unreachable")
    return {
      kind: "error",
      title: "Not confirmed",
      detail: "{machine} did not answer, so {device} may still have access. Try again.",
    };
  if (answer.state === "taken_back")
    return {
      kind: "success",
      title: "Access taken back",
      detail: "{device} has to be allowed again by a person at {machine}.",
    };
  if (answer.state === "failed")
    return {
      kind: "error",
      title: "Not taken back for good",
      detail: "{machine} could not save it, so {device} may get in again later. Try again.",
    };
  return {
    kind: "info",
    title: "Refused from now on",
    detail:
      answer.reason === "old_app"
        ? "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi is updated there."
        : "{device} cannot open the screen of {machine}. Its permissions are deleted once Persi there answers.",
  };
};
