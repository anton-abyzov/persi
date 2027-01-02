/**
 * The machine card's two direction rows and the grant changes behind them. Each row
 * is one sentence with at most one button: Stop, Allow… (1 hour, 1 day, 1 week, Until I
 * stop it) or Set up…. A stopped or ended row says what happened above its button. An
 * allowed outgoing row carries its access level, with Change access or Extend beside it.
 * Set up… and the first-time Allow… open Set up and repair and move focus to
 * the step there, so a press always lands somewhere, even with the panel already open.
 * The first-time Allow… also presses that step's Allow, so its confirmation opens at once;
 * a step that cannot run only takes the focus and says why.
 *
 * @module MachineCardDirections
 */
import { actionError, beginMachineAction, workKey } from "./machineAction";
import { toastManager } from "../ui/toast";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AuthAccessWriteScope, type EnvironmentId } from "@specweave-studio/contracts";
import type {
  StudioFleetWorkerAccess,
  StudioFleetWorkers,
  StudioWorkGrantDuration,
  StudioWorkGrantUpdateInput,
} from "@specweave-studio/contracts/studioFleet";
import { useTx } from "../../i18n";
import { renderRich } from "../../i18n/rich";
import { requestConfirmDialog } from "../../confirmDialog";
import { changeMachineWorkGrant, type useMachineWorkGrants } from "../../studio/fleet";
import { FLEET_WORKER_ACCESS_CHOICES } from "../../studio/fleetWorkers";
import { machineNickname } from "../../studio/machineNickname";
import { useEnvironmentScope } from "../../state/session";
import type { TeamRulesLock } from "../../teamRules/teamRulesView";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import {
  DEFAULT_WORK_GRANT_DURATION,
  WORK_GRANT_DURATION_CHOICES,
  formatTime,
  workGrantMachineLabel,
  workGrantSummary,
  workGrantNeedsRejoin,
} from "./machineWorkGrants.logic";
import {
  DIRECTION_ACTION_LABELS,
  type DirectionLine,
  type OutgoingAccess,
} from "./machineDirections.logic";
import { ExtendAccessPopover } from "./ExtendAccessPopover";
import { SettingHelp } from "./SettingHelp";
import { TeamRulesInert } from "./TeamRulesLock";

export type GrantChange =
  | { readonly action: "update"; readonly input: StudioWorkGrantUpdateInput }
  | {
      readonly action: "revoke" | "restore";
      readonly input: { readonly coordinatorEnvironmentId: EnvironmentId };
    };

/**
 * Saving a change to a grant on this machine, for the card rows and the Who can run
 * work here list alike: confirm a Stop, save, and say what happened.
 */
export function useWorkGrantChanges(
  environmentId: EnvironmentId | null,
  grants: ReturnType<typeof useMachineWorkGrants>,
  here: string,
) {
  const tx = useTx();
  const { snapshot } = grants;
  const canManage = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const [pending, setPending] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The machine the last notice or error is about, so its card row shows it too. */
  const [about, setAbout] = useState<EnvironmentId | null>(null);
  const failedWhileOff = useRef(false);
  useEffect(() => {
    if (about === null) return;
    const current = snapshot?.grants.find(
      (candidate) => candidate.coordinatorEnvironmentId === about,
    );
    if (current?.status === "active") {
      setNotice(null);
      // Do not hide a failed edit to an already active grant.
      if (failedWhileOff.current) {
        setError(null);
        failedWhileOff.current = false;
      }
    }
  }, [about, snapshot]);
  async function change(next: GrantChange) {
    if (pending || !canManage || environmentId === null) return;
    const before = snapshot?.grants.find(
      (candidate) => candidate.coordinatorEnvironmentId === next.input.coordinatorEnvironmentId,
    );
    const operation = beginMachineAction(
      workKey(next.input.coordinatorEnvironmentId, environmentId),
      next.action,
    );
    if (!operation) return;
    setPending(next.input.coordinatorEnvironmentId);
    try {
      if (next.action === "revoke") {
        const label = before?.machineLabel ?? tx("this machine");
        // Fail closed: no mounted confirm host means no revoke.
        const confirmed = await requestConfirmDialog(
          [
            tx("Stop {from} starting work on {to}?", { from: label, to: here }),
            tx(
              "Refuses new work at once. Threads it started here stop in 2 minutes; their worktrees and changes stay.",
            ),
            tx("To undo, choose Allow… on {machine}’s card.", { machine: label }),
          ].join("\n"),
          { variant: "destructive" },
        );
        if (confirmed !== true) return;
      }

      failedWhileOff.current = before?.status !== "active";
      setAbout(next.input.coordinatorEnvironmentId);
      setError(null);
      setNotice(null);
      operation.watch((message) => {
        setError(message);
        grants.refresh();
      });
      const changed = await changeMachineWorkGrant(environmentId, next);
      setError(null);
      const label =
        before?.machineLabel ?? workGrantMachineLabel(changed, (id) => machineNickname(id));
      if (next.action !== "revoke" && changed.status === "active") {
        toastManager.add({
          type: "success",
          title: tx("Saved access for {machine}", { machine: label }),
          description: snapshot ? workGrantSummary(changed, snapshot, tx) : undefined,
        });
      } else if (next.action === "revoke" && changed.status === "revoked")
        setNotice(
          [
            tx("{from} can't start work on {to}", { from: label, to: here }),
            changed.runningThreads > 0 && changed.interruptAt
              ? changed.runningThreads === 1
                ? tx("1 running thread stops at {time}.", { time: formatTime(changed.interruptAt) })
                : tx("{count} running threads stop at {time}.", {
                    count: String(changed.runningThreads),
                    time: formatTime(changed.interruptAt),
                  })
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
        );
      else if (workGrantNeedsRejoin(changed))
        setError(
          tx("Access is still off. Choose Allow… on {machine}’s card to review a new grant.", {
            machine: label,
          }),
        );
      else if (next.action !== "update" || next.input.duration !== undefined)
        setError(
          tx("Could not verify agent access from {from} to {to}.", {
            from: label,
            to: here,
          }),
        );
      else setNotice(tx("Saved access for {machine}", { machine: label }));
    } catch (failure) {
      setError(actionError(failure));
    } finally {
      operation.finish();
      setPending(null);
    }
  }
  return { canManage, pending, error, notice, about, change };
}

export type WorkGrantChanges = ReturnType<typeof useWorkGrantChanges>;

/** Allow…: the time limits, one week first as the default, then Until I stop it. */
function AllowMenu({
  label,
  disabled,
  onAllow,
  working,
}: {
  working: boolean;
  label: string;
  disabled: boolean;
  onAllow: (duration: StudioWorkGrantDuration) => void;
}) {
  const tx = useTx();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={disabled}
            aria-label={label}
            data-direction-action="allow"
          />
        }
      >
        {working ? tx("Saving…") : tx("Allow…")}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>{tx("Allow for")}</MenuGroupLabel>
          {WORK_GRANT_DURATION_CHOICES.map((choice) => (
            <MenuItem
              key={choice.value}
              data-allow-duration={choice.value}
              onClick={() => onAllow(choice.value)}
            >
              {tx(choice.label)}
              {choice.value === DEFAULT_WORK_GRANT_DURATION ? (
                <span className="ms-auto ps-4 text-muted-foreground text-xs">{tx("default")}</span>
              ) : null}
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** One direction: the sentence, its short facts, what happened, and its one button. */
export function DirectionRow({
  line,
  direction,
  button,
  message,
  wide = false,
  optional = false,
  children,
}: {
  line: DirectionLine;
  direction: "incoming" | "outgoing";
  /** The row's one action; null when there is nothing to do from here. */
  button: ReactNode;
  /** `button` is a group of controls, which goes under the sentence when it does not fit. */
  wide?: boolean;
  optional?: boolean;
  /** More lines under the row, such as why its control cannot be used. */
  children?: ReactNode;
  /** The answer to the last change made from this row. */
  message?: { readonly text: string; readonly alert: boolean } | null;
}) {
  const tx = useTx();
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5"
      data-direction={direction}
      data-direction-allowed={line.allowed ? "yes" : "no"}
    >
      <div className={`flex min-w-0 items-center gap-2${wide ? " flex-wrap" : ""}`}>
        <span
          aria-hidden
          className={`size-1.5 shrink-0 rounded-full ${line.allowed ? "bg-success" : "bg-muted-foreground/40"}`}
        />
        <p className={`flex-1 break-words text-xs ${wide ? "min-w-40" : "min-w-0"}`}>
          <span className={line.allowed ? "text-foreground" : "text-foreground/80"}>
            {line.sentence}
          </span>
          {line.facts.map((fact) => (
            <span key={fact} className="text-muted-foreground">
              {" · "}
              {fact}
            </span>
          ))}
        </p>
        {optional && button ? (
          <span className="text-xs text-muted-foreground">{tx("Optional")}</span>
        ) : null}
        {button}
      </div>
      {line.note ? (
        <p
          className={`pl-3.5 text-xs ${line.warn ? "text-warning-foreground" : "text-muted-foreground"}`}
          data-direction-note=""
        >
          {line.note}
        </p>
      ) : null}
      {message ? (
        <p
          role={message.alert ? "alert" : "status"}
          className={`pl-3.5 text-xs ${message.alert ? "text-destructive-foreground" : "text-muted-foreground"}`}
        >
          {message.text}
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** The incoming row's button: Stop, Allow… with the time limits, or the first-time setup. */
export function IncomingButton({
  line,
  there,
  coordinatorEnvironmentId,
  durations,
  changes,
  onSetUp,
  details,
  working = false,
}: {
  working?: boolean;
  line: DirectionLine;
  there: string;
  coordinatorEnvironmentId: EnvironmentId;
  durations: boolean;
  changes: WorkGrantChanges | null;
  /** Opens Set up and repair, moves focus to the first-time setup there and asks to allow. */
  onSetUp: () => void;
  /** The Set up and repair panel Allow… opens, for assistive technology. */
  details: DetailsPanel;
}) {
  const tx = useTx();
  if (line.action === "allow-setup")
    return (
      <Button
        size="xs"
        variant="outline"
        className="shrink-0"
        aria-label={tx("Allow {there} to start work here", { there })}
        aria-expanded={details.open}
        aria-controls={details.id}
        data-direction-action="allow-setup"
        disabled={working}
        onClick={onSetUp}
      >
        {working ? tx("Setting up…") : tx(DIRECTION_ACTION_LABELS["allow-setup"])}
      </Button>
    );
  if (!changes || (line.action !== "stop" && line.action !== "allow")) return null;
  const busy = working || changes.pending !== null || !changes.canManage;
  if (line.action === "stop")
    return (
      <Button
        size="xs"
        variant="outline"
        className="shrink-0"
        disabled={busy}
        aria-label={tx("Stop {there} starting work here", { there })}
        data-direction-action="stop"
        onClick={() =>
          void changes.change({ action: "revoke", input: { coordinatorEnvironmentId } })
        }
      >
        {working ? tx("Stopping…") : tx(DIRECTION_ACTION_LABELS.stop)}
      </Button>
    );
  // A machine from before time limits takes Allow again without one.
  if (!durations)
    return (
      <Button
        size="xs"
        variant="outline"
        className="shrink-0"
        disabled={busy}
        aria-label={tx("Allow {there} again to start work here", { there })}
        data-direction-action="allow"
        onClick={() =>
          void changes.change({ action: "restore", input: { coordinatorEnvironmentId } })
        }
      >
        {working ? tx("Saving…") : tx("Allow again")}
      </Button>
    );
  return (
    <AllowMenu
      working={working}
      label={tx("Allow {there} to start work here for", { there })}
      disabled={busy}
      onAllow={(duration) =>
        void changes.change({
          action: "update",
          input: { coordinatorEnvironmentId, duration },
        })
      }
    />
  );
}

/** The Set up and repair panel a row's button opens: its element id and whether it shows. */
export interface DetailsPanel {
  readonly id: string;
  readonly open: boolean;
}

/**
 * The outgoing row's button while that machine has not allowed this one: Set up…, which
 * opens Set up and repair and moves focus to the step there.
 */
export function OutgoingButton({
  line,
  here,
  there,
  details,
  onOpen,
  working = false,
}: {
  working?: boolean;
  line: DirectionLine;
  /** This machine's name, for the button's accessible name. */
  here: string;
  there: string;
  details: DetailsPanel;
  onOpen: () => void;
}) {
  const tx = useTx();
  if (line.action !== "set-up") return null;
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0"
      aria-label={tx("Set up {here} to start work on {there}", { here, there })}
      aria-expanded={details.open}
      aria-controls={details.id}
      data-direction-action={line.action}
      disabled={working}
      onClick={onOpen}
    >
      {working ? tx("Setting up…") : tx(DIRECTION_ACTION_LABELS[line.action])}
    </Button>
  );
}

/** Asks the other machine to allow this one. The press only leaves a request there. */
export function AskButton({
  here,
  there,
  busy,
  onAsk,
}: {
  here: string;
  there: string;
  busy: boolean;
  onAsk: () => void;
}) {
  const tx = useTx();
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0"
      disabled={busy}
      aria-label={tx("Ask {there} to let {here} start work there", { here, there })}
      data-direction-action="ask"
      onClick={onAsk}
    >
      {busy ? tx("Asking…") : tx(DIRECTION_ACTION_LABELS.ask, { there })}
    </Button>
  );
}

/**
 * The code from that machine's terminal, for a machine no app window can reach. Folded:
 * the usual way needs no code, and no screen there makes one.
 */
export function TerminalCodeField({
  there,
  value,
  disabled,
  onChange,
}: {
  there: string;
  value: string;
  disabled: boolean;
  onChange: (code: string) => void;
}) {
  const tx = useTx();
  return (
    <details className="w-full min-w-0 text-xs" data-terminal-code="">
      <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {tx("Use a code from the terminal")}
      </summary>
      <div className="mt-1.5 space-y-1.5">
        <p className="text-muted-foreground">
          {tx(
            "Only for a machine without an app window. A command in {there}'s terminal makes the code; no screen there shows one. It works once, for a few minutes, for this machine only.",
            { there },
          )}
        </p>
        <Input
          size="compact"
          font="mono"
          className="w-80 max-w-full"
          aria-label={tx("Code from {there}'s terminal", { there })}
          placeholder={tx("Code from {there}'s terminal", { there })}
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </div>
    </details>
  );
}

/** The access levels to pick from, by the names the composer's permission picker uses. */
export function WorkerAccessSelect({
  level,
  disabled,
  label,
  onPick,
}: {
  /** Null when the level in force is not known. */
  level: StudioFleetWorkerAccess | null;
  disabled: boolean;
  /** The control's accessible name. */
  label: string;
  onPick: (level: StudioFleetWorkerAccess) => void;
}) {
  const tx = useTx();
  const chosen = FLEET_WORKER_ACCESS_CHOICES.find((choice) => choice.value === level);
  return (
    <Select
      value={level}
      disabled={disabled}
      onValueChange={(value) => {
        if (value) onPick(value);
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={label}>
        <SelectValue>{chosen ? tx(chosen.label) : tx("Allowed")}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          <SelectGroupLabel>{tx("Most access a worker gets")}</SelectGroupLabel>
          {FLEET_WORKER_ACCESS_CHOICES.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {tx(choice.label)}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
}

/** What the access level limits, and what each level allows. */
export function WorkerAccessHelp({ machineLabel }: { machineLabel: string }) {
  const tx = useTx();
  return (
    <SettingHelp label={tx("the most access a worker gets")}>
      <p className="mb-1.5">
        {renderRich(
          tx("The most a worker started on {label} may do, even when its coordinator has more."),
          { label: machineLabel },
        )}
      </p>
      <dl className="space-y-1">
        {FLEET_WORKER_ACCESS_CHOICES.map((choice) => (
          <div key={choice.value}>
            <dt className="inline font-medium">{choice.label}: </dt>
            <dd className="inline text-muted-foreground">{choice.description}</dd>
          </div>
        ))}
      </dl>
    </SettingHelp>
  );
}

/** An allowed outgoing line's access level: its state and what each press does. */
export interface OutgoingAccessLine {
  /** The grant as last answered, which can be newer than the list the card was built from. */
  readonly workers: StudioFleetWorkers;
  readonly view: OutgoingAccess;
  readonly pairingCode: string;
  /** Another change is under way. */
  readonly busy: boolean;
  /** This window may change access here. */
  readonly canManage: boolean;
  readonly lock: TeamRulesLock | null;
  /** Why team rules refuse this one machine; null when the page already says it for all. */
  readonly lockMessage: string | null;
  /** Why the last change from this line did not take. */
  readonly error: string | null;
  /** What is wrong with the grant there, when nothing was just refused. */
  readonly problem: string | null;
  readonly onPick: (level: StudioFleetWorkerAccess) => void;
  readonly onPairingCode: (code: string) => void;
  /** Sends the level shown. */
  readonly onConfirm: () => void;
}

const CONFIRM_ACTIONS = { change: "change-access", extend: "extend" } as const;

/** The level on an allowed outgoing line, and Change access or Extend. */
export function OutgoingAccessControls({
  access,
  here,
  there,
  asks = false,
  working = false,
  slow = false,
  changedAt = null,
  extendedTo = null,
}: {
  working?: boolean;
  /** The change under way passed its deadline with no answer. */
  slow?: boolean;
  /** When this window last changed this access, null when it has not. */
  changedAt?: number | null;
  extendedTo?: string | null;
  access: OutgoingAccessLine;
  here: string;
  there: string;
  /** The line offers Ask or shows an ask, so Extend, which cannot work, stays away. */
  asks?: boolean;
}) {
  const tx = useTx();
  const { busy } = access;
  const view =
    asks && access.view.confirm === "extend" && !access.pairingCode.trim()
      ? { ...access.view, confirm: null }
      : access.view;
  const controls = useRef<HTMLDivElement>(null);
  const pressed = useRef<OutgoingAccess["confirm"]>(null);
  // The pressed button is disabled while the change is sent, and Change access then goes, so
  // the focus is lost: back to the same button, else to the level. Never taken from elsewhere.
  useEffect(() => {
    const confirm = pressed.current;
    if (busy || confirm === null) return;
    pressed.current = null;
    if (document.activeElement !== document.body) return;
    const target =
      controls.current?.querySelector<HTMLElement>(
        `[data-direction-action="${CONFIRM_ACTIONS[confirm]}"]:not([disabled])`,
      ) ?? controls.current?.querySelector<HTMLElement>('[role="combobox"]');
    target?.focus({ preventScroll: true });
  }, [busy]);
  return (
    <TeamRulesInert lock={access.lock}>
      <div ref={controls} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        <WorkerAccessSelect
          level={view.level}
          disabled={busy || !access.canManage || access.lock !== null}
          label={tx("Most access for agents from {hereLabel}", { hereLabel: here })}
          onPick={access.onPick}
        />
        <WorkerAccessHelp machineLabel={there} />
        {view.confirm === null ? null : view.confirm === "extend" ? (
          <ExtendAccessPopover
            workers={access.workers}
            here={here}
            there={there}
            busy={busy}
            working={working}
            slow={slow}
            changedAt={changedAt}
            extendedTo={extendedTo}
            error={access.error}
            needsCode={view.needsCode && !access.pairingCode.trim()}
            onConfirm={() => {
              pressed.current = "extend";
              access.onConfirm();
            }}
          />
        ) : (
          <Button
            size="xs"
            className="shrink-0"
            disabled={busy}
            data-direction-action={CONFIRM_ACTIONS[view.confirm]}
            onClick={() => {
              pressed.current = view.confirm;
              access.onConfirm();
            }}
          >
            {working ? tx("Saving…") : tx("Change access")}
          </Button>
        )}
      </div>
    </TeamRulesInert>
  );
}

/** Under an allowed outgoing line: why the last change did not take, or why none can be made. */
export function OutgoingAccessNotes({
  access,
  there,
}: {
  access: OutgoingAccessLine;
  there: string;
}) {
  const tx = useTx();
  return (
    <>
      {access.error ? (
        <p role="alert" className="pl-3.5 text-xs text-destructive-foreground">
          {tx(access.error)}
        </p>
      ) : access.problem ? (
        <p className="pl-3.5 text-xs text-warning-foreground">{tx(access.problem)}</p>
      ) : null}
      {access.lockMessage ? (
        <p className="pl-3.5 text-xs text-muted-foreground">{access.lockMessage}</p>
      ) : !access.canManage ? (
        <p className="pl-3.5 text-xs text-muted-foreground">
          {tx("Changing this needs Manage access on this machine.")}
        </p>
      ) : access.view.needsCode ? (
        <div className="pl-3.5">
          <TerminalCodeField
            there={there}
            value={access.pairingCode}
            disabled={access.busy}
            onChange={access.onPairingCode}
          />
        </div>
      ) : null}
    </>
  );
}
