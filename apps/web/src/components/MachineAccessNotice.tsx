/**
 * The shell's notice about work between the owner's machines (2089): another machine asks to
 * start work here, or this machine's access to another one ends and does not renew. A request
 * grants nothing: Allow… runs the same Allow, with the same question, as Settings > Machines.
 */
import { AuthAccessWriteScope, type EnvironmentId } from "@specweave-studio/contracts";
import type { StudioFleetSnapshot } from "@specweave-studio/contracts/studioFleet";
import * as Schema from "effect/Schema";
import { ArrowRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  actionError,
  beginMachineAction,
  noteMachineActionDone,
  useMachineAction,
  workKey,
} from "./settings/machineAction";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useLocale, useTx } from "../i18n";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import {
  allowStudioFleetWorkers,
  askMachineToAllow,
  declineMachineAsk,
  refreshMachineWorkGrants,
  usePrimaryFleetSnapshot,
  useMachineWorkGrants,
} from "../studio/fleet";
import { fleetWorkersAllowFailure } from "../studio/fleetWorkers";
import { useMachineNicknames } from "../studio/machineNickname";
import { type MachineAccessNews, machineAccessNews } from "./machineAccessNotice.logic";
import { useIncomingWorkerAllow } from "./settings/IncomingWorkerSetup";
import { workAccessResult } from "./settings/machineAccessCopy";
import { serverReaches } from "./settings/machinesSettings.logic";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Button } from "./ui/button";
import { extendRefusal } from "./settings/extendAccess.logic";
import { toastManager } from "./ui/toast";

const HiddenNews = Schema.Array(Schema.String);
const NONE: ReadonlyArray<string> = [];

export function MachineAccessNotice({ onOpenMachines }: { readonly onOpenMachines: () => void }) {
  const here = usePrimaryEnvironmentId();
  const canManage = useEnvironmentScope(here, AuthAccessWriteScope);
  if (here === null || !canManage) return null;
  return <PrimaryMachineAccessNotice here={here} onOpenMachines={onOpenMachines} />;
}

function PrimaryMachineAccessNotice({
  here,
  onOpenMachines,
}: {
  readonly here: EnvironmentId;
  readonly onOpenMachines: () => void;
}) {
  const snapshot = usePrimaryFleetSnapshot(here);
  const [stored, setStored] = useLocalStorage(
    `studio:machine-access-notice-hidden:v1:${here}`,
    NONE,
    HiddenNews,
  );
  // Answered in this window: gone at once, before the next read of the list says so.
  const [answered, setAnswered] = useState<ReadonlyArray<string>>(NONE);
  const news = machineAccessNews(snapshot, new Set([...stored, ...answered]), Date.now());
  if (!snapshot || news === null) return null;
  if (news.kind === "asked")
    return (
      <AskedNotice
        key={news.ask.id}
        here={here}
        ask={news.ask}
        snapshot={snapshot}
        onOpenMachines={onOpenMachines}
        onAnswered={() => setAnswered((ids) => [...ids, news.ask.id])}
      />
    );
  return (
    <EndingNotice
      key={news.key}
      here={here}
      news={news}
      onOpenMachines={onOpenMachines}
      onHide={() => setStored((keys) => [...keys, news.key].slice(-20))}
      onAsked={() => setAnswered((ids) => [...ids, news.key])}
    />
  );
}

function useNames(here: EnvironmentId) {
  const name = useMachineNicknames();
  const { environments } = useEnvironments();
  const labelOf = (id: EnvironmentId) =>
    environments.find((entry) => entry.environmentId === id)?.label;
  return {
    environments,
    hereLabel: name(here, labelOf(here) ?? "this machine"),
    nameOf: (id: EnvironmentId, fallback: string) => name(id, labelOf(id) ?? fallback),
  };
}

function AskedNotice({
  here,
  ask,
  snapshot,
  onOpenMachines,
  onAnswered,
}: {
  readonly here: EnvironmentId;
  readonly ask: Extract<MachineAccessNews, { kind: "asked" }>["ask"];
  readonly snapshot: StudioFleetSnapshot;
  readonly onOpenMachines: () => void;
  readonly onAnswered: () => void;
}) {
  const tx = useTx();
  const locale = useLocale();
  const { environments, hereLabel, nameOf } = useNames(here);
  const machine = snapshot.machines.find((entry) => entry.environmentId === ask.environmentId);
  const environment = environments.find((entry) => entry.environmentId === ask.environmentId);
  const there = nameOf(ask.environmentId, machine?.label ?? ask.environmentId);
  const grants = useMachineWorkGrants(here);
  const [declining, setDeclining] = useState(false);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const { pending, error, unavailable, allow } = useIncomingWorkerAllow({
    here,
    coordinator: ask.environmentId,
    previous: grants.snapshot?.grants.find(
      (grant) => grant.coordinatorEnvironmentId === ask.environmentId,
    ),
    hereLabel,
    coordinatorLabel: there,
    connected: environment?.connection?.phase === "connected",
    coordinatorFleetId: machine?.id,
    serverReaches: serverReaches(machine),
    accountJoin:
      environment?.serverConfig?.environment.capabilities.fleetAccountJoinWorkers === true,
    onGranted: (grant) => {
      // Settings > Machines may be open behind this notice.
      refreshMachineWorkGrants(here);
      toastManager.add({
        type: "success",
        ...workAccessResult(there, hereLabel, grant, locale, tx),
      });
      onAnswered();
    },
  });
  const decline = async () => {
    const operation = beginMachineAction(workKey(ask.environmentId, here), "decline");
    if (!operation) return;
    operation.watch(setDeclineError);
    setDeclining(true);
    setDeclineError(null);
    try {
      await declineMachineAsk(here, ask.environmentId, ask.id);
      onAnswered();
    } catch (failure) {
      setDeclineError(actionError(failure));
    } finally {
      operation.finish();
      setDeclining(false);
    }
  };
  const busy = pending || declining;
  return (
    <Notice
      kind="asked"
      title={tx("{from} asks to start work on {to}", { from: there, to: hereLabel })}
      problem={error ?? declineError}
      actions={
        <>
          {unavailable === null && grants.snapshot && !grants.failed && !grants.loading ? (
            <Button size="xs" disabled={busy} onClick={() => void allow()} data-access-allow="">
              {pending && !declining ? tx("Setting up…") : tx("Allow…")}
            </Button>
          ) : (
            <Button size="xs" disabled={busy} onClick={onOpenMachines}>
              {tx("Open Machines")}
            </Button>
          )}
          <NotNow working={declining} disabled={busy} onClick={() => void decline()} />
        </>
      }
    >
      {tx("Its agents could then start threads on {here}. Nothing changes until you allow it.", {
        here: hereLabel,
      })}
      {unavailable === null ? null : ` ${unavailable}`}
    </Notice>
  );
}

function EndingNotice({
  here,
  news,
  onOpenMachines,
  onHide,
  onAsked,
}: {
  readonly here: EnvironmentId;
  readonly news: Extract<MachineAccessNews, { kind: "ending" | "ended" }>;
  readonly onOpenMachines: () => void;
  readonly onHide: () => void;
  readonly onAsked: () => void;
}) {
  const tx = useTx();
  const locale = useLocale();
  const { hereLabel, nameOf } = useNames(here);
  const there = nameOf(news.machine.environmentId, news.machine.label);
  const key = workKey(here, news.machine.environmentId);
  const asking = !!useMachineAction(key);
  const [error, setError] = useState<string | null>(null);
  const level = news.machine.workers?.access;
  const canExtend = news.canExtend && level != null;
  const extend = async () => {
    if (!canExtend) return;
    const operation = beginMachineAction(key, "allow");
    if (!operation) return;
    operation.watch(setError);
    setError(null);
    try {
      const { workers } = await allowStudioFleetWorkers(here, {
        id: news.machine.id,
        access: level,
      });
      const failure = fleetWorkersAllowFailure(workers, there, tx);
      setError(failure);
      if (!failure)
        toastManager.add({
          type: "success",
          ...workAccessResult(
            hereLabel,
            there,
            workers,
            locale,
            tx,
            true,
            news.machine.workers ?? null,
          ),
        });
      if (!failure) noteMachineActionDone(key, workers.expiresAt);
    } catch (failure) {
      setError(extendRefusal(failure, tx) ?? actionError(failure));
    } finally {
      operation.finish();
    }
  };
  const date = new Date(news.expiresAt).toLocaleDateString(locale, {
    month: "long",
    day: "numeric",
  });
  const ask = async () => {
    const operation = beginMachineAction(key, "ask");
    if (!operation) return;
    operation.watch(setError);
    setError(null);
    try {
      await askMachineToAllow(here, news.machine.environmentId);
      toastManager.add({
        type: "success",
        title: tx("{from} asks to start work on {to}", { from: hereLabel, to: there }),
        description: tx("Choose Allow… on {there}. Its card in Settings > Machines follows it.", {
          there,
        }),
      });
      onAsked();
    } catch (failure) {
      setError(actionError(failure));
    } finally {
      operation.finish();
    }
  };
  return (
    <Notice
      kind={news.kind}
      title={
        news.kind === "ended"
          ? tx("{here} can't start work on {there} any more", { here: hereLabel, there })
          : tx("{here} can start work on {there} only until {date}", {
              here: hereLabel,
              there,
              date,
            })
      }
      problem={error}
      actions={
        <>
          {canExtend ? (
            <Button
              size="xs"
              disabled={asking}
              aria-label={tx("Extend {here}'s access to {there}", { here: hereLabel, there })}
              onClick={() => void extend()}
              data-access-extend=""
            >
              {asking ? tx("Saving…") : tx("Extend")}
            </Button>
          ) : news.canAsk ? (
            <Button size="xs" disabled={asking} onClick={() => void ask()} data-access-ask="">
              {asking ? tx("Asking…") : tx("Ask {there}", { there })}
            </Button>
          ) : (
            <Button size="xs" onClick={onOpenMachines}>
              {tx("Open Machines")}
            </Button>
          )}
          <NotNow disabled={asking} onClick={onHide} />
        </>
      }
    >
      {news.kind === "ended"
        ? tx("Its access ran out {date}.", { date })
        : tx("This access does not renew by itself.")}{" "}
      {canExtend
        ? null
        : news.canAsk
          ? tx("Ask {there}, then choose Allow… there.", { there })
          : tx("On {there}, open Settings > Machines and choose Allow… on {here}'s card.", {
              there,
              here: hereLabel,
            })}
    </Notice>
  );
}

function NotNow({
  disabled,
  onClick,
  working,
}: {
  disabled: boolean;
  onClick: () => void;
  working?: boolean;
}) {
  const tx = useTx();
  return (
    <Button size="xs" variant="outline" disabled={disabled} onClick={onClick} data-access-later="">
      {working ? tx("Saving…") : tx("Not now")}
    </Button>
  );
}

function Notice({
  kind,
  title,
  problem,
  actions,
  children,
}: {
  readonly kind: MachineAccessNews["kind"];
  readonly title: string;
  readonly problem: string | null;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  const tx = useTx();
  return (
    <Alert
      variant={kind === "asked" ? "info" : "warning"}
      surface="glass"
      role="status"
      controlAlignment="first-line"
      className="pointer-events-auto w-full"
      data-machine-access-notice={kind}
    >
      <ArrowRightIcon />
      <AlertTitle className="break-words">{title}</AlertTitle>
      <AlertDescription>
        <span>{children}</span>
        {problem ? (
          <span role="alert" className="text-destructive-foreground">
            {tx(problem)}
          </span>
        ) : null}
        <span className="flex flex-wrap gap-2">{actions}</span>
      </AlertDescription>
    </Alert>
  );
}
