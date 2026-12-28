import { renderRich } from "../../i18n/rich";
import { useLocale, useTx } from "../../i18n";
import { formatTime } from "./machineWorkGrants.logic";
import { workersAllowed } from "./machineDirections.logic";
import { actionError, beginMachineAction, useMachineAction, workKey } from "./machineAction";
import { useState } from "react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
} from "@specweave-studio/contracts";
import type {
  StudioFleetWorkerAccess,
  StudioWorkGrant,
} from "@specweave-studio/contracts/studioFleet";
import { isElectron } from "../../env";
import { useEnvironmentScope } from "../../state/session";
import {
  addVisibleMachineToStudioFleet,
  allowIncomingStudioFleetWorkers,
  allowStudioFleetWorkers,
  joinAccountMachineForWorkers,
  readStudioFleetMachines,
} from "../../studio/fleet";
import {
  DEFAULT_FLEET_WORKER_ACCESS,
  fleetWorkersAllowFailure,
  FLEET_WORKER_ACCESS_CHOICES,
} from "../../studio/fleetWorkers";
import { requestConfirmDialog } from "../../confirmDialog";
import { InlineDeviceApprovalCode } from "../devices/inlineApprovalCode";
import { Button } from "../ui/button";
import {
  managementAccess,
  reverseUnchanged,
  secretAccess,
  workAccessResult,
  type WorkAccessResult,
} from "./machineAccessCopy";

// Lines this page just gave a fresh key. The coordinator keeps the old failure
// note until a grant succeeds, so without this a quick second retry would
// replace that new key too.
const freshKeys = new Set<string>();

/**
 * The remote machine is the coordinator and this machine the destination. A
 * destination the coordinator already lists with a working key keeps it, so a
 * retry never issues another one; a missing or unusable line is added.
 */
export async function setUpIncomingWorkers(
  input: {
    here: EnvironmentId;
    coordinator: EnvironmentId;
    hereLabel: string;
    access: StudioFleetWorkerAccess;
    slow?: () => boolean;
  },
  operations = {
    add: addVisibleMachineToStudioFleet,
    allow: allowStudioFleetWorkers,
    read: readStudioFleetMachines,
  },
) {
  if (input.here === input.coordinator) throw new Error("Choose another machine.");
  const listed = await operations.read(input.coordinator).catch((failure: unknown) => {
    throw new Error(
      `Could not check whether ${input.hereLabel} is already listed, so nothing was changed. Refresh and retry. ${failure instanceof Error ? failure.message : String(failure)}`,
    );
  });
  const existing = listed.find((machine) => machine.environmentId === input.here);
  if (existing?.status === "identity-mismatch")
    throw new Error(
      `The machine listed as ${input.hereLabel} answers as a different machine. Worker access was not granted. Remove that line in Settings > Machines on the sending machine, then set up again.`,
    );
  // A line without a usable management token can never mint a grant, so
  // adding it again (which replaces that token) is the only way forward.
  const lineKey = `${input.coordinator}:${input.here}`;
  const addLine = async () => {
    const added = await operations
      .add(input.coordinator, input.here, input.hereLabel)
      .catch((failure: unknown) => {
        throw new Error(
          `Setup did not finish. A management key may already have been issued on ${input.hereLabel}. Before retrying, review Settings > Machines > Authorized clients on ${input.hereLabel} and revoke the unused setup session if present. ${failure instanceof Error ? failure.message : "Could not add this machine."}`,
        );
      });
    freshKeys.add(lineKey);
    if (added.environmentId !== input.here)
      throw new Error(
        `The added machine's identity did not match. A management key may already have been issued on ${input.hereLabel}; review Settings > Machines > Authorized clients there and revoke the unused setup session. Worker access was not granted.`,
      );
    return added;
  };
  const reusable =
    existing !== undefined &&
    (freshKeys.has(lineKey) ||
      (existing.pairingConfigured && existing.workers?.problem !== "pairing_unavailable"));
  let target =
    existing && reusable
      ? { id: existing.id, environmentId: existing.environmentId }
      : await addLine();
  const attemptAllow = async (id: string) => {
    try {
      return await operations.allow(input.coordinator, {
        id,
        access: input.access,
      });
    } catch (failure) {
      throw new Error(
        `${input.hereLabel} is listed on that machine, but worker access was not confirmed. A retry reuses that line while its key works. ${failure instanceof Error ? failure.message : "Refresh to retry."}`,
        { cause: failure },
      );
    }
  };
  let result = await attemptAllow(target.id);
  // If we reused an existing line whose key was revoked on this machine before
  // the sending machine noticed, replace that key once and retry the grant.
  if (
    reusable &&
    !input.slow?.() &&
    !workersAllowed(result.workers) &&
    result.workers.problem === "pairing_unavailable"
  ) {
    freshKeys.delete(lineKey);
    target = await addLine();
    result = await attemptAllow(target.id);
  }
  if (result.workers.problem === "pairing_unavailable") freshKeys.delete(lineKey);
  if (result.workers.status !== "allowed" && result.workers.status !== "expiring") {
    throw new Error(
      `${input.hereLabel} is listed on that machine, but worker access was not confirmed. A retry reuses that line while its key works. Worker access was not confirmed.`,
    );
  }
  return result;
}

/**
 * The account's machines the card offers beside the ones this app already
 * opened: never this machine, and never one already listed or allowed.
 */
export function accountMachinesToOffer<
  Record extends { readonly environmentId: EnvironmentId },
>(input: {
  readonly discovered: ReadonlyArray<Record>;
  readonly here: EnvironmentId;
  readonly known: ReadonlyArray<EnvironmentId>;
}): Record[] {
  const skip = new Set<EnvironmentId>([input.here, ...input.known]);
  return input.discovered.filter((record) => !skip.has(record.environmentId));
}

/** The join line could not be made because this machine is not linked to Persi. */
function isConnectOffHere(failure: unknown): boolean {
  return (
    typeof failure === "object" &&
    failure !== null &&
    (failure as { readonly reason?: unknown }).reason === "connect_not_linked"
  );
}

function connectOffHereMessage(hereLabel: string, coordinatorLabel: string): string {
  return `Persi remote access is off on ${hereLabel}, so ${coordinatorLabel} has no address to reach it. On ${hereLabel}, turn on the Persi remote access switch in Settings > Machines, then choose Allow again.`;
}

/** `failure`, or the switch that fixes it when this machine has no Connect address to hand over. */
export function connectOffHereFailure(
  failure: unknown,
  hereLabel: string,
  coordinatorLabel: string,
): unknown {
  return isConnectOffHere(failure)
    ? new Error(connectOffHereMessage(hereLabel, coordinatorLabel), { cause: failure })
    : failure;
}

export function IncomingWorkerSaved({
  coordinatorLabel,
  hereLabel,
  ...grant
}: WorkAccessResult & { coordinatorLabel: string; hereLabel: string }) {
  const tx = useTx();
  const result = workAccessResult(coordinatorLabel, hereLabel, grant, useLocale(), tx);
  return (
    <div role="status" className="space-y-1 text-xs">
      <p className="font-medium">
        {result.title} · {result.description}
      </p>
      <p className="text-muted-foreground">{reverseUnchanged(coordinatorLabel, hereLabel, tx)}</p>
    </div>
  );
}

/** What Allow needs to know about the two machines. */
export interface IncomingWorkerAllowInput {
  here: EnvironmentId;
  coordinator: EnvironmentId;
  hereLabel: string;
  coordinatorLabel: string;
  connected: boolean;
  /**
   * The code the coordinator wants typed on its own app before this device may
   * use it (1327). Shown in place of "Connect to … first." while it waits.
   */
  approvalCode?: string | undefined;
  /**
   * The coordinator's id in this machine's own fleet list. With it this
   * machine's server asks the coordinator to add and allow it, so no sign-in
   * with Manage access is needed there.
   */
  coordinatorFleetId?: string | undefined;
  /** This machine's server reaches the coordinator now, so this window need not be connected. */
  serverReaches?: boolean | undefined;
  /**
   * The coordinator takes this machine's line from a sign-in through its own
   * Persi account (`fleetAccountJoinWorkers`). With neither a
   * sign-in that manages access there nor a fleet line, this app hands the
   * line over through its Connect sign-in.
   */
  accountJoin?: boolean | undefined;
  /** Rejoining must not silently switch a previous work level to the default. */
  previous?: StudioWorkGrant | undefined;
  /** The cap, when the caller keeps it across choices; kept here otherwise. */
  access?: StudioFleetWorkerAccess | undefined;
  onAccessChange?: ((access: StudioFleetWorkerAccess) => void) | undefined;
  /**
   * False where the surface already states what Allow hands over, so the
   * press is the decision: the first-run card. Asked everywhere else.
   */
  confirm?: boolean | undefined;
  /** Told while Allow runs, so the caller can hold its own controls still. */
  onPendingChange?: ((pending: boolean) => void) | undefined;
  onGranted: (grant: WorkAccessResult) => void;
  /** Told the same message the step shows under its button, for a caller that also says it elsewhere. */
  onFailed?: ((message: string) => void) | undefined;
}

/**
 * Allowing one machine to run work on this one: which route applies, why it
 * cannot run yet, and the call itself. Shared by the card and the machine rows.
 */
export function useIncomingWorkerAllow({
  here,
  coordinator,
  hereLabel,
  coordinatorLabel,
  connected,
  approvalCode,
  coordinatorFleetId,
  serverReaches = false,
  accountJoin,
  confirm,
  previous,
  access: controlledAccess,
  onAccessChange,
  onPendingChange,
  onGranted,
  onFailed,
}: IncomingWorkerAllowInput) {
  const tx = useTx();
  const manageHere = useEnvironmentScope(here, AuthAccessWriteScope);
  const manageThere = useEnvironmentScope(coordinator, AuthAccessWriteScope);
  const operateThere = useEnvironmentScope(coordinator, AuthOrchestrationOperateScope);
  const [ownAccess, setOwnAccess] = useState<StudioFleetWorkerAccess | null>(null);
  const access =
    controlledAccess ??
    ownAccess ??
    (previous ? (previous.runtimeCap ?? "approval-required") : DEFAULT_FLEET_WORKER_ACCESS);
  const setAccess = (next: StudioFleetWorkerAccess) => {
    setOwnAccess(next);
    onAccessChange?.(next);
  };
  const key = workKey(coordinator, here);
  const current = useMachineAction(key);
  const pending = current !== undefined;
  const setPending = (next: boolean) => {
    onPendingChange?.(next);
  };
  const [error, setError] = useState<string | null>(null);
  // Without a sign-in there, this machine's server asks the coordinator itself.
  const viaServer = !connected && serverReaches && coordinatorFleetId !== undefined;
  const fromHere = viaServer || (!manageThere && coordinatorFleetId !== undefined);
  // With neither, the two machines' shared Persi account carries the line.
  const accountRoute = connected && accountJoin === true && operateThere;
  const throughAccount = !manageThere && coordinatorFleetId === undefined && accountRoute;
  const unavailable = !isElectron
    ? tx("Open the installed desktop app to set this up.")
    : !connected && !viaServer && approvalCode !== undefined
      ? tx("Open Persi on {machine} and type this code:", { machine: coordinatorLabel })
      : !connected && !viaServer
        ? tx("Connect to {coordinatorLabel} first.", { coordinatorLabel })
        : !manageHere
          ? tx("Manage access is needed on {hereLabel}.", { hereLabel })
          : !manageThere && coordinatorFleetId === undefined && !throughAccount
            ? tx(
                "On {hereLabel}, open Settings > Machines > Join one of your machines, pick {coordinatorLabel} and copy the line. On {coordinatorLabel}, open Settings > Machines > Add a machine, paste it, then choose Allow on {hereLabel}'s card.",
                { hereLabel, coordinatorLabel },
              )
            : null;
  async function allowIncomingFromHere(fleetId: string) {
    const result = await allowIncomingStudioFleetWorkers(here, fleetId, access);
    if (result.workers.status !== "allowed" && result.workers.status !== "expiring")
      throw new Error(
        `${coordinatorLabel} added ${hereLabel}, but worker access was not confirmed. Refresh, then retry.`,
      );
    return result;
  }
  async function allowThroughAccount() {
    const result = await joinAccountMachineForWorkers({
      here,
      coordinator,
      coordinatorLabel,
      access,
    }).catch((failure: unknown) => {
      // This machine has no Connect address to hand over: name the switch that gives it one.
      throw connectOffHereFailure(failure, hereLabel, coordinatorLabel);
    });
    if (result.workers.status !== "allowed" && result.workers.status !== "expiring")
      throw new Error(
        `${coordinatorLabel} added ${hereLabel}, but worker access was not confirmed. Refresh, then retry.`,
      );
    return result;
  }
  async function allow() {
    if (pending || unavailable) return;
    const operation = beginMachineAction(key, "allow");
    if (!operation) return;
    setPending(true);
    setError(null);
    try {
      // A management pairing normalizes the destination policy to every project
      // and sign-in with no end date. Even first run needs an explicit choice here.
      const limits = [
        previous?.owner === "other" ? tx("Someone else's machine") : null,
        previous?.status === "revoked" ? tx("Stopped. New work is refused") : null,
        previous?.projects?.kind === "linked"
          ? tx("Linked projects")
          : previous?.projects?.kind === "listed"
            ? tx("Chosen projects")
            : null,
        previous?.accounts?.kind === "none"
          ? tx("No sign-ins")
          : previous?.accounts?.kind === "listed"
            ? tx("Chosen sign-ins")
            : null,
        previous?.endsAt ? tx("until {date}", { date: formatTime(previous.endsAt) }) : null,
      ].filter(Boolean);
      if (confirm !== false || limits.length) {
        const cap =
          FLEET_WORKER_ACCESS_CHOICES.find((choice) => choice.value === access)?.label ?? access;
        const confirmed = await requestConfirmDialog(
          [
            tx("Allow {coordinatorLabel} to run work on {hereLabel}?", {
              coordinatorLabel,
              hereLabel,
            }),
            tx("Agents on {from} can start threads on {to} with up to {level}.", {
              from: coordinatorLabel,
              to: hereLabel,
              level: tx(cap),
            }),
            reverseUnchanged(coordinatorLabel, hereLabel, tx),
            managementAccess(coordinatorLabel, hereLabel, tx),
            ...(limits.length
              ? [
                  tx("This removes these limits on {to}: {limits}.", {
                    to: hereLabel,
                    limits: limits.join(" · "),
                  }),
                ]
              : []),
            ...(previous?.owner === "other"
              ? [
                  tx(
                    "Persi will treat {from} as your own machine. It can forward work from another machine to {to} and may gain permission to manage schedules there.",
                    { from: coordinatorLabel, to: hereLabel },
                  ),
                ]
              : []),
            tx("This allows every project and sign-in on {to} and clears previous limits.", {
              to: hereLabel,
            }),
            secretAccess(tx),
          ].join("\n"),
          limits.length
            ? { variant: "destructive", confirmLabel: tx("Remove limits and allow") }
            : undefined,
        );
        if (confirmed !== true) return;
      }
      operation.watch((message) => {
        setError(message);
        onFailed?.(message);
      });
      const result = throughAccount
        ? await allowThroughAccount()
        : fromHere && coordinatorFleetId !== undefined
          ? await allowIncomingFromHere(coordinatorFleetId).catch((failure: unknown) => {
              // The key saved there may be gone or refused (HTTP 401): the
              // account's Connect sign-in carries the line without it.
              // A lost response is ambiguous. Only a missing or explicitly
              // rejected key permits the existing fallback, never a timeout.
              if (
                !accountRoute ||
                operation.slow ||
                !(failure instanceof Error) ||
                !/HTTP 401\b|^No management token is saved here for /.test(failure.message)
              )
                throw failure;
              return allowThroughAccount().catch((second: unknown) => {
                const said = [failure, second].map((each) =>
                  each instanceof Error ? each.message : String(each),
                );
                throw new Error([...new Set(said)].join(" "), { cause: second });
              });
            })
          : await setUpIncomingWorkers({
              here,
              coordinator,
              hereLabel,
              access,
              slow: () => operation.slow,
            });
      // A refused mint can return the previous, still active grant alongside a problem.
      // Check after routing so reporting a refusal never retries through another route.
      const failure = fleetWorkersAllowFailure(result.workers, hereLabel, tx);
      if (failure) throw new Error(failure);
      setError(null);
      onGranted({
        access: result.workers.access,
        expiresAt: result.workers.expiresAt,
        renewable: result.workers.renewable,
      });
    } catch (failure) {
      const message = actionError(failure);
      setError(message);
      onFailed?.(message);
    } finally {
      operation.finish();
      setPending(false);
    }
  }
  // While the coordinator waits for its code, the code is the whole message.
  const waitingCode = !connected && !viaServer && isElectron ? approvalCode : undefined;
  return { access, setAccess, pending, error, unavailable, waitingCode, throughAccount, allow };
}

export function IncomingWorkerAction({
  actionLabel,
  ...input
}: IncomingWorkerAllowInput & {
  /** The button's words where the card already names the direction; "Allow <machine>" otherwise. */
  actionLabel?: string;
}) {
  const tx = useTx();
  const { hereLabel, coordinatorLabel } = input;
  const { access, setAccess, pending, error, unavailable, waitingCode, allow } =
    useIncomingWorkerAllow(input);
  return (
    <div className="space-y-2">
      {/* A caller's own label already names the direction. */}
      {actionLabel ? null : (
        <p className="text-xs">
          {coordinatorLabel} → {hereLabel}
        </p>
      )}
      <label className="flex flex-wrap items-center gap-2 text-xs">
        {renderRich(tx("Most access for this work{select}"), {
          select: (
            <select
              aria-label={tx("Most access for incoming work")}
              className="min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1"
              value={access}
              disabled={pending || unavailable !== null}
              onChange={(event) => setAccess(event.target.value as StudioFleetWorkerAccess)}
            >
              {FLEET_WORKER_ACCESS_CHOICES.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          ),
        })}
      </label>
      {/* The selects do not save on their own, so the button always shows. */}
      <div className="space-y-1">
        <Button
          size="xs"
          disabled={pending || unavailable !== null}
          data-setup-action=""
          onClick={() => void allow()}
        >
          {pending
            ? tx("Setting up…")
            : (actionLabel ?? tx("Allow {coordinatorLabel}", { coordinatorLabel }))}
        </Button>
        {waitingCode !== undefined ? (
          <InlineDeviceApprovalCode
            environmentId={input.coordinator}
            machine={coordinatorLabel}
            code={waitingCode}
          />
        ) : unavailable ? (
          <p role="status" className="text-xs text-muted-foreground">
            {unavailable}
          </p>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}
