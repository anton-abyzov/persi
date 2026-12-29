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
  StudioFleetWorkerAsks,
  StudioFleetWorkerAskSent,
  StudioFleetWorkers,
} from "@specweave-studio/contracts/studioFleet";
import { accessLabel, fleetWorkersView } from "../../studio/fleetWorkers";
import type { MachineWorkerGrant, MachineWorkHere } from "./machinesSettings.logic";
import {
  workGrantAccessName,
  workGrantAllowsNoProject,
  workGrantNeedsRejoin,
  workGrantProjectsSummary,
} from "./machineWorkGrants.logic";

/**
 * stop: Stop now. allow: Allow… with the time limits. allow-setup: Allow… for a machine
 * that was never allowed, through its setup. set-up: open Set up and repair, where this
 * machine is first allowed on that one. ask: that machine is asked to allow this one.
 */
export type DirectionAction = "stop" | "allow" | "allow-setup" | "set-up" | "ask";

export interface DirectionLine {
  readonly allowed: boolean;
  /** "m4 can start work on linux-mini", "linux-mini can't start work on m4". */
  readonly sentence: string;
  /** Short facts after the sentence: "All projects", "until Nov 20", "Not set up". */
  readonly facts: readonly string[];
  /** What happened, when it stopped or ended: "Time limit ended Nov 20." */
  readonly note: string | null;
  readonly action: DirectionAction | null;
  /** The access in force ends soon and nothing here will renew it. */
  readonly warn?: true;
}

export function unknownDirection(from: string, to: string, tx: TranslatePhrase): DirectionLine {
  return {
    allowed: false,
    sentence: tx("Could not verify agent access from {from} to {to}.", { from, to }),
    facts: [],
    note: null,
    action: null,
  };
}

/** Whether this machine can ask the other one for access, and the ask it left. */
export interface OutgoingAsk {
  /** That machine holds a key here, so it reads what this one asks. */
  readonly canAsk: boolean;
  readonly sent: StudioFleetWorkerAskSent | null;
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
      facts: [],
      note: null,
      action: input.canSetUp ? "allow-setup" : null,
    };
  const grant = workHere.grant;
  if (grant.status === "active") {
    const snapshot = {
      projects: workHere.projects,
      projectsUnreadable: workHere.projectsUnreadable,
    };
    const noProjects = workGrantAllowsNoProject(grant, snapshot);
    const noSignIns =
      grant.accounts.kind === "none" ||
      (grant.accounts.kind === "listed" && grant.accounts.instanceIds.length === 0);
    const level = workGrantAccessName(grant, tx);
    const projects = noProjects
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
      allowed: !noProjects && !noSignIns,
      sentence:
        noProjects || noSignIns
          ? cannot
          : tx("{from} can start work on {to}", { from: there, to: here }),
      facts: [
        projects,
        lasts,
        level ? tx("up to {access}", { access: level }) : null,
        noSignIns ? tx("No sign-ins") : null,
      ].filter((fact): fact is string => fact !== null),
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

/** The ask state of one machine, from this machine's fleet answer. */
export function outgoingAskOf(
  asks: StudioFleetWorkerAsks | undefined,
  environmentId: string,
): OutgoingAsk | null {
  return asks
    ? {
        canAsk: asks.canAsk.some((id) => id === environmentId),
        sent: asks.sent.find((ask) => ask.environmentId === environmentId) ?? null,
      }
    : null;
}

/** Where the owner allows it by hand, on the machine that takes the work. */
const allowThere = (there: string, here: string, tx: TranslatePhrase) =>
  tx("On {there}, open Settings > Machines and choose Allow… on {here}'s card.", { there, here });

/** What became of the ask this machine left; null without one, or when it may ask again. */
export function askNote(
  ask: OutgoingAsk | null,
  names: { readonly there: string; readonly here: string },
  tx: TranslatePhrase = englishPhrase,
): string | null {
  const sent = ask?.sent;
  if (!sent) return null;
  const { there, here } = names;
  if (sent.state === "waiting" && Date.now() - Date.parse(sent.askedAt) > 120_000)
    return `${tx("{there} has not read this yet. Older versions of Persi cannot show requests.", { there })} ${allowThere(there, here, tx)}`;
  if (sent.state === "waiting")
    return `${tx("Asked {there} at {time}. It has not read this yet, which can take a minute.", { there, time: timeOf(sent.askedAt) })} ${tx("If nothing shows there:")} ${allowThere(there, here, tx)}`;
  if (sent.state === "received")
    return tx("{there} has the request. Choose Allow… there.", { there });
  return sent.askAgainAt
    ? tx("{there} chose Not now. You can ask again at {time}.", {
        there,
        time: timeOf(sent.askAgainAt),
      })
    : null;
}

/** This machine's agents starting work there, from that machine's grant to this one. */
export function outgoingLine(
  input: {
    readonly there: string;
    /** This machine's name: every line names both machines. */
    readonly here: string;
    readonly workers: MachineWorkerGrant | null;
    /**
     * Set up and repair hold a step this app can take from here. Without one, only
     * that machine can allow it (its Allow… on this machine's card), and the line says so.
     */
    readonly canSetUp: boolean;
    /** The access control sits on the line and shows the level, so the words leave it out. */
    readonly levelOnLine: boolean;
    /** Null where this window may not change access here, or the server is too old. */
    readonly ask?: OutgoingAsk | null;
    /** This machine cannot allow itself there (`codeNeeded`). */
    readonly onlyThere?: boolean;
  },
  tx: TranslatePhrase = englishPhrase,
): DirectionLine {
  const { there, here, workers } = input;
  const cannot = tx("{from} can't start work on {to}", { from: here, to: there });
  const ask = input.ask ?? null;
  const asked = askNote(ask, { there, here }, tx);
  if (!workers && !input.canSetUp && (asked || ask?.canAsk))
    return {
      allowed: false,
      sentence: cannot,
      facts: [],
      note: asked,
      action: asked ? null : "ask",
    };
  if (!workers)
    return input.canSetUp
      ? {
          allowed: false,
          sentence: cannot,
          facts: [],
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
  if (workers.status === "not-allowed") {
    const what =
      grant.status === "revoked"
        ? tx("{there} stopped it.", { there })
        : grant.status === "expired"
          ? tx("Its access ran out.")
          : grant.status === "allowed" || grant.status === "expiring"
            ? tx("The grant state could not be confirmed. Refresh the machines or allow it again.")
            : null;
    // Access that ran out or was stopped did not come back by itself, so asking is the sure way.
    const askFirst =
      input.onlyThere === true ||
      !input.canSetUp ||
      grant.status === "expired" ||
      grant.status === "revoked";
    const manual = input.onlyThere === true && !ask?.canAsk ? allowThere(there, here, tx) : null;
    return {
      allowed: false,
      sentence: cannot,
      facts: [],
      note: [what, asked ?? manual].filter((part) => part !== null).join(" ") || null,
      action: asked
        ? null
        : askFirst && ask?.canAsk
          ? "ask"
          : input.canSetUp && manual === null
            ? "set-up"
            : null,
    };
  }
  const facts = [
    input.levelOnLine
      ? null
      : grant.access === null
        ? tx("Allowed")
        : tx(accessLabel(grant.access)),
    grant.renewable && grant.status !== "expiring" ? tx("renews by itself") : null,
  ].filter((fact): fact is string => fact !== null);
  const ends =
    !grant.renewable && grant.expiresAt
      ? tx("Ends {date}. {here} cannot renew it by itself.", {
          date: longDateOf(grant.expiresAt),
          here,
        })
      : null;
  return {
    allowed: true,
    sentence: tx("{from} can start work on {to}", { from: here, to: there }),
    facts,
    note:
      grant.renewable && grant.status === "expiring"
        ? tx("Automatic renewal failed. Persi will retry.")
        : ends && asked
          ? `${ends} ${asked}`
          : ends,
    action: offersAsk(grant, ask, input.onlyThere === true) && !asked ? "ask" : null,
    ...(grant.status === "expiring" ? { warn: true as const } : {}),
  };
}

/** Access in force that this machine cannot extend with its own key is asked for instead. */
const offersAsk = (
  workers: Pick<StudioFleetWorkers, "renewable">,
  ask: OutgoingAsk | null,
  onlyThere: boolean,
): boolean => ask?.canAsk === true && !workers.renewable && onlyThere;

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
  /** This server has no working key there, so a code from that machine's terminal can help. */
  readonly needsCode: boolean;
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
  return { level, confirm, needsCode };
}

/** The button's words for each action. */
export const DIRECTION_ACTION_LABELS: Readonly<Record<DirectionAction, string>> = {
  stop: "Stop",
  allow: "Allow…",
  "allow-setup": "Allow…",
  "set-up": "Set up…",
  ask: "Ask {there}",
};
