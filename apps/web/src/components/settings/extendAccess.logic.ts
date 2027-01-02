import type {
  StudioFleetWorkerAccess,
  StudioFleetWorkers,
} from "@specweave-studio/contracts/studioFleet";
import type { TranslatePhrase } from "../../i18n";
import { accessLabel } from "../../studio/fleetWorkers";

/**
 * This machine's server sends one change a minute to a machine, so a window that just
 * extended offers no second send.
 */
export const EXTEND_COOLDOWN_MS = 60_000;
/** A press normally answers in under a second; past this the popup says it is still waiting. */
export const EXTEND_WAITING_MS = 5_000;

export type ExtendPhase =
  /** What Extend does, before anything is sent. */
  | "explain"
  /** Sent, no answer yet. */
  | "working"
  /** Still no answer after `EXTEND_WAITING_MS`. */
  | "waiting"
  /** No answer after the action's deadline: it may still take effect. */
  | "unconfirmed"
  | "done"
  | "failed"
  /** Extended less than a minute ago, from this window or another part of it. */
  | "recent";

/** Which of its faces the popup shows. Pure, so every face is covered without a browser. */
export function extendPhase(input: {
  /** A change was followed by this popup: pressed here, or already under way when it opened. */
  readonly sent: boolean;
  /** A change went through since then. Only that reads as done: an answer can be lost. */
  readonly succeeded: boolean;
  /** The change is under way, from here or from the access notice. */
  readonly working: boolean;
  readonly waited: boolean;
  /** The action passed its deadline with no answer. */
  readonly slow: boolean;
  /** Milliseconds since the last successful change, null with none known. */
  readonly sinceChange: number | null;
}): ExtendPhase {
  if (input.working) return input.slow ? "unconfirmed" : input.waited ? "waiting" : "working";
  if (input.sent) return input.succeeded ? "done" : "failed";
  return input.sinceChange !== null && input.sinceChange < EXTEND_COOLDOWN_MS
    ? "recent"
    : "explain";
}

/**
 * An end with its time of day. A term starts at the press, so two ends can fall on one
 * day: the date alone would read as if nothing had changed.
 */
export function endOf(iso: string, locale: string | undefined): string {
  return new Date(iso).toLocaleString(locale, {
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export interface ExtendNames {
  readonly here: string;
  readonly there: string;
}

/** What is extended and what a press does, said before anything is sent. */
export function extendExplanation(
  input: ExtendNames & {
    readonly access: StudioFleetWorkerAccess | null;
    readonly expiresAt: string | null;
    readonly locale: string | undefined;
    /** This machine has no working key there, so the change needs a code made there. */
    readonly needsCode?: boolean;
  },
  tx: TranslatePhrase,
): { readonly title: string; readonly lines: ReadonlyArray<string> } {
  const { here, there } = input;
  const what = input.access
    ? tx("Agents on {here} can start work on {there} with {level}.", {
        here,
        there,
        level: tx(accessLabel(input.access)),
      })
    : tx("Agents on {here} can start work on {there}.", { here, there });
  const ends = input.expiresAt
    ? tx("This access ends {date}.", { date: endOf(input.expiresAt, input.locale) })
    : null;
  return {
    title: tx("Extend {here}'s access to {there}", { here, there }),
    lines: [
      [what, ends].filter((part) => part !== null).join(" "),
      tx(
        "Extend starts a new term now. {there} sets its length, normally 30 days. It replaces the time left and does not add to it.",
        { there },
      ),
      input.needsCode
        ? tx(
            "{here} has no working key on {there}, so this needs a one-time code made on {there}. Paste it under this line first. Work already running there continues.",
            { here, there },
          )
        : tx("Nobody has to approve it on {there}, and work already running there continues.", {
            there,
          }),
      tx(
        "{here} does not renew this access by itself, so it ends unless you extend it. Screen sharing and remote unlock have their own dates and do not change.",
        { here },
      ),
    ],
  };
}

type Ends = Pick<StudioFleetWorkers, "expiresAt">;

/** What an extension came to: the new end and the one it replaced. */
export function extendResult(
  input: ExtendNames & {
    readonly previous: Ends | null;
    readonly next: Ends;
    readonly locale: string | undefined;
  },
  tx: TranslatePhrase,
): { readonly now: string; readonly before: string | null } {
  const { here, there, previous, next, locale } = input;
  return {
    now: next.expiresAt
      ? tx("Extended. {here} can start work on {there} until {date}.", {
          here,
          there,
          date: endOf(next.expiresAt, locale),
        })
      : tx("Extended. {here} can start work on {there}.", { here, there }),
    before:
      previous?.expiresAt && previous.expiresAt !== next.expiresAt
        ? tx("Before this it ended {date}.", { date: endOf(previous.expiresAt, locale) })
        : null,
  };
}

/** The server's refusal of a second change within a minute, which is no failure to extend. */
const RATE_LIMITED = /^Wait a minute before allowing workers/u;

/** The rate limit in words that do not read as a failure to extend; null for any other refusal. */
export function extendRefusal(error: unknown, tx: TranslatePhrase): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return RATE_LIMITED.test(message)
    ? tx(
        "This access changed less than a minute ago, so this change was not sent. Check the end date on this line and try again in a minute if it is still the old one.",
      )
    : null;
}
