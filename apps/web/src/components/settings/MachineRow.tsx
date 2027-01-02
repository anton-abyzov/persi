import {
  actionError,
  appKey,
  beginMachineAction,
  unconfirmed,
  useMachineAction,
  workKey,
  useMachineActionDoneAt,
  useMachineActionDoneEnd,
} from "./machineAction";
import { toastManager } from "../ui/toast";
import { renderRich } from "../../i18n/rich";
import { useTx } from "../../i18n";
import type { EnvironmentId } from "@specweave-studio/contracts";
import type {
  StudioFleetMachine,
  StudioFleetWorkerAsks,
} from "@specweave-studio/contracts/studioFleet";
import { ChevronDownIcon, ChevronRightIcon, EllipsisIcon } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { displayFolder } from "../../lib/displayFolder";
import {
  machineColorProps,
  useMachineIdentities,
  useMachineIdentity,
} from "../../studio/machineIdentity";
import { useMachineNickname } from "../../studio/machineNickname";
import { MachineDot } from "../MachineDot";
import { OpenScreenLine } from "../screenShare/useMachineReadiness";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ArchivedDisclosure } from "./ArchivedDisclosure";
import { DetailLine } from "./DetailLine";
import { AccountsLine } from "./MachineAccountsLine";
import {
  AskButton,
  DirectionRow,
  IncomingButton,
  OutgoingAccessControls,
  OutgoingAccessNotes,
  OutgoingButton,
  type WorkGrantChanges,
} from "./MachineCardDirections";
import { MachineColorButton } from "./MachineColor";
import { askMachineToAllow } from "../../studio/fleet";
import { fleetWorkersView } from "../../studio/fleetWorkers";
import {
  askNote,
  incomingLine,
  outgoingAskOf,
  outgoingLine,
  unknownDirection,
} from "./machineDirections.logic";
import { MachineSetupAndRepair, useAddForAgentsAllowed } from "./MachineSetupAndRepair";
import {
  cardConnectSource,
  type MachineProject,
  type MachineRowModel,
  type MachineSeen,
} from "./machinesSettings.logic";
import { MachineHardwareLoadLine } from "./MachineSummary";
import { RemoveOldRecord } from "./RemoveOldRecord";
import { RenameMachineDialog } from "./RenameMachineDialog";
import { SettingHelp } from "./SettingHelp";
import { TeamRulesLabel } from "./settingsLayout";
import type { FleetMachineCardExtras } from "./StudioFleetConnections";
import { TeamRulesInert } from "./TeamRulesLock";

/** Whether other machines' cards start open; folded by default, open where a test reads them. */
export const MachineCardsStartOpen = createContext(false);

const SEEN_DOT: Readonly<Record<MachineRowModel["seen"]["state"], string>> = {
  "this-machine": "bg-success",
  connected: "bg-success",
  elsewhere: "bg-warning",
  reachable: "bg-success/60",
  "not-connected": "bg-muted-foreground/50",
};

const ROLE_BADGE: Readonly<
  Record<NonNullable<MachineProject["role"]>, "info" | "secondary" | "warning" | "outline">
> = {
  coordinator: "info",
  "also-coordinator": "secondary",
  "runs-workers": "secondary",
  "handoff-pending": "warning",
  "only-here": "outline",
};

/** Text that may be cut short, in full on hover: paths run long, Windows paths longest. */
function HoverText({ text, className }: { text: string; className: string }) {
  if (!text) return <span className={className} />;
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={<span className={className} />}>
        {text}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-96 break-all">
        {text}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Machines named on a row before the rest fold into "+N", so a long list never crowds it. */
const MAX_MACHINE_CHIPS = 2;

/** The machine a card is for, as its project lines name it. */
interface MachineHere {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly seen: MachineSeen;
}

/** The machine a copy is on, as "ministorm (Online)", so its dot is never the only clue. */
function spokenMachine(machine: { name: string; seen: MachineSeen }): string {
  return `${machine.name} (${machine.seen.text})`;
}

/** The folder's own name, so a Windows path keeps it whole too: MiddleTruncate splits on "/" only. */
function folderNameTail(folder: string): { tail?: number } {
  if (folder.includes("/")) return {};
  const name = folder.split("\\").pop() ?? "";
  return name.length > 0 && name.length < folder.length ? { tail: name.length } : {};
}

/** Why a copy's folder is missing: a machine this app sees has simply not sent it yet. */
function missingFolderText(seen: MachineSeen): string {
  return seen.state === "this-machine" || seen.state === "connected"
    ? "Folder not loaded yet"
    : "Connect to see its folder";
}

/** What the "where" button reads aloud: every machine and the folder, though the row shows fewer. */
function projectWhereLabel(project: MachineProject, here: MachineHere): string {
  const elsewhere =
    project.elsewhere.length > 0
      ? `Also on ${project.elsewhere.map(spokenMachine).join("; ")}`
      : `Not shared, only on ${here.name}`;
  const folder = project.folder ? `. Folder on ${here.name}: ${project.folder}` : "";
  return `${project.title}: ${elsewhere}${folder}. Show every copy`;
}

/** A machine's name in its color, as the sidebar and composer chips wear it, with its status dot. */
function MachineChip({
  environmentId,
  name,
  seen,
}: {
  environmentId: EnvironmentId;
  name: string;
  seen: MachineSeen;
}) {
  const identity = useMachineIdentity(environmentId);
  return (
    <span
      {...machineColorProps(identity)}
      data-settings-machine-chip={environmentId}
      className="machine-chip inline-flex min-w-0 max-w-32 items-center gap-1 rounded-full border border-border/70 px-1.5 py-px text-foreground/80"
    >
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${SEEN_DOT[seen.state]}`} />
      <span className="truncate">{name}</span>
    </span>
  );
}

/**
 * Where a project lives, at a glance: the other machines as chips with their
 * status dot, the first few by name and the rest as "+N", then this copy's
 * folder with the home folder as "~" and the end kept. Pressing it lists every
 * copy with its machine, status, role and full folder.
 */
function ProjectWhere({ project, here }: { project: MachineProject; here: MachineHere }) {
  const tx = useTx();
  const identities = useMachineIdentities();
  const shown = project.elsewhere.slice(0, MAX_MACHINE_CHIPS);
  const folded = project.elsewhere.length - shown.length;
  const copies = [
    {
      key: "here",
      environmentId: here.environmentId,
      name: here.name,
      seen: here.seen,
      folder: project.folder,
      roleLabel: project.role ? project.roleLabel : null,
      roleValues: project.roleValues,
    },
    ...project.elsewhere.map((copy) => ({ key: copy.environmentId, ...copy })),
  ];
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={300}
        closeDelay={100}
        render={
          <button
            type="button"
            aria-label={projectWhereLabel(project, here)}
            className="col-span-2 flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:col-span-1"
          />
        }
      >
        {/* This card's own folder first, after its machine's color; the other machines follow. */}
        {project.folder ? (
          <>
            <MachineDot identity={identities(here.environmentId, here.name)} />
            <MiddleTruncate
              value={displayFolder(project.folder)}
              {...folderNameTail(displayFolder(project.folder))}
              showTitle={false}
              className="min-w-0 flex-1"
              data-copy-folder=""
            />
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {shown.length > 0 ? <span className="shrink-0">{tx("also on")}</span> : null}
        {shown.map((copy) => (
          <MachineChip
            key={copy.environmentId}
            environmentId={copy.environmentId}
            name={copy.name}
            seen={copy.seen}
          />
        ))}
        {folded > 0 ? (
          <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-px text-foreground/80">
            +{folded}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" width="md" padding="compact">
        <PopoverTitle>
          {copies.length === 1
            ? `${project.title} is only on ${here.name}`
            : `${project.title} is on ${copies.length} machines`}
        </PopoverTitle>
        <ul className="mt-2 space-y-2 text-xs">
          {copies.map((copy) => (
            <li key={copy.key} className="min-w-0 space-y-0.5">
              <p className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={`size-1.5 shrink-0 rounded-full ${SEEN_DOT[copy.seen.state]}`}
                />
                <MachineDot identity={identities(copy.environmentId, copy.name)} />
                <span className="truncate font-medium text-foreground">{copy.name}</span>
                <span className="shrink-0 text-muted-foreground">
                  {[tx(copy.seen.text), copy.roleLabel ? tx(copy.roleLabel, copy.roleValues) : null]
                    .filter((part): part is string => Boolean(part))
                    .join(" · ")}
                </span>
              </p>
              <p className="select-text break-all pl-3 font-mono text-2xs text-muted-foreground">
                {copy.folder ?? missingFolderText(copy.seen)}
              </p>
            </li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

/** One grid, so names, labels and folders line up however long a name or path is. */
function ProjectList({
  projects,
  here,
}: {
  projects: readonly MachineProject[];
  here: MachineHere;
}) {
  const tx = useTx();
  return (
    <ul className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-xs sm:grid-cols-[minmax(0,14rem)_auto_minmax(0,1fr)]">
      {projects.map((project) => (
        <li key={project.key} className="contents">
          <HoverText text={project.title} className="truncate text-foreground" />
          {project.roleLabel ? (
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={<span className="inline-flex justify-self-start" />}
              >
                <Badge size="sm" variant={project.role ? ROLE_BADGE[project.role] : "secondary"}>
                  {tx(project.roleLabel, project.roleValues)}
                </Badge>
              </TooltipTrigger>
              <TooltipPopup side="top" className="max-w-72">
                {tx(project.roleHelp, project.roleValues)}
              </TooltipPopup>
            </Tooltip>
          ) : (
            // A machine with nothing to say about the coordinator has no badge.
            <span />
          )}
          <ProjectWhere project={project} here={here} />
        </li>
      ))}
    </ul>
  );
}

/** As the header reads for a machine whose address another one answers at. */
const ADDRESS_NEEDS_ATTENTION = "Address needs attention";

/** A card lists this many projects, then "Show N more". */
const MAX_PROJECTS_SHOWN = 5;

export function MachineRow({
  remoteControl,
  screenReadiness,
  workersControl,
  fleet,
  row,
  hereLabel,
  pending,
  onConnect,
  addForAgents,
  connectBothWays,
  allowBack,
  addProject,
  primaryEnvironmentId,
  asks,
  grantChanges = null,
  incomingKnown = true,
  outgoingKnown = true,
  durations = false,
  bare = false,
}: {
  /** Without the name line and Rename: this machine's card under the page's own summary. */
  bare?: boolean;
  /** Stop and Allow… on the incoming row; null where the card only shows the grant. */
  grantChanges?: WorkGrantChanges | null;
  /** A missing snapshot is not evidence of an unused direction. */
  incomingKnown?: boolean;
  outgoingKnown?: boolean;
  /** This machine takes a time limit on Allow. */
  durations?: boolean;
  remoteControl?: ReactNode;
  /** What this machine still needs before it can be viewed and controlled (1519). */
  screenReadiness?: ReactNode;
  /** The first Allow for agents here, a step in Set up and repair until that machine allows it. */
  workersControl?: ReactNode;
  /** The fleet's parts for this machine; undefined for one this machine's server does not list. */
  fleet?: Partial<FleetMachineCardExtras> | undefined;
  row: MachineRowModel;
  /** This machine's name, so each grant line names its direction. */
  hereLabel: string;
  pending: EnvironmentId | null;
  onConnect: (machine: StudioFleetMachine) => void;
  addForAgents?: ReactNode;
  connectBothWays?: ReactNode;
  /** Shown where the grant would be until that machine may run work here. */
  allowBack?: ReactNode;
  /** The next step for a connected machine with no project of its own: add one. */
  addProject?: ReactNode;
  /** This machine's id, for whether this app can add the card's machine from here. */
  primaryEnvironmentId?: EnvironmentId | null;
  /** Asks between this machine and others; absent where this window may not change access. */
  asks?: StudioFleetWorkerAsks | undefined;
}) {
  const tx = useTx();
  const gone = fleet?.gone;
  const seen = row.seen.state === "this-machine" || row.seen.state === "connected";
  // Add for agents needs full access to both machines in the desktop app; without it,
  // only that machine can allow this one, and the line says so instead of a button.
  const addHere =
    useAddForAgentsAllowed(row.environmentId, primaryEnvironmentId) && Boolean(addForAgents);
  const [renaming, setRenaming] = useState(false);
  const nickname = useMachineNickname(row.environmentId, row.label);
  const hostNames = [row.label === nickname ? null : row.label, row.machineName]
    .filter((name): name is string => name !== null)
    .join(" · ");
  const identity = useMachineIdentity(row.environmentId, row.label);
  const here = { environmentId: row.environmentId, name: nickname, seen: row.seen };
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [allProjects, setAllProjects] = useState(false);
  const panelIds = useId();
  const detailsPanel = { id: `${panelIds}-details`, open: detailsOpen };
  const panelRef = useRef<HTMLDivElement>(null);
  // A row's Set up… or first-time Allow…: which step in the panel to bring into view.
  // `run` also presses the step's own action, so the row's Allow… asks at once (1606).
  const [goTo, setGoTo] = useState<{
    slot: "incoming" | "outgoing";
    press: number;
    run: boolean;
  } | null>(null);
  const [selectedStep, setSelectedStep] = useState<"incoming" | "outgoing" | null>(null);
  const openAt = (slot: "incoming" | "outgoing", run = false) => {
    setSelectedStep(slot);
    setOpen(true);
    setDetailsOpen(true);
    setGoTo((last) => ({ slot, press: (last?.press ?? 0) + 1, run }));
  };
  useEffect(() => {
    if (!goTo || !detailsOpen) return;
    const panel = panelRef.current;
    // Nothing left to set up: the press must not run when the fold comes back later.
    if (!panel) {
      setGoTo(null);
      return;
    }
    // Only the step that was asked for is searched. With that step gone the panel itself
    // takes the focus, so another step's action there (Add, for the other direction) is
    // neither pressed nor left under the next key press.
    const step = panel.querySelector<HTMLElement>(`[data-setup-step="${goTo.slot}"]`);
    // The step's own action when it can be used, else its first control other than a help
    // icon; otherwise the step itself, which says why not.
    const action = step?.querySelector<HTMLElement>("[data-setup-action]:not([disabled])") ?? null;
    const target =
      action ??
      step?.querySelector<HTMLElement>(
        'select:not([disabled]), button:not([disabled]):not([aria-label^="About "])',
      ) ??
      step ??
      panel;
    target.scrollIntoView?.({ block: "nearest" });
    target.focus({ preventScroll: true });
    // A step that cannot run keeps the focus and says why; nothing is pressed for it.
    if (goTo.run && action) action.click();
    if (!step) setSelectedStep(null);
    // Handled: reopening the fold later must not jump here again.
    setGoTo(null);
  }, [goTo, detailsOpen]);
  const projectsId = `${panelIds}-projects`;
  const thisMachine = row.seen.state === "this-machine";
  const incoming = incomingKnown
    ? incomingLine(
        {
          there: nickname,
          here: hereLabel,
          workHere: row.workHere,
          durations,
          canSetUp: Boolean(allowBack),
        },
        tx,
      )
    : unknownDirection(nickname, hereLabel, tx);
  // Only for a grant in force: until then the line offers Set up… and the panel its step.
  const access =
    outgoingKnown && row.workers && row.workers.status !== "not-allowed"
      ? (fleet?.outgoing ?? null)
      : null;
  const ask = outgoingAskOf(asks, row.environmentId);
  const incomingAction = useMachineAction(workKey(row.environmentId, primaryEnvironmentId ?? ""));
  const outgoingKey = workKey(primaryEnvironmentId ?? "", row.environmentId);
  const outgoingAction = useMachineAction(outgoingKey);
  const outgoingChangedAt = useMachineActionDoneAt(outgoingKey);
  const outgoingExtendedTo = useMachineActionDoneEnd(outgoingKey);
  const opening = useMachineAction(appKey(row.environmentId));
  const asking = outgoingAction?.action === "ask";
  const [askError, setAskError] = useState<string | null>(null);
  const sendAsk = async () => {
    if (asking || !primaryEnvironmentId) return;
    const action = beginMachineAction(outgoingKey, "ask");
    if (!action) return;
    action.watch(setAskError);
    setAskError(null);
    try {
      await askMachineToAllow(primaryEnvironmentId, row.environmentId);
      setAskError(null);
      toastManager.add({
        type: "success",
        title: tx("{from} asks to start work on {to}", { from: hereLabel, to: nickname }),
        description: tx("Agent access is unchanged."),
      });
    } catch (failure) {
      setAskError(actionError(failure));
    } finally {
      action.finish();
    }
  };
  const outgoingWorkers = access?.workers ?? row.workers?.workers;
  const outgoing = outgoingKnown
    ? outgoingLine(
        {
          ask,
          onlyThere:
            outgoingWorkers !== undefined &&
            (outgoingWorkers.status === "allowed" || outgoingWorkers.status === "expiring"
              ? fleetWorkersView(outgoingWorkers, row.fleetMachine?.pairingConfigured)
                  .changeCodeNeeded
              : fleetWorkersView(outgoingWorkers, row.fleetMachine?.pairingConfigured).codeNeeded),
          there: nickname,
          here: hereLabel,
          workers:
            row.workers && access ? { ...row.workers, workers: access.workers } : row.workers,
          levelOnLine: access !== null && access.view.confirm !== "change",
          canSetUp: addHere || Boolean(row.workers && workersControl),
        },
        tx,
      )
    : unknownDirection(hereLabel, nickname, tx);
  const askButton =
    outgoing.action === "ask" ? (
      <AskButton
        here={hereLabel}
        there={nickname}
        busy={!!outgoingAction}
        onAsk={() => void sendAsk()}
      />
    ) : null;
  const message =
    grantChanges && grantChanges.about === row.environmentId
      ? grantChanges.error
        ? { text: grantChanges.error, alert: true }
        : // A stopped or ended row already says what happened in its note.
          grantChanges.notice && incoming.note === null
          ? { text: grantChanges.notice, alert: false }
          : null
      : null;
  const shownProjects = allProjects
    ? row.projects.own
    : row.projects.own.slice(0, MAX_PROJECTS_SHOWN);
  // Another machine's card folds to its header and one summary line (owner, December 8, 2026):
  // a list of machines, each with every project, made the page far too long. It opens itself
  // for Set up and repair, a setup step or an error about it.
  const foldable = !bare && !thisMachine;
  const [open, setOpen] = useState(useContext(MachineCardsStartOpen));
  // An error about this machine keeps the card open, with no fold button to press in vain.
  const forcedOpen = Boolean(message?.alert || access?.error || askError);
  const expanded = !foldable || open || detailsOpen || forcedOpen;
  const bodyId = `${panelIds}-body`;
  // The screen button of a machine that cannot be viewed now opens the card at the line that
  // says why. The line itself takes the focus, not its Remind me on button, which would send.
  const screenLineRef = useRef<HTMLDivElement>(null);
  const [screenLinePresses, setScreenLinePresses] = useState(0);
  const openScreenLine = () => {
    setOpen(true);
    setScreenLinePresses((presses) => presses + 1);
  };
  useEffect(() => {
    if (screenLinePresses === 0) return;
    screenLineRef.current?.scrollIntoView?.({ block: "nearest" });
    screenLineRef.current?.focus({ preventScroll: true });
  }, [screenLinePresses]);
  // One Connect on the card: the row's, or the fleet's Approve again for a refused sign-in.
  const connectSource = cardConnectSource(row.connect, fleet?.connect ?? null);
  const connectLabel =
    connectSource === "fleet"
      ? fleet?.connect?.enabled
        ? fleet.connect.action === "approve-again"
          ? tx("Approve again")
          : tx("Connect app")
        : null
      : row.connect?.enabled
        ? tx("Connect app")
        : null;
  // A lock message shows once: on the outgoing line when that says it, else above the lines.
  const connectLock = row.connect ? row.connectLock : null;
  const lockMessage = access?.lockMessage ? null : (connectLock?.message ?? fleet?.lockMessage);
  // The header says it itself for a machine this window has not opened.
  const addressAttention =
    fleet?.addressAttention === true && row.seen.text !== ADDRESS_NEEDS_ATTENTION;
  // A card with nothing to set up, repair or count has no fold to open onto an empty line.
  // A machine that reports no sign-in still has one: Open in Providers is inside.
  const hasSetup =
    !thisMachine &&
    Boolean(
      (row.workers ? workersControl : addForAgents) ||
      allowBack ||
      connectBothWays ||
      fleet?.tools ||
      fleet?.route ||
      row.accounts !== null,
    );
  const complete = incomingKnown && outgoingKnown;
  const unused = incoming.allowed
    ? !outgoing.note && !ask?.sent && (!outgoingWorkers || outgoingWorkers.status === "not_allowed")
    : !row.workHere;
  const oneWay = complete && incoming.allowed !== outgoing.allowed && unused;
  const workLabel = oneWay
    ? tx("One way")
    : incoming.allowed && outgoing.allowed
      ? tx("Both ways")
      : null;
  const currentFirst = outgoing.allowed && !incoming.allowed;
  // Every loss or request in the summary stays next to its own direction.
  const directions = gone
    ? []
    : (currentFirst ? [outgoing, incoming] : [incoming, outgoing]).flatMap((line) =>
        line.allowed || line.note || !complete
          ? [line.sentence, ...((!line.allowed || line.warn) && line.note ? [line.note] : [])]
          : [],
      );
  const summary = foldable
    ? [
        row.projects.own.length > 0
          ? tx(row.projects.own.length === 1 ? "{count} project" : "{count} projects", {
              count: String(row.projects.own.length),
            })
          : null,
        ...(gone
          ? []
          : [
              workLabel ? `${tx("Agent access")} · ${workLabel}` : tx("Agent access"),
              ...(directions.length ? directions : [tx("Off")]),
            ]),
      ].filter((part): part is string => part !== null)
    : [];
  const incomingRow = (
    <DirectionRow
      key="incoming"
      direction="incoming"
      line={incoming}
      optional={oneWay && !row.workHere}
      message={
        message ??
        (selectedStep === "incoming" &&
        detailsOpen &&
        !incomingAction &&
        incoming.action === "allow-setup"
          ? { text: tx("Review this direction in Set up and repair below."), alert: false }
          : null)
      }
      button={
        <IncomingButton
          line={incoming}
          working={!!incomingAction}
          there={nickname}
          coordinatorEnvironmentId={row.environmentId}
          durations={durations}
          changes={grantChanges}
          onSetUp={() => openAt("incoming", true)}
          details={detailsPanel}
        />
      }
    />
  );
  const outgoingRow = (
    <DirectionRow
      key="outgoing"
      direction="outgoing"
      line={outgoing}
      optional={oneWay && !outgoing.allowed}
      wide={access !== null}
      message={
        askError
          ? { text: tx(askError), alert: true }
          : selectedStep === "outgoing" && detailsOpen && outgoing.action === "set-up"
            ? { text: tx("Review this direction in Set up and repair below."), alert: false }
            : null
      }
      button={
        access ? (
          <>
            <OutgoingAccessControls
              access={{ ...access, busy: access.busy || !!outgoingAction }}
              working={outgoingAction?.action === "allow"}
              slow={outgoingAction?.slow === true}
              changedAt={outgoingChangedAt}
              extendedTo={outgoingExtendedTo}
              here={hereLabel}
              there={nickname}
              asks={
                outgoing.action === "ask" ||
                askNote(ask, { there: nickname, here: hereLabel }, tx) !== null
              }
            />
            {askButton}
          </>
        ) : outgoing.action === "ask" ? (
          askButton
        ) : (
          <OutgoingButton
            line={outgoing}
            working={!!outgoingAction}
            here={hereLabel}
            there={nickname}
            details={detailsPanel}
            onOpen={() => openAt("outgoing")}
          />
        )
      }
    >
      {access ? <OutgoingAccessNotes access={access} there={nickname} /> : null}
    </DirectionRow>
  );
  return (
    <li
      {...(bare ? {} : machineColorProps(identity))}
      className="machine-card flex min-w-0 flex-col gap-2 px-3 py-2.5 sm:px-4"
      aria-label={nickname}
    >
      <div className={bare ? "hidden" : "flex min-w-0 flex-wrap items-center gap-3"}>
        {/* Pulled in by a step each side, so the name still starts where the lines below do. */}
        <MachineColorButton
          environmentId={row.environmentId}
          fallbackLabel={row.label}
          className="-mx-1"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm break-words sm:truncate">
            {nickname}
            {hostNames ? <span className="text-muted-foreground"> · {hostNames}</span> : null}
            {row.replacedBy ? (
              <Badge variant="outline" size="sm" className="ml-2 align-middle">
                {tx("Old record")}
              </Badge>
            ) : null}
          </h3>
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden
              className={`size-1.5 shrink-0 rounded-full ${SEEN_DOT[row.seen.state]}`}
            />
            <span className="break-words text-foreground/80 sm:truncate">
              {tx(row.seen.text)}
              {row.seen.detail ? ` (${row.seen.detail})` : null}
              {fleet?.lastSeen ? ` · ${fleet.lastSeen}` : null}
            </span>
          </p>
          {connectLabel || row.seen.state === "connected" ? (
            <p className="break-words text-xs text-muted-foreground" data-app-access="">
              {connectLabel
                ? tx(
                    "Connect this app to {machine} to open its projects. Agent access is unchanged.",
                    { machine: nickname },
                  )
                : tx("This app can open {machine}’s projects.", { machine: nickname })}
            </p>
          ) : null}
          <MachineHardwareLoadLine
            hardware={row.fleetMachine?.hardware}
            load={row.fleetMachine?.load}
          />
          {!expanded && summary.length > 0 ? (
            <p className="break-words text-xs text-muted-foreground" data-machine-summary="">
              {summary.join(" · ")}
            </p>
          ) : null}
        </div>
        <RenameMachineDialog
          environmentId={row.environmentId}
          hostLabel={row.label}
          open={renaming}
          onOpenChange={setRenaming}
        />
        {remoteControl || connectSource ? (
          <div className="flex w-full flex-wrap items-center gap-2 pl-7 sm:w-auto sm:pl-0">
            <OpenScreenLine value={openScreenLine}>{remoteControl}</OpenScreenLine>
            {connectSource === "fleet" ? (
              fleet?.connect?.node
            ) : row.connect && row.fleetMachine ? (
              <>
                {row.connectLock ? <TeamRulesLabel>{row.connectLock.setBy}</TeamRulesLabel> : null}
                <TeamRulesInert lock={row.connectLock}>
                  <Button
                    className="shrink-0"
                    size="xs"
                    variant="outline"
                    disabled={!!opening || pending !== null || !row.connect.enabled}
                    onClick={() => row.fleetMachine && onConnect(row.fleetMachine)}
                  >
                    {opening || pending === row.environmentId
                      ? tx("Connecting…")
                      : (connectLabel ?? tx(row.connect.label))}
                  </Button>
                </TeamRulesInert>
              </>
            ) : null}
          </div>
        ) : null}
        {outgoingAction?.action === "stop" ? (
          <span className="text-xs text-muted-foreground" role="status">
            {tx("Stopping…")}
          </span>
        ) : null}
        {fleet?.removing ? (
          <span className="text-xs text-muted-foreground" role="status">
            {tx("Removing…")}
          </span>
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                className="shrink-0"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={tx("More for {machine}", { machine: nickname })}
                data-machine-more=""
              />
            }
          >
            <EllipsisIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setRenaming(true)}>{tx("Rename…")}</MenuItem>
            {fleet?.menuItems ? (
              <>
                <MenuSeparator />
                {fleet.menuItems(hereLabel)}
              </>
            ) : null}
          </MenuPopup>
        </Menu>
        {foldable && !forcedOpen ? (
          <Button
            className="shrink-0"
            size="icon-xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            aria-controls={expanded ? bodyId : undefined}
            aria-label={
              expanded
                ? tx("Hide details for {machine}", { machine: nickname })
                : tx("Show details for {machine}", { machine: nickname })
            }
            data-machine-fold=""
            onClick={() => {
              if (expanded) {
                setOpen(false);
                setDetailsOpen(false);
              } else setOpen(true);
            }}
          >
            <ChevronDownIcon
              className={`size-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </Button>
        ) : null}
        {row.replacedBy ? (
          <RemoveOldRecord
            environmentId={row.environmentId}
            name={nickname}
            hostLabel={row.label}
          />
        ) : null}
      </div>

      {incomingAction?.slow || outgoingAction?.slow || opening?.slow ? (
        <p role="alert" className="pl-7 text-xs text-warning-foreground">
          {unconfirmed()}
        </p>
      ) : null}
      {gone ? <div className="pl-7">{gone}</div> : null}
      {expanded ? (
        <div id={bodyId} className="contents">
          {fleet?.notices || addressAttention || lockMessage ? (
            <div className="min-w-0 space-y-1 pl-7" data-machine-notices="">
              {addressAttention ? (
                <p className="text-xs text-warning-foreground">{tx(ADDRESS_NEEDS_ATTENTION)}</p>
              ) : null}
              {fleet?.notices}
              {lockMessage ? <p className="text-xs text-muted-foreground">{lockMessage}</p> : null}
            </div>
          ) : null}
          {thisMachine ? null : (
            <div className="flex min-w-0 flex-col gap-1.5 pl-7" data-slot="machine-directions">
              <div className="flex items-center gap-2 text-xs font-medium">
                {tx("Agent access")}
                {workLabel ? (
                  <Badge variant="outline" size="sm">
                    {workLabel}
                  </Badge>
                ) : null}
              </div>
              {currentFirst ? [outgoingRow, incomingRow] : [incomingRow, outgoingRow]}
              {screenReadiness ? (
                // Empty, and so hidden, for a machine that has nothing to say about its screen.
                <div
                  ref={screenLineRef}
                  tabIndex={-1}
                  className="min-w-0 rounded-sm empty:hidden focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
                  data-machine-screen-line=""
                >
                  {screenReadiness}
                </div>
              ) : null}
            </div>
          )}

          {hasSetup ? (
            <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen} className="ml-7 min-w-0">
              <div className="flex items-center gap-1">
                <CollapsibleTrigger
                  className="flex items-center gap-1 text-xs text-foreground/80 hover:text-foreground"
                  data-connection-details=""
                >
                  <ChevronRightIcon
                    aria-hidden
                    className={`size-3.5 shrink-0 transition-transform motion-reduce:transition-none ${detailsOpen ? "rotate-90" : ""}`}
                  />
                  {tx("Set up and repair")}
                </CollapsibleTrigger>
                <SettingHelp label={tx("Set up and repair")}>
                  {tx(
                    "{there} can start work on {here}: agents on {there} may start threads in {here}'s projects. Stop refuses new work at once; threads it already runs stop 2 minutes later. {here} can start work on {there}: agents on {here} may start threads there, up to the access picked on that line. You can pick it on either machine.",
                    { there: nickname, here: hereLabel },
                  )}
                </SettingHelp>
              </div>
              {/* At its full height at once, so a step can be scrolled to and focused. */}
              <CollapsiblePanel id={detailsPanel.id} animate={false}>
                <div
                  ref={panelRef}
                  tabIndex={-1}
                  className="flex min-w-0 flex-col gap-2 py-1.5 ps-4.5 pe-0.5 text-xs outline-none [&>.ms-7]:ms-0 [&>.pl-7]:pl-0"
                  data-slot="connection-details"
                >
                  <MachineSetupAndRepair
                    row={row}
                    nickname={nickname}
                    hereLabel={hereLabel}
                    workersControl={workersControl}
                    addForAgents={addForAgents}
                    allowBack={allowBack}
                    connectBothWays={connectBothWays}
                    fleet={fleet}
                    connectLabel={connectLabel}
                  />
                </div>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}

          {row.teamRules ? (
            <DetailLine label={tx("Team rules")}>
              <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <Badge size="sm" variant={row.teamRules.tone}>
                  {row.teamRules.label}
                </Badge>
                {row.teamRules.fingerprint ? (
                  <span className="font-mono">
                    {renderRich(tx("rules {fingerprint}"), {
                      fingerprint: row.teamRules.fingerprint,
                    })}
                  </span>
                ) : null}
                {row.teamRules.detail ? <span>{row.teamRules.detail}</span> : null}
              </p>
            </DetailLine>
          ) : null}

          <DetailLine
            label={tx("Projects")}
            help="This machine's projects. For a machine this app cannot see, only those it shares with one it can. Automated ones were made by checks or agents; archived ones are kept but out of your lists. Both stay collapsed, as in the sidebar."
          >
            {row.projects.own.length > 0 ? (
              <>
                <div id={projectsId}>
                  <ProjectList projects={shownProjects} here={here} />
                </div>
                {row.projects.own.length > MAX_PROJECTS_SHOWN ? (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-expanded={allProjects}
                    aria-controls={projectsId}
                    data-projects-more=""
                    onClick={() => setAllProjects((all) => !all)}
                  >
                    {allProjects
                      ? tx("Show fewer")
                      : tx("Show {count} more", {
                          count: String(row.projects.own.length - MAX_PROJECTS_SHOWN),
                        })}
                  </Button>
                ) : null}
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                {seen ? tx("No projects of your own here.") : tx("Connect to see its projects.")}
              </p>
            )}
            {addProject}
            <ArchivedDisclosure
              count={row.projects.automated.length}
              label={tx("automated")}
              className="-ml-3 sm:-ml-4"
            >
              <div className="pl-3 sm:pl-4">
                <ProjectList projects={row.projects.automated} here={here} />
              </div>
            </ArchivedDisclosure>
            <ArchivedDisclosure count={row.projects.archived.length} className="-ml-3 sm:-ml-4">
              <div className="pl-3 sm:pl-4">
                <ProjectList projects={row.projects.archived} here={here} />
              </div>
            </ArchivedDisclosure>
          </DetailLine>

          {thisMachine ? <AccountsLine accounts={row.accounts} /> : null}
        </div>
      ) : null}
    </li>
  );
}
