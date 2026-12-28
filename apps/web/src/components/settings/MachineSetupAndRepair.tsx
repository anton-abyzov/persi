import { actionError, beginMachineAction, useMachineAction, workKey } from "./machineAction";
import { useLocale, useTx } from "../../i18n";
import { AuthAccessWriteScope, type EnvironmentId } from "@specweave-studio/contracts";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { addVisibleMachineToStudioFleet } from "../../studio/fleet";
import {
  managementAccess,
  secretAccess,
  workAccessResult,
  type WorkAccessResult,
} from "./machineAccessCopy";
import { useMachineNickname, useMachineNicknames } from "../../studio/machineNickname";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { DetailLine } from "./DetailLine";
import type { FleetMachineRouteView } from "./fleetMachineParts";
import { IncomingWorkerAction } from "./IncomingWorkerSetup";
import { AccountsSummaryLine } from "./MachineAccountsLine";
import { type MachineRowModel, serverReaches } from "./machinesSettings.logic";
import { SettingHelp } from "./SettingHelp";
import type { FleetMachineCardExtras } from "./StudioFleetConnections";

/**
 * What a machine card's Set up and repair fold holds: each direction's setup step,
 * then the tools there, how it was reached and its accounts. The card owns the fold
 * around it, whether it is open and which `data-setup-step` takes the focus.
 */
export function MachineSetupAndRepair({
  row,
  nickname,
  hereLabel,
  workersControl,
  addForAgents,
  allowBack,
  connectBothWays,
  fleet,
  connectLabel,
}: {
  row: MachineRowModel;
  nickname: string;
  /** This machine's name, so each step names its direction. */
  hereLabel: string;
  /** The first Allow for agents here, once this machine's server lists the other one. */
  workersControl: ReactNode;
  addForAgents: ReactNode;
  allowBack: ReactNode;
  connectBothWays: ReactNode;
  /** The fleet's parts for this machine; undefined for one this machine's server does not list. */
  fleet: Partial<FleetMachineCardExtras> | undefined;
  /** What the card's own Connect button reads, when it can be pressed. */
  connectLabel: string | null;
}) {
  const tx = useTx();
  return (
    <>
      {row.workers ? (
        workersControl ? (
          <div className="min-w-0 space-y-1 outline-none" data-setup-step="outgoing" tabIndex={-1}>
            <p className="text-foreground/80">
              {tx("Allow agents on {from} to start work on {to}", {
                from: hereLabel,
                to: nickname,
              })}
            </p>
            {workersControl}
          </div>
        ) : null
      ) : addForAgents ? (
        // Also without a way to add it from here: it says on which machine to allow it.
        <div
          className="min-w-0 outline-none [&>.pl-7]:pl-0"
          data-setup-step="outgoing"
          tabIndex={-1}
        >
          {addForAgents}
        </div>
      ) : null}
      {!allowBack ? null : (
        <div className="min-w-0 outline-none" data-setup-step="incoming" tabIndex={-1}>
          {allowBack}
        </div>
      )}
      {connectBothWays}
      {fleet?.tools ??
        // Connected, but not at an address the list has: its tools wait for that address.
        (fleet?.tools === null && row.seen.state === "connected" ? (
          <p className="text-muted-foreground" data-machine-tools-hidden="">
            {tx(
              "This app reaches {machine} at an address this machine's list does not have, so its tools are hidden.",
              { machine: nickname },
            )}
            {connectLabel
              ? ` ${tx("Choose {action} on this card to add the listed address.", { action: connectLabel })}`
              : null}
          </p>
        ) : null)}
      {fleet?.route ? <RouteLine route={fleet.route} here={hereLabel} /> : null}
      <AccountsSummaryLine
        accounts={row.accounts}
        environmentId={row.environmentId}
        machineLabel={nickname}
      />
    </>
  );
}

const ROUTE_LABELS: Readonly<Record<FleetMachineRouteView["via"], string>> = {
  connect: "Reached through Persi",
  tailnet: "Reached through Tailscale",
  unknown: "Reached at",
  none: "Last address",
};

/** How this machine's server last reached the other one, with its address to copy. */
function RouteLine({ route, here }: { route: FleetMachineRouteView; here: string }) {
  const tx = useTx();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({ target: "address" });
  const label = tx(ROUTE_LABELS[route.via]);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-machine-route={route.via}>
      <span className="flex items-center gap-1 text-foreground/80 sm:min-w-44">
        {label}
        <SettingHelp label={label}>
          {tx("The address {here}'s server has for it. This window may use another.", {
            here,
          })}
        </SettingHelp>
      </span>
      {route.relay ? (
        <span className="min-w-0 break-words text-muted-foreground">
          {tx("Through {machine}, port {port}", route.relay)}
        </span>
      ) : (
        <span className="min-w-0 font-mono break-all text-muted-foreground select-all">
          {route.host}
        </span>
      )}
      <Button
        size="xs"
        variant="outline"
        aria-label={tx("Copy address {host}", { host: route.host })}
        onClick={() => copyToClipboard(route.host, undefined)}
      >
        {isCopied ? tx("Copied") : tx("Copy")}
      </Button>
    </div>
  );
}

/**
 * The other direction of a pair: that machine is connected but may not run
 * work here. When this machine lists it, this machine's server asks it to add
 * and allow this one; otherwise the existing incoming setup does both there,
 * after the same confirmation. Once the grants refresh, the card shows the
 * grant instead.
 */
export function AllowBack({
  row,
  primaryEnvironmentId,
  onGranted,
}: {
  row: MachineRowModel;
  primaryEnvironmentId: EnvironmentId;
  onGranted: () => void;
}) {
  const tx = useTx();
  const name = useMachineNicknames();
  const { environments } = useEnvironments();
  const hereLabel = name(
    primaryEnvironmentId,
    environments.find((environment) => environment.environmentId === primaryEnvironmentId)?.label ??
      "this machine",
  );
  const coordinatorLabel = name(row.environmentId, row.label);
  const locale = useLocale();
  // The step's own text sits inside Set up and repair; the toast answers the press wherever it was made.
  const granted = (grant: WorkAccessResult) => {
    toastManager.add({
      type: "success",
      ...workAccessResult(coordinatorLabel, hereLabel, grant, locale, tx),
    });
    onGranted();
  };
  const failed = (message: string) =>
    toastManager.add({
      type: "error",
      title: tx("Could not allow {machine}", { machine: coordinatorLabel }),
      description: message,
    });
  // The card's row already says this direction is not set up; this is its setup.
  return (
    <div className="min-w-0 space-y-1" data-slot="allow-back">
      <p className="text-foreground/80">
        {tx("Allow agents on {from} to start work on {to}", {
          from: coordinatorLabel,
          to: hereLabel,
        })}
      </p>
      <IncomingWorkerAction
        here={primaryEnvironmentId}
        coordinator={row.environmentId}
        previous={row.workHere?.grant}
        hereLabel={hereLabel}
        coordinatorLabel={coordinatorLabel}
        connected={row.seen.state === "connected"}
        coordinatorFleetId={row.fleetMachine?.id}
        serverReaches={serverReaches(row.fleetMachine)}
        accountJoin={
          environments.find((environment) => environment.environmentId === row.environmentId)
            ?.serverConfig?.environment.capabilities.fleetAccountJoinWorkers === true
        }
        actionLabel={tx("Allow {coordinatorLabel}", { coordinatorLabel })}
        onGranted={granted}
        onFailed={failed}
      />
    </div>
  );
}

/**
 * This app already reaches both machines, so it carries the invitation line
 * between them: no ID to copy and nothing to paste. The line stays inside
 * the call. Allowing workers is still the person's separate choice.
 */
export function AddForAgents({
  row,
  primaryEnvironmentId,
}: {
  row: MachineRowModel;
  primaryEnvironmentId: EnvironmentId;
}) {
  const tx = useTx();
  const allowed = useAddForAgentsAllowed(row.environmentId, primaryEnvironmentId);
  const nickname = useMachineNickname(row.environmentId, row.label);
  const { environments } = useEnvironments();
  const hereLabel = useMachineNickname(
    primaryEnvironmentId,
    environments.find((entry) => entry.environmentId === primaryEnvironmentId)?.label ??
      "this machine",
  );
  const key = workKey(primaryEnvironmentId, row.environmentId);
  const adding = !!useMachineAction(key);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    if (adding || added) return;
    const operation = beginMachineAction(key, "add");
    if (!operation) return;
    try {
      // Fail closed: no mounted confirm host means no grant.
      const confirmed = await requestConfirmDialog(
        [
          tx("Let {from} manage {to}?", { from: hereLabel, to: nickname }),
          managementAccess(hereLabel, nickname, tx),
          tx("Agent access is unchanged."),
          secretAccess(tx),
        ].join("\n"),
      );
      if (confirmed !== true) return;
      setError(null);
      operation.watch((message) => {
        setError(message);
        toastManager.add({ type: "error", title: nickname, description: message });
      });
      await addVisibleMachineToStudioFleet(primaryEnvironmentId, row.environmentId, row.label);
      setError(null);
      setAdded(true);
      toastManager.add({
        type: "success",
        title: tx("{from} can manage {to}. Agent access is unchanged.", {
          from: hereLabel,
          to: nickname,
        }),
      });
    } catch (failure) {
      const message = actionError(failure);
      setError(message);
      toastManager.add({ type: "error", title: nickname, description: message });
    } finally {
      operation.finish();
    }
  }

  return (
    <AddForAgentsView
      machineLabel={nickname}
      hereLabel={hereLabel}
      allowed={allowed}
      adding={adding}
      added={added}
      error={error}
      onAdd={() => void add()}
    />
  );
}

/**
 * Whether this app can add `machine` to this machine's server from here: the desktop app,
 * with full access to both. The card's Set up… and Add for agents read the same answer.
 */
export function useAddForAgentsAllowed(
  machine: EnvironmentId,
  primary?: EnvironmentId | null,
): boolean {
  const fallback = usePrimaryEnvironmentId();
  const here = primary === undefined ? fallback : primary;
  const manageThere = useEnvironmentScope(machine, AuthAccessWriteScope);
  const manageHere = useEnvironmentScope(here, AuthAccessWriteScope);
  return isElectron && here !== null && manageThere && manageHere;
}

export function AddForAgentsView({
  machineLabel,
  hereLabel = "this machine",
  allowed,
  adding,
  added = false,
  error,
  onAdd,
}: {
  machineLabel: string;
  /** This machine's name, so the line names its direction. */
  hereLabel?: string;
  /** The desktop app holding full access to both machines; a browser tab is refused. */
  allowed: boolean;
  adding: boolean;
  added?: boolean;
  error: string | null;
  onAdd: () => void;
}) {
  const tx = useTx();
  return (
    <DetailLine
      label={tx("Allow agents on {from} to start work on {to}", {
        from: hereLabel,
        to: machineLabel,
      })}
      help="Seeing a machine in this app does not tell this machine's server about it. Adding it gives the server its own key to that machine for a year, which can manage its access, updates and skills, with this window closed. Agents still cannot start work until you allow workers."
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          {added
            ? tx("{from} can manage {to}. Agent access is unchanged.", {
                from: hereLabel,
                to: machineLabel,
              })
            : allowed
              ? tx(
                  "Add lets {hereLabel} manage {machineLabel}. Allow separately lets its agents start work there.",
                  { machineLabel, hereLabel },
                )
              : tx(
                  "On {machineLabel}, open Settings > Machines and choose Allow… on {hereLabel}'s card.",
                  { machineLabel, hereLabel },
                )}
        </p>
        {allowed && !added ? (
          <Button
            className="shrink-0 self-start sm:self-auto"
            size="xs"
            variant="outline"
            disabled={adding}
            data-setup-action=""
            onClick={onAdd}
          >
            {adding ? tx("Adding…") : tx("Add {machineLabel}", { machineLabel })}
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </DetailLine>
  );
}
