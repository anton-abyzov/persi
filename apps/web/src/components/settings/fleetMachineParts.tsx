import { renderRich } from "../../i18n/rich";
import { type TranslatePhrase, useTx } from "../../i18n";
import type { ReactNode } from "react";
import { EllipsisIcon, ListChecksIcon } from "lucide-react";
import type {
  StudioFleetMachine,
  StudioFleetWorkerAccess,
} from "@specweave-studio/contracts/studioFleet";
import {
  DEFAULT_FLEET_WORKER_ACCESS,
  FLEET_WORKER_ACCESS_CHOICES,
  fleetWorkersHelp,
  fleetWorkerDraftAccess,
  fleetWorkersView,
} from "../../studio/fleetWorkers";
import { readableConnectionReason } from "../../lib/machineStatus";
import type { TeamRulesLock } from "../../teamRules/teamRulesView";
import { MachineReadinessChecklist } from "./MachineReadinessChecklist";
import { MachineTerminal, MachineTerminalButton } from "./MachineTerminal";
import { ConnectionReason } from "./ConnectionReason";
import { ProvisionMachineButton } from "./ProvisionMachineSheet";
import { SettingHelp } from "./SettingHelp";
import { TeamRulesInert } from "./TeamRulesLock";
import { Button } from "../ui/button";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";

/*
 * The pieces of one fleet machine. The roster holds their state (drafts, the open
 * terminal and readiness) and calls the `fleetMachine…` builders as plain functions,
 * so each one can be placed in the standalone card or handed to a composed one.
 */

/** How this browser's own connection to a saved machine reads, as everywhere else in the app. */
export interface FleetMachineConnection {
  readonly text: string;
  readonly connected: boolean;
  /** "last seen 2h ago", when not connected. */
  readonly lastSeen: string | null;
  /** Why it failed and what to do, shown on its own wrapped line. */
  readonly reason: string | null;
  /** Retrying now can help, unlike a refused approval. */
  readonly retryable: boolean;
  /** "muted" when the reason is not a failure, such as a machine needing an app update. */
  readonly tone: "error" | "muted";
}
export interface WorkerDraft {
  readonly access: StudioFleetWorkerAccess;
  /** A one-time code made on that machine, for when this server cannot make one. */
  readonly pairingCode: string;
}
/** Full access on the owner's own machines; the Workers row's select can lower it. */
export const DEFAULT_WORKER_DRAFT: WorkerDraft = {
  access: DEFAULT_FLEET_WORKER_ACCESS,
  pairingCode: "",
};
/**
 * A machine's Workers draft: what the user picked, else the grant's current
 * access once allowed (so changing it starts from what is in force), else `fallback`.
 */
export function fleetWorkerDraft(
  machine: Pick<StudioFleetMachine, "id" | "workers">,
  drafts: Readonly<Record<string, WorkerDraft>>,
  fallback: WorkerDraft = DEFAULT_WORKER_DRAFT,
): WorkerDraft {
  return (
    drafts[machine.id] ?? {
      ...fallback,
      access: fleetWorkerDraftAccess(machine.workers, fallback.access),
    }
  );
}

/**
 * Whether coordinators on this server may start workers on a machine. The
 * grant lives on this server; the browser only allows, stops and reads it.
 */
export function FleetWorkersRow({
  machine,
  disabled,
  canManage,
  draft,
  onDraftChange,
  onAction,
  bare = false,
}: {
  machine: StudioFleetMachine;
  /** The card already names the direction and shows the status, so only the controls render. */
  bare?: boolean;
  disabled: boolean;
  canManage: boolean;
  draft: WorkerDraft;
  onDraftChange: (draft: WorkerDraft) => void;
  onAction: (action: "allow" | "stop") => void;
}) {
  const tx = useTx();
  const workers = machine.workers;
  if (!workers) return null;
  const view = fleetWorkersView(workers, machine.pairingConfigured);
  const busy = disabled || !canManage;
  // Allowed rows change their access by allowing again with the new ceiling.
  const allowed = view.action === "stop";
  const changed = allowed && draft.access !== workers.access;
  const codeNeeded = allowed ? changed && view.changeCodeNeeded : view.codeNeeded;
  return (
    <div className="min-w-0 space-y-1.5" aria-label={`Workers on ${machine.label}`}>
      {bare ? (
        view.action === "allow" && !canManage ? (
          <p className="text-xs text-muted-foreground">
            {tx("Allowing them needs Manage access on this machine.")}
          </p>
        ) : null
      ) : (
        <p className="text-xs text-muted-foreground">
          <span className="text-foreground/80">{tx("Workers")}</span>{" "}
          <SettingHelp label={tx("workers")}>
            <div className="space-y-1.5">
              {fleetWorkersHelp(machine.label).map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          </SettingHelp>{" "}
          · {view.summary}
          {view.action === "allow" && !canManage ? tx(" Allowing them needs Manage access.") : null}
        </p>
      )}
      {view.accessHint ? <p className="text-xs text-muted-foreground">{view.accessHint}</p> : null}
      {view.problem ? <p className="text-xs text-warning-foreground">{view.problem}</p> : null}
      {canManage ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={draft.access}
            disabled={busy}
            onValueChange={(value) => {
              if (value) onDraftChange({ ...draft, access: value as StudioFleetWorkerAccess });
            }}
          >
            <SelectTrigger
              size="xs"
              className="w-auto min-w-0"
              aria-label={`Most access for workers on ${machine.label}`}
            >
              <SelectValue>
                {FLEET_WORKER_ACCESS_CHOICES.find((choice) => choice.value === draft.access)
                  ?.label ?? draft.access}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              <SelectGroup>
                <SelectGroupLabel>{tx("Most access a worker gets")}</SelectGroupLabel>
                {FLEET_WORKER_ACCESS_CHOICES.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectPopup>
          </Select>
          <SettingHelp label={tx("the most access a worker gets")}>
            <p className="mb-1.5">
              {renderRich(
                tx(
                  "The most a worker started on {label} may do, even when its coordinator has more.",
                ),
                { label: machine.label },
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
          {codeNeeded ? (
            <input
              aria-label={`Pairing code made on ${machine.label}`}
              className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs dark:bg-input/32"
              placeholder={`Code made on ${machine.label} for this machine`}
              autoComplete="off"
              spellCheck={false}
              value={draft.pairingCode}
              disabled={busy}
              onChange={(e) => onDraftChange({ ...draft, pairingCode: e.target.value })}
            />
          ) : null}
          {allowed ? (
            changed ? (
              <Button
                size="xs"
                disabled={busy || (codeNeeded && !draft.pairingCode.trim())}
                onClick={() => onAction("allow")}
              >
                {tx("Change access")}
              </Button>
            ) : null
          ) : (
            <Button
              size="xs"
              disabled={busy || (codeNeeded && !draft.pairingCode.trim())}
              title={`Let coordinators on this machine start threads on ${machine.label}`}
              onClick={() => onAction("allow")}
            >
              {bare ? tx("Allow") : tx("Allow workers")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The address line for a machine card. A machine reached through another
 * machine's private name (a relay port on it) says so, instead of showing
 * that other machine's host as if it were its own.
 */
export function fleetMachineAddress(
  machine: Pick<StudioFleetMachine, "id" | "url" | "connectUrl" | "transport">,
  machines: ReadonlyArray<Pick<StudioFleetMachine, "id" | "label" | "url">>,
): string {
  // The address that answered: its Persi one when that is it.
  if (machine.transport === "connect" && machine.connectUrl)
    return new URL(machine.connectUrl).host;
  const url = new URL(machine.url);
  const relay = relayHostMachine(url, machine.id, machines);
  return relay ? `Through ${relay.label}, port ${url.port}` : url.host;
}

/**
 * The other machine whose private name an address is a port on (a relay to
 * this machine), or undefined when the address is not a relay port.
 */
function relayHostMachine<M extends Pick<StudioFleetMachine, "id" | "url">>(
  url: URL,
  excludeId: string,
  machines: ReadonlyArray<M>,
): M | undefined {
  if (!url.port) return undefined;
  return machines.find((other) => {
    if (other.id === excludeId) return false;
    try {
      const otherUrl = new URL(other.url);
      return otherUrl.hostname === url.hostname && !otherUrl.port;
    } catch {
      return false;
    }
  });
}

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Why a saved machine can't be reached, naming the address this window tried
 * in words: its own Tailscale or Persi address, or a relay port
 * on another machine. The fleet card shows the address the main machine's
 * server reached, which can differ from the one saved in this window.
 */
export function fleetConnectionReason(
  reason: string,
  environmentId: string,
  machines: ReadonlyArray<
    Pick<StudioFleetMachine, "id" | "label" | "url" | "connectUrl" | "environmentId">
  >,
): string {
  const machine = machines.find((candidate) => candidate.environmentId === environmentId);
  return readableConnectionReason(reason, (url) => {
    if (machine && url.origin === originOf(machine.connectUrl)) return "its Persi address";
    // A relay port on another machine reads as such even when it is the
    // address the fleet lists for this machine.
    const relay = relayHostMachine(url, machine?.id ?? "", machines);
    if (relay) return `port ${url.port} on ${relay.label}`;
    if (machine && url.origin === originOf(machine.url))
      return url.hostname.toLowerCase().endsWith(".ts.net") ? "its Tailscale address" : null;
    return null;
  });
}

/** Which address answered the last check, in words. */
export function fleetMachineTransport(
  machine: Pick<StudioFleetMachine, "transport">,
): string | null {
  return machine.transport === "connect"
    ? "via Persi"
    : machine.transport === "tailnet"
      ? "via Tailscale"
      : null;
}

/**
 * A machine that answers only through Persi while the token
 * saved for it works only over Tailscale needs a new line from it.
 */
export function fleetMachineNeedsReinvite(
  machine: Pick<StudioFleetMachine, "transport" | "managementBinding">,
): string | null {
  return machine.transport === "connect" && machine.managementBinding === "bearer"
    ? "On that machine, choose Join one of your machines again and add the new line here to use Persi."
    : null;
}

/** The address the last check reached this machine at, and over what. */
export function fleetMachineRoute(
  machine: StudioFleetMachine,
  machines: ReadonlyArray<StudioFleetMachine>,
): ReadonlyArray<string | null> {
  return [fleetMachineAddress(machine, machines), fleetMachineTransport(machine)];
}

/** Status, last seen and route on one line, then what needs attention, each on its own. */
export function fleetMachineStatusLines({
  machine,
  machines,
  current,
  saved,
  own,
  lockMessage,
}: {
  machine: StudioFleetMachine;
  machines: ReadonlyArray<StudioFleetMachine>;
  /** It is the machine this list belongs to. */
  current: boolean;
  saved: boolean;
  /** This browser's own connection to it, when it has one. */
  own: FleetMachineConnection | undefined;
  /** Why team rules refuse this one machine; null when the page already says it for all. */
  lockMessage: string | null;
}): ReactNode {
  const reachable = machine.status === "reachable";
  const status = own
    ? own.text
    : machine.status === "identity-mismatch"
      ? "Address needs attention"
      : reachable
        ? "Reachable"
        : "Unreachable";
  const ok = own ? own.connected : reachable;
  const meta = [
    own?.lastSeen ?? null,
    current ? "This machine" : saved ? "Saved here" : null,
    ...fleetMachineRoute(machine, machines),
  ].filter(Boolean);
  const reinvite = fleetMachineNeedsReinvite(machine);
  return (
    <>
      {/* Short facts that wrap rather than cut off; the reason gets its own line below. */}
      <p className="text-xs break-words text-muted-foreground">
        <span
          aria-hidden
          className={`me-1.5 inline-block size-1.5 rounded-full align-middle ${ok ? "bg-success" : "bg-warning"}`}
        />
        <span className="text-foreground/80">{status}</span>
        {meta.map((part) => ` · ${part}`).join("")}
      </p>
      {reinvite ? <p className="text-xs text-warning-foreground">{reinvite}</p> : null}
      {lockMessage ? <p className="text-xs text-muted-foreground">{lockMessage}</p> : null}
      {own?.reason ? (
        <ConnectionReason
          environmentId={machine.environmentId}
          reason={own.reason}
          tone={own.tone}
          retryable={own.retryable}
        />
      ) : null}
    </>
  );
}

/** The access control for agents here; null for this machine and a server without workers. */
export function fleetMachineWorkers({
  machine,
  lock,
  bare,
  disabled,
  canManage,
  draft,
  onDraftChange,
  onWorkers,
}: {
  machine: StudioFleetMachine;
  lock: TeamRulesLock | null;
  bare: boolean;
  disabled: boolean;
  canManage: boolean;
  draft: WorkerDraft;
  onDraftChange: ((id: string, draft: WorkerDraft) => void) | undefined;
  onWorkers: ((machine: StudioFleetMachine, action: "allow" | "stop") => void) | undefined;
}): ReactNode {
  if (!onWorkers || !onDraftChange || !machine.workers) return null;
  return (
    <TeamRulesInert lock={lock}>
      <FleetWorkersRow
        machine={machine}
        bare={bare}
        disabled={disabled}
        canManage={canManage}
        draft={draft}
        onDraftChange={(next) => onDraftChange(machine.id, next)}
        onAction={(action) => onWorkers(machine, action)}
      />
    </TeamRulesInert>
  );
}

interface FleetMachineRemoval {
  readonly tx: TranslatePhrase;
  readonly machine: StudioFleetMachine;
  readonly busy: boolean;
  /** This machine is being removed now. */
  readonly removing: boolean;
  readonly onRemove: ((machine: StudioFleetMachine) => void) | undefined;
}

interface FleetMachineActions extends FleetMachineRemoval {
  readonly canStop: boolean;
  readonly canRemove: boolean;
  readonly canManageWorkers: boolean;
  readonly onWorkers: ((machine: StudioFleetMachine, action: "allow" | "stop") => void) | undefined;
}

/** Stop workers and Remove machine, as items for a menu. */
export function fleetMachineMenuItems({
  tx,
  machine,
  busy,
  removing,
  canStop,
  canRemove,
  canManageWorkers,
  onWorkers,
  onRemove,
}: FleetMachineActions): ReactNode {
  return (
    <>
      {canStop ? (
        <MenuItem disabled={busy || !canManageWorkers} onClick={() => onWorkers?.(machine, "stop")}>
          {tx("Stop workers")}
        </MenuItem>
      ) : null}
      {canStop ? (
        <p className="max-w-64 px-2 pb-2 text-xs text-muted-foreground">
          {renderRich(
            tx(
              "Coordinators on this machine can no longer start threads on {label}. Workers already running there keep running.",
            ),
            { label: machine.label },
          )}
        </p>
      ) : null}
      {canStop && canRemove ? <MenuSeparator /> : null}
      {canRemove ? (
        <MenuItem variant="destructive" disabled={busy} onClick={() => onRemove?.(machine)}>
          {removing ? tx("Removing…") : tx("Remove machine")}
        </MenuItem>
      ) : null}
    </>
  );
}

/** The menu of those items, with "Removing…" beside it; null when there is nothing to offer. */
export function fleetMachineActions(options: FleetMachineActions): ReactNode {
  const { tx, machine, removing, canStop, canRemove } = options;
  if (!removing && !canStop && !canRemove) return null;
  return (
    <>
      {removing ? (
        <span className="text-xs text-muted-foreground" role="status">
          {tx("Removing…")}
        </span>
      ) : null}
      {canStop || canRemove ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={`More actions for ${machine.label}`}
              />
            }
          >
            <EllipsisIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">{fleetMachineMenuItems(options)}</MenuPopup>
        </Menu>
      ) : null}
    </>
  );
}

/** Says a machine no longer answers, and offers Remove. */
export function fleetMachineGone({
  tx,
  machine,
  busy,
  removing,
  onRemove,
}: FleetMachineRemoval): ReactNode {
  return (
    <p
      role="status"
      className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground"
    >
      <span>
        {tx(
          "No longer answers. If it was wiped or reinstalled, remove it here; a fresh install joins as a new machine.",
        )}
      </span>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={busy}
        onClick={() => onRemove?.(machine)}
      >
        {removing ? tx("Removing…") : tx("Remove")}
      </Button>
    </p>
  );
}

/** Provision, Check readiness and Terminal for a machine this browser is connected to. */
export function fleetMachineTools({
  tx,
  machine,
  ready,
  readinessOpen,
  onReadinessOpenChange,
  terminalOpen,
  onTerminalOpenChange,
}: {
  tx: TranslatePhrase;
  machine: StudioFleetMachine;
  /** Provision and Check readiness are offered too. */
  ready: boolean;
  readinessOpen: boolean;
  onReadinessOpenChange: (open: boolean) => void;
  terminalOpen: boolean;
  onTerminalOpenChange: (open: boolean) => void;
}): ReactNode {
  return (
    <div className="flex flex-wrap items-center gap-1.5 pl-7 empty:hidden">
      {ready ? (
        <>
          <ProvisionMachineButton
            environmentId={machine.environmentId}
            environmentLabel={machine.label}
          />
          <Button
            size="xs"
            variant="outline"
            aria-expanded={readinessOpen}
            onClick={() => onReadinessOpenChange(!readinessOpen)}
          >
            <ListChecksIcon aria-hidden />
            {readinessOpen ? tx("Hide readiness") : tx("Check readiness")}
          </Button>
        </>
      ) : null}
      <MachineTerminalButton
        environmentId={machine.environmentId}
        environmentLabel={machine.label}
        open={terminalOpen}
        onOpenChange={onTerminalOpenChange}
      />
    </div>
  );
}

/** The open terminal and readiness checklist, under the tools. */
export function fleetMachineToolPanels({
  machine,
  terminalOpen,
  onTerminalClose,
  readinessOpen,
}: {
  machine: StudioFleetMachine;
  terminalOpen: boolean;
  onTerminalClose: () => void;
  readinessOpen: boolean;
}): ReactNode {
  return (
    <>
      {terminalOpen ? (
        <div className="ms-7">
          <MachineTerminal
            key={machine.environmentId}
            environmentId={machine.environmentId}
            environmentLabel={machine.label}
            onClose={onTerminalClose}
          />
        </div>
      ) : null}
      {readinessOpen ? (
        <div className="ms-7 rounded-lg border bg-muted/30 px-3 py-2.5">
          <MachineReadinessChecklist
            environmentId={machine.environmentId}
            environmentLabel={machine.label}
          />
        </div>
      ) : null}
    </>
  );
}
