/**
 * The two direction lines on a machine card, each one sentence naming both machines,
 * with at most one action: "Studio Mac can start work on Work laptop · All projects · until Nov 20 · Stop".
 * An allowed outgoing line carries its access level instead: a pick is a draft until
 * Change access is pressed, and a grant that cannot renew offers Extend. A stopped or ended
 * direction says what happened and offers the one action that undoes it. A direction this
 * app cannot set up says on which machine it is allowed instead of showing a button.
 * Each function takes the screen's `tx` last; without one it says it in English.
 */
import { englishPhrase, type TranslatePhrase } from "../../i18n";
import type {
  StudioFleetWorkerAccess,
  StudioFleetWorkers,
} from "@specweave-studio/contracts/studioFleet";
import { accessLabel, fleetWorkersView } from "../../studio/fleetWorkers";
import type { MachineWorkerGrant, MachineWorkHere } from "./machinesSettings.logic";
import {
  workGrantAllowsNoProject,
  workGrantNeedsRejoin,
  workGrantProjectsSummary,
} from "./machineWorkGrants.logic";

/**
 * stop: Stop now. allow: Allow… with the time limits. allow-setup: Allow… for a machine
 * that was never allowed, through its setup. set-up: open Connection details, where this
 * machine is first allowed on that one.
 */
export type DirectionAction = "stop" | "allow" | "allow-setup" | "set-up";

export interface DirectionLine {
  readonly allowed: boolean;
  /** "m4 can start work on linux-mini", "linux-mini can't start work on m4". */
  readonly sentence: string;
  /** Short facts after the sentence: "All projects", "until Nov 20", "Not set up". */
  readonly facts: readonly string[];
  /** What happened, when it stopped or ended: "Time limit ended Nov 20." */
  readonly note: string | null;
  readonly action: DirectionAction | null;
}

const dateOf = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const longDateOf = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "long", day: "numeric" });
const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** That machine's agents starting work here, from this machine's own grant to it. */
export function incomingLine(
  input: {
    readonly there: string;
    /** This machine's name: every line names both machines. */
    readonly here: string;
    readonly workHere: MachineWorkHere | null;
    /** This machine takes a time limit on Allow (`snapshot.durations`). */
    readonly durations: boolean;
    /** This app can set the direction up from here when it has no grant yet. */
    readonly canSetUp: boolean;
  },
  tx: TranslatePhrase = englishPhrase,
): DirectionLine {
  const { there, here, workHere } = input;
  const cannot = tx("{from} can't start work on {to}", { from: there, to: here });
  if (!workHere)
    return {
      allowed: false,
      sentence: cannot,
      facts: [tx("Not set up")],
      note: null,
      action: input.canSetUp ? "allow-setup" : null,
    };
  const grant = workHere.grant;
  if (grant.status === "active") {
    const snapshot = {
      projects: workHere.projects,
      projectsUnreadable: workHere.projectsUnreadable,
    };
    const projects = workGrantAllowsNoProject(grant, snapshot)
      ? tx("No projects allowed")
      : grant.projects.kind === "linked"
        ? tx("Linked projects")
        : workGrantProjectsSummary(grant, workHere.projects, workHere.projectsUnreadable, tx);
    // A sign-in that machine cannot renew ends the access by itself, so its date counts
    // like the owner's time limit: the earlier of the two is when the line turns off.
    const lapses = grant.renews !== true && grant.expiresAt ? grant.expiresAt : null;
    const ends =
      grant.endsAt && lapses
        ? Date.parse(lapses) < Date.parse(grant.endsAt)
          ? lapses
          : grant.endsAt
        : (grant.endsAt ?? lapses);
    const lasts = ends
      ? tx("until {date}", { date: dateOf(ends) })
      : input.durations
        ? tx("until you stop it")
        : null;
    return {
      allowed: true,
      sentence: tx("{from} can start work on {to}", { from: there, to: here }),
      facts: lasts ? [projects, lasts] : [projects],
      note: null,
      action: "stop",
    };
  }
  const running =
    grant.interruptAt && grant.runningThreads > 0
      ? grant.runningThreads === 1
        ? tx("1 running thread stops at {time}.", { time: timeOf(grant.interruptAt) })
        : tx("{count} running threads stop at {time}.", {
            count: String(grant.runningThreads),
            time: timeOf(grant.interruptAt),
          })
      : null;
  const what =
    grant.status === "expired"
      ? grant.expiresAt
        ? tx("Its access ran out {date}.", { date: dateOf(grant.expiresAt) })
        : tx("Its access ran out.")
      : grant.ended === true && grant.endsAt
        ? tx("Time limit ended {date}.", { date: dateOf(grant.endsAt) })
        : grant.revokedAt
          ? tx("Stopped {date}.", { date: dateOf(grant.revokedAt) })
          : tx("Stopped.");
  const needsRejoin = workGrantNeedsRejoin(grant);
  const noteBase = running ? `${what} ${running}` : what;
  const note =
    needsRejoin && !input.canSetUp
      ? `${noteBase} ${tx("Allow it again under Let another of your machines run work here.")}`
      : noteBase;
  return {
    allowed: false,
    sentence: cannot,
    facts: [],
    note,
    action: needsRejoin ? (input.canSetUp ? "allow-setup" : null) : "allow",
  };
}

/** This machine's agents starting work there, from that machine's grant to this one. */
export function outgoingLine(
  input: {
    readonly there: string;
    /** This machine's name: every line names both machines. */
    readonly here: string;
    readonly workers: MachineWorkerGrant | null;
    /**
     * Connection details hold a step this app can take from here. Without one, only
     * that machine can allow it (its Allow… on this machine's card), and the line says so.
     */
    readonly canSetUp: boolean;
    /** The access control sits on the line and shows the level, so the words leave it out. */
    readonly levelOnLine: boolean;
  },
  tx: TranslatePhrase = englishPhrase,
): DirectionLine {
  const { there, here, workers } = input;
  const cannot = tx("{from} can't start work on {to}", { from: here, to: there });
  if (!workers)
    return input.canSetUp
      ? {
          allowed: false,
          sentence: cannot,
          facts: [tx("Not set up")],
          note: null,
          action: "set-up",
        }
      : {
          allowed: false,
          sentence: cannot,
          facts: [tx("Allow it on {there} in Settings > Machines", { there })],
          note: null,
          action: null,
        };
  const grant = workers.workers;
  if (workers.status === "not-allowed")
    return {
      allowed: false,
      sentence: cannot,
      facts: [],
      note:
        grant.status === "revoked"
          ? tx("{there} stopped it.", { there })
          : grant.status === "expired"
            ? tx("Its access ran out.")
            : grant.status === "allowed" || grant.status === "expiring"
              ? tx(
                  "The grant state could not be confirmed. Refresh the machines or allow it again.",
                )
              : tx("{there} has not allowed it yet.", { there }),
      action: input.canSetUp ? "set-up" : null,
    };
  const facts = [
    input.levelOnLine
      ? null
      : grant.access === null
        ? tx("Allowed")
        : tx(accessLabel(grant.access)),
    grant.renewable ? tx("renews by itself") : null,
  ].filter((fact): fact is string => fact !== null);
  return {
    allowed: true,
    sentence: tx("{from} can start work on {to}", { from: here, to: there }),
    facts,
    note:
      !grant.renewable && grant.expiresAt
        ? tx("Ends {date}. {here} cannot renew it by itself.", {
            date: longDateOf(grant.expiresAt),
            here,
          })
        : null,
    action: null,
  };
}

/** An access level picked for a machine, not sent yet. */
export interface AccessDraft {
  readonly access: StudioFleetWorkerAccess;
  /** A one-time code made on that machine, for when this server cannot make one. */
  readonly pairingCode: string;
  /**
   * The level in force when it was picked, null with none. A draft from another level is
   * out of date and is ignored. Absent on the standalone roster, which keeps its drafts.
   */
  readonly over?: StudioFleetWorkerAccess | null;
}

export const workersAllowed = (workers: Pick<StudioFleetWorkers, "status"> | undefined): boolean =>
  workers?.status === "allowed" || workers?.status === "expiring";

/** The level in force there; null while nothing is allowed. */
export const accessInForce = (
  workers: Pick<StudioFleetWorkers, "status" | "access"> | undefined,
): StudioFleetWorkerAccess | null => (workers && workersAllowed(workers) ? workers.access : null);

/** The draft, unless the grant changed since it was picked. */
export function liveDraft<Draft extends AccessDraft>(
  draft: Draft | undefined,
  workers: Pick<StudioFleetWorkers, "status" | "access"> | undefined,
): Draft | undefined {
  return draft?.over !== undefined && draft.over !== accessInForce(workers) ? undefined : draft;
}

/**
 * The drafts once a change from the outgoing line was answered, taken or refused: that
 * machine's is gone, so the line shows the level in force again.
 */
export function draftsAfterAnswer<Draft extends AccessDraft>(
  drafts: Readonly<Record<string, Draft>>,
  machineId: string,
): Readonly<Record<string, Draft>> {
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => id !== machineId));
}

/** What the access control on an allowed outgoing line shows and offers. */
export interface OutgoingAccess {
  /** The level shown: the draft, else the one in force; null when that is not known. */
  readonly level: StudioFleetWorkerAccess | null;
  /**
   * The one button: change sends the picked level, extend sends the level in force again.
   * Null when there is nothing to send, or this window may not send it.
   */
  readonly confirm: "change" | "extend" | null;
  /** The button needs a one-time code made on that machine. */
  readonly needsCode: boolean;
  /** Nothing is missing for the button. */
  readonly ready: boolean;
}

export function outgoingAccess(input: {
  readonly workers: StudioFleetWorkers;
  /** This server holds a key on that machine and makes the code itself. */
  readonly pairingConfigured: boolean;
  readonly draft: AccessDraft | undefined;
  /** This window has Manage access here and no team rule refuses the change. */
  readonly canChange: boolean;
}): OutgoingAccess {
  const { workers, canChange } = input;
  const inForce = workers.access;
  const draft = canChange ? liveDraft(input.draft, workers) : undefined;
  const level = draft?.access ?? inForce;
  const confirm =
    !canChange || level === null
      ? null
      : level !== inForce
        ? "change"
        : workers.renewable
          ? null
          : "extend";
  const needsCode =
    confirm !== null && fleetWorkersView(workers, input.pairingConfigured).changeCodeNeeded;
  return {
    level,
    confirm,
    needsCode,
    ready: confirm !== null && (!needsCode || Boolean(draft?.pairingCode.trim())),
  };
}

/** The button's words for each action. */
export const DIRECTION_ACTION_LABELS: Readonly<Record<DirectionAction, string>> = {
  stop: "Stop",
  allow: "Allow…",
  "allow-setup": "Allow…",
  "set-up": "Set up…",
};
