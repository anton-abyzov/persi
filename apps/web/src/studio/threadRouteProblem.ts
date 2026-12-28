/**
 * What a thread's own page says when it has no conversation to show. It never
 * shows nothing: a link to a thread that cannot open names the reason.
 */
import type { CheckoutUnavailableReason } from "./projectCoordinatorMachine";

/** Long enough for a thread started a moment ago to reach this client. */
export const THREAD_ROUTE_GRACE_MS = 2_000;
export const THREAD_ROUTE_SLOW_MS = 15_000;

export interface ThreadRouteProblemText {
  readonly kind: "opening" | "deleted" | "missing" | "unreachable" | "unchecked" | "slow";
  readonly title: string;
  readonly detail: string | null;
}

export function threadRouteProblem(input: {
  /** `missing`: the machine's thread list answered without it. */
  readonly state: "missing" | "loading";
  readonly deleted: boolean;
  readonly host: CheckoutUnavailableReason;
  /** The machine's nickname or host label; null when this device knows neither. */
  readonly machine: string | null;
  readonly waitedMs: number;
  /**
   * What the machines said when asked for the thread by id. The window's list
   * leaves out archived threads and idle subagents, so only an answer counts.
   */
  readonly lookup: "pending" | "missing" | "unavailable";
  /** Other machines that answered they do not have it, and those that could not be asked. */
  readonly asked?: ReadonlyArray<string>;
  readonly unasked?: ReadonlyArray<string>;
}): ThreadRouteProblemText {
  const machine = input.machine ?? "That machine";
  if (input.deleted) return { kind: "deleted", title: "This thread was deleted", detail: null };
  const unreachable = (detail: string): ThreadRouteProblemText => ({
    kind: "unreachable",
    title: "This thread cannot open right now",
    detail,
  });
  // A device learns its other machines shortly after it starts: not yet listed is a wait.
  if (input.host === "host-unknown" && input.waitedMs >= THREAD_ROUTE_SLOW_MS)
    return unreachable(
      "This device is not connected to the machine that holds this thread. Connect it under Settings > Machines.",
    );
  if (input.host === "host-unknown")
    return { kind: "opening", title: "Opening thread...", detail: null };
  if (input.host === "host-refused")
    return unreachable(
      `This device cannot connect to ${machine}. Check it under Settings > Machines.`,
    );
  if (input.host === "host-offline")
    return unreachable(`${machine} is offline. This thread opens when it reconnects.`);
  // Only a connected machine that was asked for this thread can say it is gone.
  const listed = input.state === "missing" && input.host === "not-registered";
  const answered = listed && input.lookup === "missing";
  if (answered && input.waitedMs >= THREAD_ROUTE_GRACE_MS)
    return {
      kind: "missing",
      title: "Thread not found",
      detail: [
        `${machine} has no thread at this address.`,
        ...(input.asked?.length
          ? [
              `${listNames(input.asked)} ${input.asked.length === 1 ? "was" : "were"} asked too and ${input.asked.length === 1 ? "does" : "do"} not have it.`,
            ]
          : []),
        ...(input.unasked?.length
          ? [`${listNames(input.unasked)} could not be asked, so it may be there.`]
          : ["The link is out of date, or the thread was removed."]),
      ].join(" "),
    };
  if (listed && input.lookup === "unavailable" && input.waitedMs >= THREAD_ROUTE_GRACE_MS)
    return {
      kind: "unchecked",
      title: "This thread could not be checked",
      detail: [
        `${machine} did not answer when asked for this thread. It may need an update, or it is busy.`,
        ...(input.unasked?.length
          ? [`${listNames(input.unasked)} could not be asked either.`]
          : []),
      ].join(" "),
    };
  if (!answered && input.waitedMs >= THREAD_ROUTE_SLOW_MS)
    return {
      kind: "slow",
      title: "Still waiting for this thread",
      detail: `${machine} has not answered for ${Math.round(THREAD_ROUTE_SLOW_MS / 1000)} seconds. This thread opens as soon as it does.`,
    };
  return { kind: "opening", title: "Opening thread...", detail: null };
}

function listNames(names: ReadonlyArray<string>): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
