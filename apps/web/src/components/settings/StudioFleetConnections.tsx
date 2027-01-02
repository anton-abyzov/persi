import { renderRich } from "../../i18n/rich";
import { managementPrompt, workAccessResult } from "./machineAccessCopy";
import { toastManager } from "../ui/toast";
import { txNow, useTx, useLocale } from "../../i18n";
import { hasRelayRoute } from "@specweave-studio/client-runtime/connection";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { CheckIcon, LaptopIcon, RefreshCwIcon } from "lucide-react";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  type ServerAuthPolicy,
} from "@specweave-studio/contracts";
import type {
  StudioFleetMachine,
  StudioFleetSnapshot,
  StudioFleetWorkers,
} from "@specweave-studio/contracts/studioFleet";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  addStudioFleetMachine,
  allowStudioFleetWorkers,
  pairStudioFleet,
  readStudioFleetSnapshot,
  removeStudioFleetMachine,
  stopStudioFleetWorkers,
  useFleetRemoveSupported,
  useStudioFleet,
} from "../../studio/fleet";
import {
  fleetInviteCommand,
  fleetRemoveNotice,
  sentSecretsWarning,
  fleetWorkersView,
  fleetWorkersAllowFailure,
} from "../../studio/fleetWorkers";
import {
  fleetMachineSaved,
  rejectedSavedEnvironments,
  savedRouteOrigins,
  setFleetEnvironmentSkipped,
} from "../../studio/fleetAutoConnect";
import { useEnvironments } from "../../state/environments";
import { environmentCatalog } from "~/connection/catalog";
import { noteMachineRemoved } from "../../studio/knownMachines";
import { machineLastSeenAt, useMachineLastSeenVersion } from "../../lib/machineLastSeen";
import { isThisMachineCatchingUp, lastSeenLabel, machineStatus } from "../../lib/machineStatus";
import { isThisMachineTarget } from "../../connection/desktopLocal";
import { useClientSettings, useUpdateClientSettings } from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { connectPairing } from "../../connection/onboarding";
import { machineHandoff } from "../../studio/machineHandoff";
import { requestConfirmDialog } from "../../confirmDialog";
import { unreachableMachines } from "../../cloud/connectRoutePlan";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { machineColorProps, useMachineIdentities } from "../../studio/machineIdentity";
import { useMachineNicknames } from "../../studio/machineNickname";
import { MachineColorButton } from "./MachineColor";
import { ConnectDeregisterHint, fleetRemoveConnectNote } from "./ConnectDeregisterHint";
import { ConnectReachBanner } from "./ConnectReachBanner";
import { useRejoinedMachine, useReplacedMachineRecords } from "./useReplacedMachineRecords";
import { FleetInviteArea, fleetInviteManagedMachines } from "./FleetInvite";
import {
  DEFAULT_WORKER_DRAFT,
  type FleetMachineConnection,
  fleetConnectionReason,
  fleetMachineActions,
  fleetMachineGone,
  fleetMachineMenuItems,
  fleetMachineNotices,
  fleetMachineOutgoing,
  fleetMachineRepairTools,
  type FleetMachineRouteView,
  fleetMachineRouteView,
  fleetMachineStatusLines,
  fleetMachineToolPanels,
  fleetMachineTools,
  fleetMachineWorkers,
  fleetWorkerDraft,
  type WorkerDraft,
} from "./fleetMachineParts";
import type { OutgoingAccessLine } from "./MachineCardDirections";
import { draftsAfterAnswer, workersAllowed } from "./machineDirections.logic";
import {
  ADD_DEVICE_WITH_CODE_ROW_ID,
  AddDeviceWithCodeRow,
  useCanAddDeviceWithCode,
} from "./AddDeviceWithCodeRow";
import { OtherAccountJoinFold } from "./OtherAccountJoinFold";
import { useCloseMachineTerminal } from "./MachineTerminal";
import { SettingsRow, SettingsSection, TeamRulesLabel } from "./settingsLayout";
import { TeamRulesInert, TeamRulesLockNote } from "./TeamRulesLock";
import type { TeamRulesSummary } from "@specweave-studio/contracts";
import { teamRulesMachineLinkLock, teamRulesMachineLock } from "../../teamRules/teamRulesView";
import { searchableSetting } from "./settingsSearch";
import { Button } from "../ui/button";
import { fleetMachineHasTailnetAddress } from "../../studio/fleetAutoConnect";
import {
  actionError,
  appKey,
  beginMachineAction,
  requestAccountConnection,
  useMachineActions,
  workKey,
  noteMachineActionDone,
} from "./machineAction";
import { extendRefusal } from "./extendAccess.logic";

/** A listener's bind address does not describe Tailscale Serve or an SSH tunnel. */
export function StudioListenerRow({
  policy,
  desktop,
}: {
  policy: ServerAuthPolicy | null;
  desktop: boolean;
}) {
  return (
    <SettingsRow
      title="Server listener"
      description={
        desktop
          ? "Network settings are managed where this server runs."
          : policy === "loopback-browser"
            ? "Bound to this machine. Private HTTPS and SSH tunnels can still provide remote access."
            : policy === "remote-reachable"
              ? "Remote connections are enabled. Pairing is required for access."
              : "Check the server launch settings for its listener address."
      }
    />
  );
}
const NO_REJECTED_ENVIRONMENTS: ReadonlyArray<string> = [];
const NO_MACHINE_STATUSES: Readonly<Record<string, FleetMachineConnection>> = {};

export interface FleetInventoryComposition {
  /**
   * Draws a machine's card from its parts in `card`. `controls` is the standalone card,
   * for a machine the page has no row for. `workers` is that machine's first Allow
   * workers step, null once it is allowed: from then on `card.outgoing` is
   * the access level for the card's outgoing line.
   */
  renderMachine?: (
    environmentId: EnvironmentId,
    controls: ReactNode,
    workers: ReactNode,
    card?: FleetMachineCardExtras,
  ) => ReactNode;
  additionalMachines?: ReactNode;
}

/** The pieces a composed machine card places itself. */
export interface FleetMachineCardExtras {
  /** The access level for the card's outgoing line; null until that machine allows it. */
  readonly outgoing: OutgoingAccessLine | null;
  /** Stop workers and Remove machine for the card's one menu; null when neither is offered. */
  readonly menuItems: ((here: string) => ReactNode) | null;
  /** The machine is being removed now. */
  readonly removing: boolean;
  /** "last seen 2h ago", while this app is not connected to it. */
  readonly lastSeen: string | null;
  /** Why it is not connected, with Retry, and a needed new join line; null when neither applies. */
  readonly notices: ReactNode;
  /** Another machine answers at its address, and no connection of this app says otherwise. */
  readonly addressAttention: boolean;
  /** Why team rules refuse this one machine; null when the page already says it for all. */
  readonly lockMessage: string | null;
  /** Connect, Approve again, or why pairing is not offered; null for a machine saved here. */
  readonly connect: FleetMachineConnect | null;
  /** Check readiness, Install tools and Terminal with what they opened; null when unavailable. */
  readonly tools: ReactNode;
  /** How this machine's server last reached it. */
  readonly route: FleetMachineRouteView;
  /** Says the machine no longer answers and offers Remove; null while it answers. */
  readonly gone: ReactNode;
}

export interface FleetMachineConnect {
  /** What its button does; null when `node` only says why there is none. */
  readonly action: "connect" | "approve-again" | null;
  readonly enabled: boolean;
  readonly node: ReactNode;
}

/** A Connect-only machine this account's list does not show (yet). */
export const CONNECT_ONLY_NOT_LISTED =
  "This machine is reached over Persi only, and this app's Connect account does not list it yet. Sign in to Persi here with the same account, wait a moment, then press Connect again.";
interface Props extends FleetInventoryComposition {
  environmentId: EnvironmentId;
  savedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}
export function StudioFleetConnections({
  environmentId,
  savedEnvironmentIds,
  renderMachine,
  additionalMachines,
}: Props) {
  const { snapshot: rawSnapshot, loading, failed, refresh } = useStudioFleet(environmentId);
  const locale = useLocale();
  const nickname = useMachineNicknames();
  // What a change from a card's outgoing line was answered with, by machine id, until the list
  // is read again.
  const [answered, setAnswered] = useState<
    Readonly<
      Record<
        string,
        { readonly before: StudioFleetSnapshot | null; readonly workers: StudioFleetWorkers }
      >
    >
  >({});
  // Why the last change from a card's outgoing line did not take; it shows on that line.
  // An answer can arrive after this page is gone; it is then said in a toast instead.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [lineError, setLineError] = useState<{
    readonly id: string;
    readonly text: string;
  } | null>(null);
  // Every machine below is named by its nickname; the roster and its rows
  // render machine.label as-is.
  const snapshot = rawSnapshot
    ? {
        ...rawSnapshot,
        machines: rawSnapshot.machines.map((machine) => {
          const label = nickname(machine.environmentId, machine.label);
          const named = label === machine.label ? machine : { ...machine, label };
          const answer = answered[machine.id];
          return answer?.before === rawSnapshot ? { ...named, workers: answer.workers } : named;
        }),
      }
    : rawSnapshot;
  const canPair = useEnvironmentScope(
    environmentId,
    snapshot?.connectPermission ?? AuthAccessWriteScope,
  );
  const canAddDeviceWithCode = useCanAddDeviceWithCode(environmentId);
  const connect = useAtomCommand(connectPairing, { reportFailure: false });
  const sentSecrets = useAtomCommand(machineHandoff.sentSecrets, { reportFailure: false });
  const forgetSaved = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const rejoinedMachine = useRejoinedMachine(rawSnapshot, environmentId);
  const autoConnect = useClientSettings((settings) => settings.autoConnectPrivateMachines);
  const updateClientSettings = useUpdateClientSettings();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canManageWorkers = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const removeSupported = useFleetRemoveSupported(environmentId);
  const [notice, setNotice] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  // The machine just removed here: it may still be registered on the Connect account.
  const [removedLabel, setRemovedLabel] = useState<string | null>(null);
  const [workerDrafts, setWorkerDrafts] = useState<Readonly<Record<string, WorkerDraft>>>({});
  const [invitation, setInvitation] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const { environments } = useEnvironments();
  const local = environments.find((environment) => environment.environmentId === environmentId);
  const hereLabel = nickname(environmentId, local?.label ?? txNow("this machine"));
  const teamRules = local?.serverConfig?.teamRules;
  // A machine saved here only at an address it has left reads as not saved,
  // so Connect machine adds its new address. So does one whose server turned
  // down the saved credential: Approve again pairs it anew.
  const rejected = rejectedSavedEnvironments(environments);
  const origins = savedRouteOrigins(
    environments.map((environment) => environment.entry),
    rejected,
    snapshot?.machines,
  );
  useMachineLastSeenVersion();
  const machineStatuses: Record<string, FleetMachineConnection> = {};
  for (const environment of environments) {
    if (!environment.connection) continue;
    // This Mac is never offline here either: while its server is busy it
    // reads "Catching up…" with no last-seen or failure line.
    const isThisMachine = isThisMachineTarget(environment.entry);
    const status = machineStatus(environment.connection, true, isThisMachine);
    const connected = environment.connection.phase === "connected";
    const quiet =
      connected || (isThisMachine && isThisMachineCatchingUp(environment.connection.phase));
    machineStatuses[environment.environmentId] = {
      text: status.text,
      connected,
      lastSeen: quiet
        ? null
        : lastSeenLabel(machineLastSeenAt(environment.environmentId), Date.now()),
      reason:
        quiet || status.reason === null
          ? null
          : fleetConnectionReason(
              environment.connection.error ?? "",
              environment.environmentId,
              snapshot?.machines ?? [],
            ),
      retryable: status.retryable,
      tone: environment.connection.phase === "unsupported" ? "muted" : "error",
    };
  }
  const saved = new Set<string>(savedEnvironmentIds);
  const savedHere = savedEnvironmentIds.filter((id) => {
    const machine = snapshot?.machines.find((candidate) => candidate.environmentId === id);
    return machine === undefined || fleetMachineSaved(machine, saved, origins);
  });
  async function addMachine() {
    if (pending || !canManageWorkers || !invitation.trim()) return;
    const operation = beginMachineAction(JSON.stringify(["add", environmentId]), "add");
    if (!operation) return;
    setPending("add-machine");
    setError(null);
    setNotice(null);
    setAdded(null);
    setRemovedLabel(null);
    try {
      // The credential is opaque. Never echo it or trust a name supplied by it.
      const confirmed = await requestConfirmDialog(
        ...managementPrompt(hereLabel, txNow("the other machine"), null, txNow),
      );
      if (confirmed !== true) return;
      operation.watch(setError);
      const result = await addStudioFleetMachine(environmentId, invitation.trim());
      setError(null);
      const addedName = nickname(result.environmentId, result.label);
      // The line holds a management token: never keep it once sent.
      setInvitation("");
      const managed = txNow("{from} can manage {to}. Check agent access on the machine card.", {
        from: hereLabel,
        to: addedName,
      });
      setAdded(
        result.change === "updated" && result.previousUrl
          ? `${txNow("{machine} now answers at its new address.", { machine: addedName })} ${managed}`
          : managed,
      );
    } catch (failure) {
      setError(actionError(failure));
    } finally {
      operation.finish();
      setPending(null);
    }
  }
  async function changeWorkers(machine: StudioFleetMachine, action: "allow" | "stop") {
    if (pending || !canManageWorkers) return;
    const operation = beginMachineAction(workKey(environmentId, machine.environmentId), action);
    if (!operation) return;
    const draft = fleetWorkerDraft(machine, workerDrafts);
    const composed = renderMachine !== undefined;
    // Pressed on a card's outgoing line, which shows the level in force and its own errors.
    const onLine = composed && action === "allow" && workersAllowed(machine.workers);
    const fail = (text: string | null) =>
      onLine ? setLineError(text === null ? null : { id: machine.id, text }) : setError(text);
    const report = (text: string) => {
      fail(text);
      // The line says it while this page is up. Once it is gone the answer has nowhere to show.
      if (!onLine || !mounted.current)
        toastManager.add({ type: "error", title: machine.label, description: text });
    };
    operation.watch((message) => {
      report(message);
      refresh();
    });
    setPending(`workers:${machine.id}`);
    setError(null);
    setLineError(null);
    setNotice(null);
    setRemovedLabel(null);
    try {
      if (action === "stop") {
        const stopped = await stopStudioFleetWorkers(environmentId, machine.id);
        // Its last answer said allowed, which no longer holds.
        setAnswered(({ [machine.id]: _stopped, ...others }) => others);
        setError(null);
        if (!stopped.remoteSessionKept)
          toastManager.add({
            type: "success",
            title: txNow("{from} can't start work on {to}", { from: hereLabel, to: machine.label }),
          });
        if (stopped.remoteSessionKept)
          setNotice(
            txNow(
              "{from} stopped sending work. {to} did not reply. Access stays listed there until it expires. Revoke it on {to} under Settings > Machines > Who can run work here.",
              { from: hereLabel, to: machine.label },
            ),
          );
      } else {
        const allowed = await allowStudioFleetWorkers(environmentId, {
          id: machine.id,
          access: draft.access,
          ...(draft.pairingCode.trim() ? { pairingCode: draft.pairingCode.trim() } : {}),
        });
        const failure = fleetWorkersAllowFailure(allowed.workers, machine.label, txNow);
        if (failure) report(failure);
        else fail(null);
        if (!failure) {
          toastManager.add({
            type: "success",
            ...workAccessResult(
              hereLabel,
              machine.label,
              allowed.workers,
              locale,
              txNow,
              workersAllowed(machine.workers),
              onLine ? machine.workers : null,
            ),
          });
          noteMachineActionDone(
            workKey(environmentId, machine.environmentId),
            allowed.workers.expiresAt,
          );
        }
        // The list may have been read again since the press: the answer replaces what it says now.
        if (onLine) {
          const before = readStudioFleetSnapshot(environmentId);
          setAnswered((current) => ({
            ...current,
            [machine.id]: { before, workers: allowed.workers },
          }));
        }
      }
      // A pasted code is single-use: never keep it once sent. A first Allow that was refused
      // keeps its level: without it the step would go back to Full access.
      if (!onLine)
        setWorkerDrafts((current) => ({
          ...current,
          [machine.id]: { ...draft, pairingCode: "", ...(composed ? { over: null } : {}) },
        }));
    } catch (failure) {
      report((onLine ? extendRefusal(failure, txNow) : null) ?? actionError(failure));
    } finally {
      operation.finish();
      if (onLine) setWorkerDrafts((current) => draftsAfterAnswer(current, machine.id));
      setPending(null);
    }
  }
  async function remove(machine: StudioFleetMachine) {
    if (pending || !canManageWorkers) return;
    const operation = beginMachineAction(
      JSON.stringify(["remove", environmentId, machine.environmentId]),
      "remove",
    );
    if (!operation) return;
    setPending(`remove:${machine.id}`);
    setError(null);
    try {
      // Secret files a folder copy sent there; an older server without the ledger lists none.
      const sent = await sentSecrets({
        environmentId,
        input: { destinationEnvironmentId: machine.environmentId },
      });
      const secretsWarning = sentSecretsWarning(
        sent._tag === "Success" ? sent.value.entries : [],
        machine.label,
      );
      // An old record of a machine that joined again: this app's saved connection
      // to it goes too, or the card stays as an old record. The dialog says so.
      const rejoined = rejoinedMachine(machine.environmentId);
      const rejoinedAs = rejoined ? nickname(rejoined.id, rejoined.label) : null;
      // Fail closed: no mounted confirm host means no removal.
      const confirmed = await requestConfirmDialog(
        `Remove ${machine.label} from this machine's list?\nThis machine gives up its worker access and management token on ${machine.label}. Threads already running there keep running.${rejoinedAs === null ? `\n${fleetRemoveConnectNote(machine.label)}` : ""}${rejoinedAs !== null && saved.has(machine.environmentId) ? `\nIt looks like it joined again as ${rejoinedAs}, so this app also forgets its saved connection to this old record.` : ""}${secretsWarning ? `\n${secretsWarning}` : ""}`,
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
      operation.watch(setError);
      setError(null);
      setNotice(null);
      setAdded(null);
      setRemovedLabel(null);
      const removed = await removeStudioFleetMachine(environmentId, machine.id);
      setError(null);
      const reachedOldInstall =
        removed.workerAccess === "revoked" || removed.managementToken === "revoked";
      const confirmedRejoinedAs = reachedOldInstall ? null : rejoinedAs;
      if (rejoinedAs === null) setRemovedLabel(machine.label);
      if (confirmedRejoinedAs !== null && saved.has(machine.environmentId)) {
        // Recorded first, so automatic connection cannot add the record back in between.
        setFleetEnvironmentSkipped(machine.environmentId, true);
        const forgotten = await forgetSaved(machine.environmentId as EnvironmentId);
        if (forgotten._tag === "Failure") {
          setFleetEnvironmentSkipped(machine.environmentId, false);
          setError(
            `Removed ${machine.label} from this machine's list, but this app could not forget its saved connection. Use Remove old record on its card to finish.`,
          );
          return;
        }
        noteMachineRemoved(machine.environmentId, true);
      }
      const message = fleetRemoveNotice(removed, {
        name: machine.label,
        rejoinedAs: confirmedRejoinedAs,
      });
      if (secretsWarning) setNotice(`${message} ${secretsWarning}`);
      else if (removed.workerAccess === "kept" || removed.managementToken === "kept")
        setNotice(message);
      else setAdded(message);
    } catch (failure) {
      setError(actionError(failure));
    } finally {
      operation.finish();
      setPending(null);
    }
  }
  async function pair(machine: StudioFleetMachine) {
    if (pending) return;
    const operation = beginMachineAction(appKey(machine.environmentId), "open");
    if (!operation) return;
    const report = (text: string) => {
      setError(text);
      toastManager.add({ type: "error", title: machine.label, description: text });
    };
    setPending(machine.id);
    setError(null);
    operation.watch(report);
    try {
      // A Connect-only machine is saved over Connect, which needs no pairing
      // permission; Tailscale pairing cannot reach it.
      // A saved one is paired as before; an unsaved one this account's list does
      // not show yet cannot be reached here, so the press says why.
      if (!fleetMachineHasTailnetAddress(machine)) {
        const opening = requestAccountConnection(machine.environmentId);
        if (opening) {
          await opening;
          setError(null);
          return;
        }
        if (!savedEnvironmentIds.includes(machine.environmentId)) {
          report(CONNECT_ONLY_NOT_LISTED);
          return;
        }
      }
      if (!canPair) {
        report(txNow("Changing this needs Manage access on this machine."));
        return;
      }
      const credential = await pairStudioFleet(environmentId, machine.id);
      const result = await connect({
        host: credential.host,
        pairingCode: credential.pairingCode,
        expectedEnvironmentId: credential.environmentId,
      });
      if (result._tag === "Failure")
        throw new Error(
          "The browser could not connect to this machine. Check Tailscale and retry. The server must allow this browser's origin.",
        );
      setFleetEnvironmentSkipped(machine.environmentId, false);
      setError(null);
      toastManager.add({
        type: "success",
        title: txNow("This app can open {machine}’s projects.", { machine: machine.label }),
        description: txNow("Agent access is unchanged."),
      });
    } catch (failure) {
      report(actionError(failure));
    } finally {
      operation.finish();
      setPending(null);
    }
  }
  // Old records of machines that joined again are named as such, never told to link.
  const replaced = useReplacedMachineRecords(rawSnapshot, environmentId);
  const unreachable = unreachableMachines(
    environments.filter(
      (environment) =>
        environment.environmentId !== environmentId && saved.has(environment.environmentId),
    ),
  ).map((environment) => {
    const machine = snapshot?.machines.find(
      (candidate) => candidate.environmentId === environment.environmentId,
    );
    return {
      environmentId: environment.environmentId,
      label: machine?.label ?? environment.label,
      onConnect: Boolean(machine?.connectUrl),
      ...(replaced.has(environment.environmentId)
        ? {
            replacedBy: nickname(
              replaced.get(environment.environmentId)!,
              rawSnapshot?.machines.find(
                (candidate) => candidate.environmentId === replaced.get(environment.environmentId),
              )?.label ?? environment.label,
            ),
          }
        : {}),
      // The window's own primary never takes a Connect route.
      hasConnectRoute:
        environment.entry.target._tag === "PrimaryConnectionTarget" ||
        hasRelayRoute(environment.entry),
    };
  });
  return (
    <StudioFleetRoster
      renderMachine={renderMachine}
      additionalMachines={additionalMachines}
      banner={<ConnectReachBanner machines={unreachable} />}
      teamRules={teamRules}
      snapshot={snapshot}
      loading={loading}
      failed={failed}
      canPair={canPair}
      environmentId={environmentId}
      savedEnvironmentIds={savedHere}
      rejectedEnvironmentIds={[...rejected]}
      pending={pending}
      error={error}
      lineError={lineError}
      autoConnect={autoConnect}
      onAutoConnectChange={(checked) =>
        void updateClientSettings({ autoConnectPrivateMachines: checked })
      }
      onRefresh={refresh}
      onPair={(machine) => void pair(machine)}
      canCheckReadiness
      canManageWorkers={canManageWorkers}
      workerDrafts={workerDrafts}
      defaultWorkerDraft={DEFAULT_WORKER_DRAFT}
      notice={notice}
      added={added}
      removedLabel={removedLabel}
      onWorkerDraftChange={(id, draft) => {
        setLineError((current) => (current?.id === id ? null : current));
        setWorkerDrafts((current) => ({ ...current, [id]: draft }));
      }}
      onWorkers={(machine, action) => void changeWorkers(machine, action)}
      {...(removeSupported
        ? { onRemove: (machine: StudioFleetMachine) => void remove(machine) }
        : {
            removeUnavailable:
              "Removing a machine from this list needs Persi 1.0.58 or later on this server. Connecting, workers and everything else here work as is.",
          })}
      invitation={invitation}
      onInvitationChange={setInvitation}
      onAddMachine={() => void addMachine()}
      onInvite={() => setInviteOpen(true)}
      inviteOpen={inviteOpen}
      deviceCodeRow={canAddDeviceWithCode ? <AddDeviceWithCodeRow /> : null}
      inviteDialog={
        <FleetInviteArea
          environmentId={environmentId}
          defaultName={hereLabel}
          canManage={canManageWorkers}
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          managedMachines={fleetInviteManagedMachines(snapshot?.machines ?? [], environmentId)}
        />
      }
      machineStatuses={machineStatuses}
    />
  );
}
/** A command or ID to copy, as its own line so it reads the same on every platform. */
function CopyableCode({ value, label }: { readonly value: string; readonly label: string }) {
  const tx = useTx();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({ target: label });
  return (
    <span className="mt-1 flex min-w-0 items-center gap-2 rounded-md border border-border/60 bg-muted/40 py-1 ps-2 pe-1">
      <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground select-all">
        {value}
      </code>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        aria-label={`Copy ${label}`}
        onClick={() => copyToClipboard(value, undefined)}
      >
        {isCopied ? tx("Copied") : tx("Copy")}
      </Button>
    </span>
  );
}

function AddMachineStep({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const tx = useTx();
  return (
    <li className="min-w-0 text-xs text-muted-foreground">
      <span className="text-foreground/80">{tx(title)}</span>
      <div className="mt-0.5 space-y-1">{children}</div>
    </li>
  );
}

export function StudioFleetRoster({
  renderMachine,
  additionalMachines,
  snapshot,
  loading,
  failed,
  canPair,
  environmentId,
  savedEnvironmentIds,
  rejectedEnvironmentIds = NO_REJECTED_ENVIRONMENTS,
  pending,
  error,
  lineError = null,
  autoConnect = false,
  onAutoConnectChange,
  onRefresh,
  onPair,
  canManageWorkers = false,
  workerDrafts = {},
  defaultWorkerDraft = DEFAULT_WORKER_DRAFT,
  notice = null,
  added = null,
  removedLabel = null,
  onWorkerDraftChange,
  onWorkers,
  onRemove,
  removeUnavailable = null,
  invitation = "",
  onInvitationChange,
  onAddMachine,
  onInvite,
  inviteOpen = false,
  inviteDialog = null,
  deviceCodeRow = null,
  machineStatuses = NO_MACHINE_STATUSES,
  canCheckReadiness = false,
  banner = null,
  teamRules,
}: {
  renderMachine?: FleetInventoryComposition["renderMachine"];
  additionalMachines?: ReactNode;
  /** This machine's rules, which refuse new links and machines they do not match. */
  teamRules?: TeamRulesSummary | undefined;
  snapshot: StudioFleetSnapshot | null;
  loading: boolean;
  failed: boolean;
  canPair: boolean;
  environmentId: EnvironmentId;
  savedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Saved machines whose server turned down this browser's credential. */
  rejectedEnvironmentIds?: ReadonlyArray<string>;
  pending: string | null;
  error: string | null;
  /** Why a change from a composed card's outgoing line did not take, for that line. */
  lineError?: { readonly id: string; readonly text: string } | null;
  autoConnect?: boolean;
  onAutoConnectChange?: (checked: boolean) => void;
  onRefresh: () => void;
  onPair: (machine: StudioFleetMachine) => void;
  canManageWorkers?: boolean;
  workerDrafts?: Readonly<Record<string, WorkerDraft>>;
  /** A not-yet-allowed machine's draft before the user changes it: full access. */
  defaultWorkerDraft?: WorkerDraft;
  /** What the last change did that the user should know, such as a session left there. */
  notice?: string | null;
  /** What adding a machine just did. */
  added?: string | null;
  /** The machine just removed, which may still be registered on the Connect account. */
  removedLabel?: string | null;
  onWorkerDraftChange?: (id: string, draft: WorkerDraft) => void;
  onWorkers?: (machine: StudioFleetMachine, action: "allow" | "stop") => void;
  /** Removes a machine and gives up what this server holds on it. */
  onRemove?: (machine: StudioFleetMachine) => void;
  /** Why Remove machine is not offered, when this server predates it. */
  removeUnavailable?: string | null;
  /** The pasted `fleet invite` line, cleared once sent. */
  invitation?: string;
  onInvitationChange?: (invitation: string) => void;
  onAddMachine?: () => void;
  /** Opens the in-app `fleet invite` for this machine. */
  onInvite?: () => void;
  /** The invitation dialog is open, so the fold around its button stays open. */
  inviteOpen?: boolean;
  /** The invitation dialog `onInvite` opens. */
  inviteDialog?: ReactNode;
  /** "Add a device with a code", the third path, when this window may offer it. */
  deviceCodeRow?: ReactNode;
  /** This browser's own connection to each saved machine, keyed by environment id. */
  machineStatuses?: Readonly<Record<string, FleetMachineConnection>>;
  /** Offers each connected machine's sign-in and repository-access checklist. */
  canCheckReadiness?: boolean;
  /** Shown above the list, such as the Connect sign-in for machines that cannot be reached. */
  banner?: ReactNode;
}) {
  const tx = useTx();
  const identities = useMachineIdentities();
  const actions = useMachineActions();
  const [readinessFor, setReadinessFor] = useState<string | null>(null);
  const [terminalFor, setTerminalFor] = useState<string | null>(null);
  const closeMachineTerminal = useCloseMachineTerminal();
  const linkLock = teamRulesMachineLinkLock(teamRules);
  // With its line gone, such as a grant that ended meanwhile, its error shows with the others.
  const shownError =
    error ??
    (lineError &&
    (failed ||
      !snapshot?.machines.some(
        (machine) => machine.id === lineError.id && workersAllowed(machine.workers),
      ))
      ? lineError.text
      : null);
  return (
    <SettingsSection
      id={renderMachine ? "machines" : "private-machines"}
      title={renderMachine ? "Other machines" : "Your private machines"}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          onClick={onRefresh}
          disabled={loading || pending !== null}
        >
          <RefreshCwIcon className="size-3" />
          {loading ? tx("Checking…") : tx("Refresh")}
        </Button>
      }
    >
      {banner}
      {linkLock ? (
        <div className="px-3 py-2.5 sm:px-4">
          <TeamRulesLockNote lock={linkLock} />
        </div>
      ) : null}
      {additionalMachines ? (
        <ul className="divide-y divide-border/60">{additionalMachines}</ul>
      ) : null}
      {failed ? (
        <p role="status" className="px-3 py-2.5 text-sm text-muted-foreground sm:px-4">
          {tx("Private machines could not be checked. Refresh to retry.")}
        </p>
      ) : snapshot?.machines.length ? (
        <ul className="divide-y divide-border/60">
          {snapshot.machines.map((machine) => {
            const current = machine.environmentId === environmentId;
            const saved = savedEnvironmentIds.includes(machine.environmentId);
            const rejected = rejectedEnvironmentIds.includes(machine.environmentId);
            const reachable = machine.status === "reachable";
            // A machine this browser already uses reads the same as in the
            // machine picker and sidebar; others say whether their route answers.
            const own =
              current || saved || rejected ? machineStatuses[machine.environmentId] : undefined;
            const connected = current || (saved && own?.connected === true);
            const ready = canCheckReadiness && connected;
            const terminalOpen = connected && terminalFor === machine.id;
            const workersView = machine.workers
              ? fleetWorkersView(machine.workers, machine.pairingConfigured)
              : null;
            const busy = pending !== null || failed;
            const opening = actions.has(appKey(machine.environmentId));
            const working = actions.get(workKey(environmentId, machine.environmentId));
            const changingWork = busy || !!working;
            const connecting = pending === machine.id || opening;
            const canStop = !current && onWorkers !== undefined && workersView?.action === "stop";
            const canRemove = !current && onRemove !== undefined && canManageWorkers;
            const readinessOpen = readinessFor === machine.id;
            // Why pairing is not offered reads as a note, not as a button that does nothing.
            // A Connect-only machine is saved over Connect: no pairing to set up.
            const pairNote = !fleetMachineHasTailnetAddress(machine)
              ? null
              : !machine.pairingConfigured
                ? "Pairing needs setup"
                : !canPair
                  ? "Pairing permission required"
                  : null;
            // Stop and Remove only take access away, so the rules leave them available.
            const machineLock = current
              ? null
              : reachable
                ? teamRulesMachineLock(teamRules, {
                    label: machine.label,
                    fingerprint: machine.teamRules?.fingerprint,
                  })
                : linkLock;
            const removing = pending === `remove:${machine.id}`;
            const lockMessage = machineLock && !linkLock ? machineLock.message : null;
            const outgoing =
              current || !renderMachine
                ? null
                : fleetMachineOutgoing({
                    machine,
                    lock: machineLock,
                    lockMessage,
                    busy: changingWork,
                    canManage: canManageWorkers,
                    drafts: workerDrafts,
                    error: lineError?.id === machine.id ? lineError.text : null,
                    onDraftChange: onWorkerDraftChange,
                    onWorkers,
                  });
            // An allowed machine's access is on its card's outgoing line instead.
            const workersRow =
              current || outgoing
                ? null
                : fleetMachineWorkers({
                    machine,
                    lock: machineLock,
                    bare: renderMachine !== undefined,
                    disabled: changingWork,
                    saving: pending === `workers:${machine.id}` || working?.action === "allow",
                    canManage: canManageWorkers,
                    draft: fleetWorkerDraft(machine, workerDrafts, defaultWorkerDraft),
                    onDraftChange: onWorkerDraftChange,
                    onWorkers,
                  });
            // Stop workers and Remove machine: a menu here, items in a composed card's menu.
            const actionOptions = {
              tx,
              machine,
              busy: changingWork || opening,
              removing,
              canStop,
              canRemove,
              canManageWorkers,
              onWorkers,
              onRemove,
            };
            // A machine that stopped answering was often wiped or reinstalled.
            const gone =
              canRemove && machine.status === "unreachable"
                ? fleetMachineGone({ tx, machine, busy, removing, onRemove })
                : null;
            const connectOffer: FleetMachineConnect | null =
              current || saved
                ? null
                : machineLock
                  ? {
                      action: null,
                      enabled: false,
                      node: <TeamRulesLabel>{machineLock.setBy}</TeamRulesLabel>,
                    }
                  : pairNote && pending !== machine.id
                    ? {
                        action: null,
                        enabled: false,
                        node: <span className="text-xs text-muted-foreground">{pairNote}</span>,
                      }
                    : {
                        action: rejected ? "approve-again" : "connect",
                        enabled: !busy && !opening && reachable && pairNote === null,
                        node: (
                          <Button
                            size="xs"
                            variant="default"
                            disabled={busy || opening || !reachable || pairNote !== null}
                            onClick={() => onPair(machine)}
                          >
                            {connecting
                              ? tx("Connecting…")
                              : rejected
                                ? tx("Approve again")
                                : tx("Connect app")}
                          </Button>
                        ),
                      };
            // The open terminal and checklist are the roster's, so they outlast a closed fold.
            const toolOptions = {
              tx,
              machine,
              ready,
              readinessOpen,
              onReadinessOpenChange: (open: boolean) => setReadinessFor(open ? machine.id : null),
              terminalOpen,
              onTerminalOpenChange: (open: boolean) => {
                if (!open) closeMachineTerminal(machine.environmentId);
                setTerminalFor(open ? machine.id : null);
              },
            };
            const toolPanels = fleetMachineToolPanels({
              machine,
              terminalOpen,
              onTerminalClose: () => {
                closeMachineTerminal(machine.environmentId);
                setTerminalFor(null);
              },
              readinessOpen: ready && readinessOpen,
            });
            const controls = (
              <li
                key={machine.id}
                {...machineColorProps(identities(machine.environmentId, machine.label))}
                className="machine-card flex min-w-0 flex-col gap-2 px-3 py-3 sm:px-4"
                aria-label={machine.label}
              >
                <div className="flex min-w-0 items-start gap-3">
                  <MachineColorButton
                    environmentId={machine.environmentId}
                    fallbackLabel={machine.label}
                    className="-mx-1"
                  />
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm font-medium">
                      {machine.label}
                      {machine.machineName && machine.machineName !== machine.label ? (
                        <span className="font-normal text-muted-foreground">
                          {" "}
                          · {machine.machineName}
                        </span>
                      ) : null}
                    </h3>
                    {fleetMachineStatusLines({
                      machine,
                      machines: snapshot.machines,
                      current,
                      saved,
                      own,
                      lockMessage,
                    })}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {current || saved ? (
                      <CheckIcon
                        aria-label={
                          current ? tx("Current machine") : tx("Saved for the machine picker")
                        }
                        className="size-3.5 text-muted-foreground"
                      />
                    ) : (
                      connectOffer?.node
                    )}
                    {renderMachine ? null : fleetMachineActions(actionOptions)}
                  </div>
                </div>
                {gone && !renderMachine ? <div className="pl-7">{gone}</div> : null}
                {workersRow && !renderMachine ? <div className="pl-7">{workersRow}</div> : null}
                {connected ? fleetMachineTools(toolOptions) : null}
                {toolPanels}
              </li>
            );
            return renderMachine
              ? renderMachine(machine.environmentId, controls, workersRow, {
                  outgoing,
                  menuItems:
                    canStop || canRemove
                      ? (here) => fleetMachineMenuItems({ ...actionOptions, here })
                      : null,
                  removing,
                  gone,
                  lastSeen: own?.lastSeen ?? null,
                  notices: fleetMachineNotices({ machine, own }),
                  addressAttention: !own && machine.status === "identity-mismatch",
                  lockMessage,
                  connect: connectOffer,
                  tools: connected ? (
                    <>
                      {fleetMachineRepairTools(toolOptions)}
                      {toolPanels}
                    </>
                  ) : null,
                  route: fleetMachineRouteView(machine, snapshot.machines),
                })
              : controls;
          })}
        </ul>
      ) : renderMachine ? null : (
        <p className="px-3 py-2.5 text-sm text-muted-foreground sm:px-4">
          {loading
            ? tx("Checking your private machines…")
            : tx("No other machines yet. Add another computer or a server you rent below.")}
        </p>
      )}
      {!failed && snapshot?.invalidEntries?.length ? (
        // Skipped lines of the fleet file; every other machine above still loaded.
        <ul className="divide-y divide-border/60 border-t border-border/60">
          {snapshot.invalidEntries.map((entry) => (
            <li
              key={`invalid-${entry.index}`}
              className="flex min-w-0 items-start gap-3 px-3 py-2.5 sm:px-4"
            >
              <LaptopIcon aria-hidden className="size-4 shrink-0 text-foreground/70" />
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-sm">
                  {entry.label ?? `Machine ${entry.index + 1} in the fleet file`}
                </h3>
                <p role="alert" className="text-xs break-words text-muted-foreground">
                  <span
                    aria-hidden
                    className="me-1.5 inline-block size-1.5 rounded-full bg-warning align-middle"
                  />
                  {`Invalid entry in fleet config: ${entry.reason}`}
                </p>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {snapshot?.machines.length && onAutoConnectChange ? (
        <label
          id={searchableSetting("private-machines-auto-connect").id}
          className="flex items-center justify-between gap-4 border-t border-border/60 px-3 py-2.5 sm:px-4"
        >
          <span className="min-w-0">
            <span className="block text-sm">{tx("Connect automatically")}</span>
            <span className="block text-xs text-muted-foreground">
              {tx(
                "Connects this app to your machines that answer, so their projects show here. Off: you connect each one yourself. Changes no permissions. This device only.",
              )}
            </span>
          </span>
          <TeamRulesInert lock={linkLock}>
            <Switch
              checked={autoConnect}
              onCheckedChange={onAutoConnectChange}
              aria-label={tx("Connect private machines automatically")}
            />
          </TeamRulesInert>
        </label>
      ) : null}
      {(onAddMachine && onInvitationChange) || onInvite || deviceCodeRow ? (
        <OtherAccountJoinFold
          // A typed line, a running add and the open dialog all live inside; a build without
          // Persi has no other way to join machines.
          openFor={
            invitation.trim() !== "" ||
            pending === "add-machine" ||
            inviteOpen ||
            !hasCloudPublicConfig()
          }
          targetIds={[
            searchableSetting("private-machines-add").id,
            searchableSetting("private-machines-invite").id,
            ...(deviceCodeRow ? [ADD_DEVICE_WITH_CODE_ROW_ID] : []),
          ]}
        >
          {onAddMachine && onInvitationChange ? (
            <form
              id={searchableSetting("private-machines-add").id}
              tabIndex={-1}
              className="flex min-w-0 flex-col gap-3 border-t border-border/60 px-3 py-3 sm:px-4"
              onSubmit={(event) => {
                event.preventDefault();
                onAddMachine();
              }}
            >
              <div className="min-w-0">
                <span className="block text-sm">{tx("Add a machine")}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {tx("Allow agent work separately. A new key can clear existing limits.")}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {renderRich(
                  tx(
                    "Already connected to it? Open {link} and choose Add on its card. There is nothing to copy. Otherwise, follow these steps:",
                  ),
                  {
                    link: (
                      <Link to="/settings/machines" className="underline underline-offset-2">
                        Settings &gt; Machines
                      </Link>
                    ),
                  },
                )}
              </p>
              <p className="text-xs text-muted-foreground" data-add-machine-ssh-hint="">
                {tx(
                  "A Linux server you reach over SSH? Choose Connect via SSH under Settings > Machines > Cloud environments; this machine sets it up with your own SSH key.",
                )}
              </p>
              <ol className="list-decimal space-y-2.5 ps-4 marker:text-xs marker:text-muted-foreground">
                <AddMachineStep title={tx("Make the other machine reachable")}>
                  <p>
                    {tx(
                      "Turn on Persi remote access there under Settings > Machines, or run this command. Any Connect account works, and this machine does not need to be signed in.",
                    )}
                  </p>
                  <CopyableCode value="specwithcode connect link" label={tx("Connect command")} />
                  <p>
                    {tx(
                      "Both machines on the same Tailscale network? You can skip this step: the join line uses Tailscale instead.",
                    )}
                  </p>
                </AddMachineStep>
                <AddMachineStep title={tx("Make a join line there")}>
                  <p>
                    {tx(
                      "There, choose Join one of your machines under Settings > Machines and enter this machine’s ID:",
                    )}
                  </p>
                  <CopyableCode value={environmentId} label={tx("this machine's ID")} />
                  <p>{tx("Without its window, run this command on that machine instead:")}</p>
                  <CopyableCode
                    value={fleetInviteCommand(environmentId)}
                    label={tx("join line command")}
                  />
                </AddMachineStep>
                <AddMachineStep title={tx("Paste the join line here")}>
                  <p>
                    {tx(
                      "A line with a Persi address works once, within an hour. A Tailscale-only line stays valid longer, so treat it like a password.",
                    )}
                  </p>
                  <TeamRulesInert lock={linkLock}>
                    <div className="flex min-w-0 gap-2">
                      <input
                        aria-label={tx("Invitation from the other machine")}
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs dark:bg-input/32"
                        placeholder={tx("swc-machine-…")}
                        autoComplete="off"
                        spellCheck={false}
                        value={invitation}
                        disabled={pending !== null || !canManageWorkers}
                        onChange={(event) => onInvitationChange(event.target.value)}
                      />
                      <Button
                        type="submit"
                        size="xs"
                        disabled={pending !== null || !canManageWorkers || !invitation.trim()}
                      >
                        {pending === "add-machine"
                          ? tx("Adding…")
                          : canManageWorkers
                            ? tx("Add machine")
                            : tx("Manage access required")}
                      </Button>
                    </div>
                  </TeamRulesInert>
                </AddMachineStep>
              </ol>
              <div className="text-xs text-muted-foreground">
                <span className="font-medium">
                  {tx("Optional")} · {tx("Allow workers")}
                </span>
                <p>
                  {tx(
                    "Choose Allow on its card above, on the line about agents here starting work on it.",
                  )}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                {renderRich(tx("Adding a Linux server you rent? Start with the {a}."), {
                  a: (
                    <a
                      className="underline underline-offset-2"
                      href="https://github.com/anton-abyzov/persi/blob/main/docs/user/linux-worker.md"
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {tx("Linux worker guide")}
                    </a>
                  ),
                })}
              </p>
            </form>
          ) : null}
          {onInvite ? (
            <div
              id={searchableSetting("private-machines-invite").id}
              tabIndex={-1}
              className="flex min-w-0 flex-col gap-2 border-t border-border/60 px-3 py-2.5 sm:px-4"
            >
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="min-w-0">
                  <span className="block text-sm">{tx("Join one of your machines")}</span>
                  <span className="block text-xs text-muted-foreground">
                    {tx(
                      "Make a line here to paste on your main machine. This machine needs Persi remote access or Tailscale first.",
                    )}
                  </span>
                </span>
                <TeamRulesInert lock={linkLock}>
                  <Button
                    className="shrink-0 self-start sm:self-auto"
                    size="xs"
                    variant="outline"
                    disabled={pending !== null || !canManageWorkers}
                    onClick={onInvite}
                  >
                    {canManageWorkers ? tx("Make a join line") : tx("Manage access required")}
                  </Button>
                </TeamRulesInert>
              </div>
              {inviteDialog}
            </div>
          ) : null}
          {deviceCodeRow}
        </OtherAccountJoinFold>
      ) : null}
      {!canPair &&
      snapshot?.machines.some(
        (machine) =>
          machine.environmentId !== environmentId &&
          !savedEnvironmentIds.includes(machine.environmentId),
      ) ? (
        <p className="border-t border-border/60 px-3 py-2 text-xs text-muted-foreground sm:px-4">
          {renderRich(
            tx(
              "To connect one, open a connection link from this server’s owner with {value}, or use Add connection with that machine’s own link.",
            ),
            {
              value:
                snapshot?.connectPermission === "orchestration:operate"
                  ? "Operate threads"
                  : "Manage access",
            },
          )}
        </p>
      ) : null}
      {removeUnavailable &&
      canManageWorkers &&
      snapshot?.machines.some((machine) => machine.environmentId !== environmentId) ? (
        <p className="border-t border-border/60 px-3 py-2 text-xs text-muted-foreground sm:px-4">
          {removeUnavailable}
        </p>
      ) : null}
      {added || notice || shownError || removedLabel ? (
        <div className="space-y-1 border-t border-border/60 px-3 py-2 text-xs sm:px-4">
          {added ? (
            <p role="status" className="text-muted-foreground">
              {added}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-warning-foreground">
              {notice}
            </p>
          ) : null}
          {removedLabel ? <ConnectDeregisterHint label={removedLabel} /> : null}
          {shownError ? (
            <p role="alert" className="text-destructive-foreground">
              {tx(shownError)}
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}
