import { actionError, appKey, beginMachineAction, requestAccountConnection } from "./machineAction";
import { toastManager } from "../ui/toast";
import { useTx } from "../../i18n";
import { CommandLineCard } from "./CommandLineCard";
import { ConnectionsSettings } from "./ConnectionsSettings";
import type { FleetMachineCardExtras } from "./StudioFleetConnections";
import { MachineRemoteControl } from "./MachineRemoteControl";
import { MachineScreenReadiness } from "../screenShare/MachineScreenReadiness";
import { ScreenShareSettings } from "../screenShare/ScreenShareSettings";
import { ViewScreenButton } from "../screenShare/ViewScreenButton";
import type { EnvironmentId } from "@specweave-studio/contracts";
import type { StudioFleetMachine } from "@specweave-studio/contracts/studioFleet";
import { type ReactNode, useMemo, useState } from "react";

import { isThisMachineTarget } from "../../connection/desktopLocal";
import { machineStatus } from "../../lib/machineStatus";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useEnvironments, useRelayEnvironmentDiscovery } from "../../state/environments";
import { useMachineWorkGrants } from "../../studio/fleet";
import { fleetMachineHasTailnetAddress } from "../../studio/fleetAutoConnect";
import { useAccountAutoConnectStates } from "../../studio/grantedAccountMachines";
import { useMachineNicknames } from "../../studio/machineNickname";
import { useHostLimitBlocks } from "../studio/shell/HostLimits";
import {
  buildMachineRows,
  type MachineRowModel,
  onSamePersiAccount,
  withAccountConnectState,
} from "./machinesSettings.logic";
import { withReadableGrantLabels } from "./machineWorkGrants.logic";
import { AccountJoinCard } from "./AccountJoinCard";
import {
  AddProjectToMachine,
  AddProjectToMachineDialog,
  type AddProjectTarget,
} from "./AddProjectToMachine";
import { RemoteWaitingDevices } from "../devices/ConnectDeviceHosts";
import { ConnectDevicesSection } from "./ConnectDevicesSection";
import { MachineSetupState, MachineSummary, type MachineSetup } from "./MachineSummary";
import { MachineRow } from "./MachineRow";
import { AddForAgents, AllowBack } from "./MachineSetupAndRepair";
import { MachineWorkGrants } from "./MachineWorkGrants";
import { ConnectBothWays } from "./ConnectBothWays";
import { useWorkGrantChanges } from "./MachineCardDirections";
import { AwayAccessRequestsAll } from "../away/AwayAccessRequests";
import { HandoffModeSettings } from "./HandoffModeSettings";
import { useGrantExpiryRefresh } from "./useGrantExpiryRefresh";
import { WaitingJoinCodes } from "./WaitingJoinCodes";
import { isPhoneConnectShown, PhoneConnectSettings } from "./PhoneConnectSettings";
import { scrollToSettingsTarget, SettingsPageContainer } from "./settingsLayout";
import { ThisMachineAdvanced } from "./ThisMachineAdvanced";
import { ThisMachineReadiness } from "./ThisMachineReadiness";
import { usePrimaryFleet } from "./usePrimaryFleet";
import { useReplacedMachineRecords } from "./useReplacedMachineRecords";
import { CloudEnvironmentsSection } from "./CloudEnvironmentsSection";

export type { MachineRowModel } from "./machinesSettings.logic";
export { ConnectBothWaysView, type CreatedLink } from "./ConnectBothWays";

/**
 * Settings > Machines, in one order: this machine and its one next step, your
 * phone, the other machines, who may run work here, then everything most
 * people never change, folded.
 */
export function MachinesSettingsPanel() {
  const tx = useTx();
  const fleet = usePrimaryFleet();
  const rawGrants = useMachineWorkGrants(fleet.primaryEnvironmentId);
  const { environments } = useEnvironments();
  const machineName = useMachineNicknames();
  // A coordinator the server cannot name gets a name this app knows, else a short id.
  const labeledSnapshot = useMemo(
    () =>
      withReadableGrantLabels(rawGrants.snapshot, (id) =>
        machineName(id, environments.find((entry) => entry.environmentId === id)?.label),
      ),
    [rawGrants.snapshot, environments, machineName],
  );
  const grants = { ...rawGrants, snapshot: labeledSnapshot };
  useGrantExpiryRefresh(rawGrants.snapshot, rawGrants.refresh);
  const hereLabel = fleet.primaryEnvironmentId
    ? machineName(
        fleet.primaryEnvironmentId,
        environments.find((entry) => entry.environmentId === fleet.primaryEnvironmentId)?.label ??
          "this machine",
      )
    : "this machine";
  const grantChanges = useWorkGrantChanges(fleet.primaryEnvironmentId, grants, hereLabel);
  const projects = useProjects();
  const configs = useServerConfigs();
  // Read once: the page shows sign-ins, not countdowns, so it never ticks.
  const [now] = useState(Date.now);
  const hostBlocks = useHostLimitBlocks(null, now);
  const [pending, setPending] = useState<EnvironmentId | null>(null);
  // The add dialog is the page's, not a card's: a card can leave the list while a clone runs.
  const [addingProject, setAddingProject] = useState<AddProjectTarget | null>(null);
  const [error, setError] = useState<string | null>(null);

  const accountStates = useAccountAutoConnectStates();
  const discovery = useRelayEnvironmentDiscovery();
  const accountMachines = discovery.environments;
  // Every read of the account starts from an empty list. Until it answers, the last one
  // stands, so a pairing link does not come and go on the cards with each read.
  const [lastListed, setLastListed] = useState(accountMachines);
  const listAnswered = accountMachines.size > 0 || !discovery.refreshing;
  if (listAnswered && lastListed !== accountMachines) setLastListed(accountMachines);
  const listedMachines = listAnswered ? accountMachines : lastListed;
  const replaced = useReplacedMachineRecords(fleet.snapshot, fleet.primaryEnvironmentId);
  const builtRows = useMemo(
    () =>
      buildMachineRows({
        environments: environments.map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
          phase: environment.connection?.phase ?? "disconnected",
          statusText: environment.connection
            ? machineStatus(environment.connection, true, isThisMachineTarget(environment.entry))
                .text
            : "Not connected",
          teamRules: environment.serverConfig?.teamRules,
          configKnown: environment.serverConfig != null,
        })),
        primaryEnvironmentId: fleet.primaryEnvironmentId,
        fleet: fleet.snapshot,
        savedOrigins: fleet.savedOrigins,
        canPair: fleet.canPair,
        projects,
        hostBlocks,
        workGrants: grants.snapshot,
        scratchRootFor: (id) => configs.get(id)?.scratchWorkspaceRoot,
        displayName: machineName,
        replaced,
      }),
    [environments, fleet, hostBlocks, projects, grants.snapshot, configs, machineName, replaced],
  );
  const savedIds = useMemo(
    () => new Set<string>(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  // Connect-only machines that allowed this one are saved over Connect, not paired.
  const rows = useMemo(
    () =>
      builtRows.map((row) =>
        withAccountConnectState(
          row,
          accountStates.get(row.environmentId),
          // Also while the account list is read again and is empty for a moment.
          accountMachines.has(row.environmentId) || accountStates.has(row.environmentId),
          savedIds.has(row.environmentId),
        ),
      ),
    [accountMachines, accountStates, builtRows, savedIds],
  );

  async function connect(machine: StudioFleetMachine) {
    if (pending) return;
    const operation = beginMachineAction(appKey(machine.environmentId), "open");
    if (!operation) return;
    const name = machineName(machine.environmentId, machine.label);
    const report = (message: string) => {
      setError(message);
      toastManager.add({ type: "error", title: name, description: message });
    };
    setPending(machine.environmentId);
    setError(null);
    operation.watch(report);
    try {
      // A Connect-only machine of this account is saved over Connect, not paired.
      if (
        !fleetMachineHasTailnetAddress(machine) &&
        // A saved machine's Connect updates its address through the pairing below.
        !savedIds.has(machine.environmentId) &&
        (accountMachines.has(machine.environmentId) || accountStates.has(machine.environmentId))
      ) {
        setError(null);
        // Signed out of Connect, nothing saves it: the pairing below is tried.
        const opening = requestAccountConnection(machine.environmentId);
        if (opening) {
          await opening;
          setError(null);
          return;
        }
      }
      await fleet.connect(machine);
      setError(null);
      toastManager.add({
        type: "success",
        title: tx("This app can open {machine}’s projects.", { machine: name }),
        description: tx("Agent access is unchanged."),
      });
    } catch (failure) {
      report(actionError(failure));
    } finally {
      operation.finish();
      setPending(null);
    }
  }

  const renderRow = (
    row: MachineRowModel,
    workersControl?: ReactNode,
    card?: FleetMachineCardExtras,
    bare = false,
  ) => (
    <MachineRow
      key={row.environmentId}
      row={row}
      bare={bare}
      hereLabel={hereLabel}
      primaryEnvironmentId={fleet.primaryEnvironmentId}
      asks={grantChanges.canManage ? fleet.snapshot?.workerAsks : undefined}
      grantChanges={grantChanges}
      incomingKnown={grants.snapshot != null && !grants.failed}
      outgoingKnown={
        !fleet.failed && fleet.snapshot != null && (!row.fleetMachine || !!row.workers)
      }
      durations={grants.snapshot?.durations === true}
      workersControl={workersControl}
      fleet={card}
      pending={pending}
      onConnect={(machine) => void connect(machine)}
      remoteControl={
        row.seen.state === "this-machine" ? null : (
          <>
            <MachineRemoteControl
              environmentId={row.environmentId}
              name={machineName(row.environmentId, row.label)}
            />
            <ViewScreenButton
              environmentId={row.environmentId}
              name={machineName(row.environmentId, row.label)}
            />
          </>
        )
      }
      screenReadiness={
        row.seen.state === "this-machine" ? null : (
          <MachineScreenReadiness
            environmentId={row.environmentId}
            name={machineName(row.environmentId, row.label)}
          />
        )
      }
      addForAgents={
        row.canAddForAgents && fleet.primaryEnvironmentId ? (
          <AddForAgents row={row} primaryEnvironmentId={fleet.primaryEnvironmentId} />
        ) : null
      }
      connectBothWays={
        // On one Persi account each app saves the other machine by itself.
        row.connectBothWays &&
        fleet.primaryEnvironmentId &&
        !onSamePersiAccount(listedMachines, fleet.primaryEnvironmentId, row.environmentId) ? (
          <ConnectBothWays
            hereLabel={hereLabel}
            row={row}
            primaryEnvironmentId={fleet.primaryEnvironmentId}
          />
        ) : null
      }
      allowBack={
        row.canAllowBack && !grants.failed && !grants.loading && fleet.primaryEnvironmentId ? (
          <AllowBack
            row={row}
            primaryEnvironmentId={fleet.primaryEnvironmentId}
            onGranted={grants.refresh}
          />
        ) : null
      }
      addProject={
        row.seen.state === "connected" && row.projects.own.length === 0 ? (
          <AddProjectToMachine
            environmentId={row.environmentId}
            name={machineName(row.environmentId, row.label)}
            onChoose={setAddingProject}
          />
        ) : null
      }
    />
  );
  const workGrants = fleet.primaryEnvironmentId ? (
    <MachineWorkGrants here={fleet.primaryEnvironmentId} grants={grants} changes={grantChanges} />
  ) : null;
  // One card allows a machine of this Persi Connect account. It reads the grants itself.
  const joinCard = fleet.primaryEnvironmentId ? (
    <AccountJoinCard
      environmentId={fleet.primaryEnvironmentId}
      onShowConnectSwitch={() => scrollToSettingsTarget("connections-environment")}
    />
  ) : null;
  // This machine's own card holds what the summary does not: its projects and accounts.
  const hereRow = rows.find((row) => row.seen.state === "this-machine") ?? null;
  const page = (setup: MachineSetup | null) => (
    <>
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <WaitingJoinCodes />
      {setup && fleet.primaryEnvironmentId ? (
        <MachineSummary
          environmentId={fleet.primaryEnvironmentId}
          rows={rows}
          setup={setup}
          hardware={fleet.snapshot?.localHardware}
          load={fleet.snapshot?.localLoad}
        />
      ) : null}
      <ConnectionsSettings
        additionalMachines={rows
          .filter(
            (row) =>
              row !== hereRow &&
              !fleet.snapshot?.machines.some(
                (machine) => machine.environmentId === row.environmentId,
              ),
          )
          .map((row) => renderRow(row))}
        renderMachine={(environmentId, controls, workersControl, card) => {
          const row = rows.find((item) => item.environmentId === environmentId);
          // This machine has its own fold above; the list holds the others.
          if (row && row === hereRow) return null;
          return row ? renderRow(row, workersControl, card) : controls;
        }}
        renderLayout={(parts) => (
          <>
            <MachinesGroupHeading>{tx("This machine")}</MachinesGroupHeading>
            {fleet.primaryEnvironmentId ? (
              <>
                <ConnectDevicesSection environmentId={fleet.primaryEnvironmentId} />
                <ScreenShareSettings
                  machine={machineName(
                    fleet.primaryEnvironmentId,
                    environments.find(
                      (environment) => environment.environmentId === fleet.primaryEnvironmentId,
                    )?.label,
                  )}
                  // A machine this window knows nothing about yet is not "here".
                  otherMachine={
                    !isThisMachineTarget(
                      environments.find(
                        (environment) => environment.environmentId === fleet.primaryEnvironmentId,
                      )?.entry,
                    )
                  }
                />
              </>
            ) : null}
            {hereRow ? (
              <details
                data-machine-here-details
                className="rounded-xl border border-border/60 text-sm"
              >
                <summary className="cursor-pointer rounded-xl px-4 py-2.5 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
                  <span className="ml-2">{tx("Projects and accounts on this machine")}</span>
                </summary>
                <ul className="border-t border-border/50">
                  {renderRow(hereRow, undefined, undefined, true)}
                </ul>
              </details>
            ) : null}
            {fleet.primaryEnvironmentId ? (
              <ThisMachineReadiness
                key={fleet.primaryEnvironmentId}
                environmentId={fleet.primaryEnvironmentId}
                environmentLabel={hereLabel}
                connection={
                  environments.find(
                    (environment) => environment.environmentId === fleet.primaryEnvironmentId,
                  )?.connection
                }
              />
            ) : null}
            {isPhoneConnectShown() ? (
              <PhoneConnectSettings setup={setup ?? undefined} pairRow={parts.pairPhone} />
            ) : (
              parts.pairPhone
            )}
            <MachinesGroupHeading>{tx("Across machines")}</MachinesGroupHeading>
            <RemoteWaitingDevices />
            {parts.otherMachines}
            {joinCard}
            <AwayAccessRequestsAll />
            {workGrants}
            {fleet.primaryEnvironmentId ? (
              <HandoffModeSettings environmentId={fleet.primaryEnvironmentId} />
            ) : null}
            {parts.routing}
            <CloudEnvironmentsSection />
            <MachinesGroupHeading>{tx("Advanced")}</MachinesGroupHeading>
            <CommandLineCard />
            <ThisMachineAdvanced>
              {parts.thisMachine}
              {parts.savedConnections}
            </ThisMachineAdvanced>
          </>
        )}
      />
      <AddProjectToMachineDialog target={addingProject} onClose={() => setAddingProject(null)} />
    </>
  );
  // The page container is the scroll area: without it Settings > Machines cannot scroll.
  return (
    <SettingsPageContainer width="wide">
      {fleet.primaryEnvironmentId ? (
        <MachineSetupState environmentId={fleet.primaryEnvironmentId}>{page}</MachineSetupState>
      ) : (
        page(null)
      )}
    </SettingsPageContainer>
  );
}

/** A quiet heading over a group of Machines sections: This machine, Across machines, Advanced. */
function MachinesGroupHeading({ children }: { children: ReactNode }) {
  return (
    <h2 className="-mb-1 px-1 pt-2 text-xs font-medium text-muted-foreground uppercase tracking-wide first:pt-0">
      {children}
    </h2>
  );
}
