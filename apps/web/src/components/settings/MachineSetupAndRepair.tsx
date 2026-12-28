import { useLocale, useTx } from "../../i18n";
import { AuthAccessWriteScope, type EnvironmentId } from "@specweave-studio/contracts";
import type { StudioFleetWorkerAccess } from "@specweave-studio/contracts/studioFleet";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { addVisibleMachineToStudioFleet } from "../../studio/fleet";
import { accessLabel } from "../../studio/fleetWorkers";
import { useMachineNickname, useMachineNicknames } from "../../studio/machineNickname";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { DetailLine } from "./DetailLine";
import { IncomingWorkerAction } from "./IncomingWorkerSetup";
import { AccountsLine } from "./MachineAccountsLine";
import type { MachineRowModel } from "./machinesSettings.logic";
import { SettingHelp } from "./SettingHelp";

/**
 * What a machine card's Connection details panel holds: each direction's setup
 * step, the fleet controls and the accounts. The card owns the panel around it,
 * whether it is open and which `data-setup-step` takes the focus.
 */
export function MachineSetupAndRepair({
  row,
  nickname,
  hereLabel,
  workersControl,
  addForAgents,
  allowBack,
  connectBothWays,
  details,
  actions,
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
  /** The fleet's own controls for this machine. */
  details: ReactNode;
  /** Stop workers and Remove machine, in their own menu. */
  actions: ReactNode;
}) {
  const tx = useTx();
  return (
    <>
      <p className="flex items-center gap-1 font-medium text-foreground/80">
        {tx("Connection details")}
        <SettingHelp label={tx("Connection details")}>
          {tx(
            "{there} can start work on {here}: agents on {there} may start threads in {here}'s projects. Stop refuses new work at once; threads it already runs stop 2 minutes later. {here} can start work on {there}: agents on {here} may start threads there, up to the access picked on that line. You can pick it on either machine.",
            { there: nickname, here: hereLabel },
          )}
        </SettingHelp>
      </p>
      {row.workers ? (
        workersControl ? (
          <div className="min-w-0 space-y-1 outline-none" data-setup-step="outgoing" tabIndex={-1}>
            <p className="text-foreground/80">
              {tx("Most access for agents from {hereLabel}", { hereLabel })}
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
      {details}
      {actions ? <div className="flex flex-wrap items-center gap-1">{actions}</div> : null}
      <AccountsLine accounts={row.accounts} />
    </>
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
  // The step's own text sits inside Connection details; the toast answers the press wherever it was made.
  const granted = (grant: {
    access: StudioFleetWorkerAccess;
    expiresAt: string | null;
    renewable: boolean;
  }) => {
    const lasts = grant.renewable
      ? tx("renews by itself")
      : grant.expiresAt
        ? tx("until {date}", {
            date: new Date(grant.expiresAt).toLocaleDateString(locale, {
              month: "long",
              day: "numeric",
              year: "numeric",
            }),
          })
        : null;
    const access = tx(accessLabel(grant.access));
    toastManager.add({
      type: "success",
      title: tx("{from} can now start work on {to}", { from: coordinatorLabel, to: hereLabel }),
      description: lasts ? `${access} · ${lasts}` : access,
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
        {tx("Let {thereLabel} start work here", { thereLabel: coordinatorLabel })}
      </p>
      <IncomingWorkerAction
        here={primaryEnvironmentId}
        coordinator={row.environmentId}
        hereLabel={hereLabel}
        coordinatorLabel={coordinatorLabel}
        connected={row.seen.state === "connected"}
        coordinatorFleetId={row.fleetMachine?.id}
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
  const allowed = useAddForAgentsAllowed(row.environmentId, primaryEnvironmentId);
  const nickname = useMachineNickname(row.environmentId, row.label);
  const { environments } = useEnvironments();
  const hereLabel = useMachineNickname(
    primaryEnvironmentId,
    environments.find((entry) => entry.environmentId === primaryEnvironmentId)?.label ??
      "this machine",
  );
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    if (adding || added) return;
    // Fail closed: no mounted confirm host means no grant.
    const confirmed = await requestConfirmDialog(
      `Let this machine manage ${nickname}?\nThis machine's server gets a key to ${nickname} for a year, which can manage its access, updates and skills. Agents still cannot start work there until you allow workers.`,
    );
    if (confirmed !== true) return;
    setAdding(true);
    setError(null);
    try {
      await addVisibleMachineToStudioFleet(primaryEnvironmentId, row.environmentId, row.label);
      setAdded(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not add this machine.");
    } finally {
      setAdding(false);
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
      label={tx("Agents on {hereLabel} can start work on {thereLabel}", {
        hereLabel,
        thereLabel: machineLabel,
      })}
      help="Seeing a machine in this app does not tell this machine's server about it. Adding it gives the server its own key to that machine for a year, which can manage its access, updates and skills, with this window closed. Agents still cannot start work until you allow workers."
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          {added ? (
            <>
              {tx("Added {machineLabel}. Choose Allow on this line after Refresh.", {
                machineLabel,
              })}
            </>
          ) : allowed ? (
            tx(
              "Not set up yet. Step 1: add {machineLabel} so {hereLabel}'s server can reach it. Step 2: Allow.",
              { machineLabel, hereLabel },
            )
          ) : (
            tx(
              "Only {machineLabel} can allow this. On {machineLabel}, open Settings > Machines and find {hereLabel}'s card: if it offers Connect, connect first, then choose Allow… there.",
              { machineLabel, hereLabel },
            )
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
