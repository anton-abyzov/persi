import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type UsageLimitHistorySeries,
  type UsageMachineReport,
} from "@specweave-studio/contracts";
import { useAtomValue } from "@effect/atom-react";
import { usageAccountKey } from "@specweave-studio/shared/usageAccountKey";
import {
  type ShareMachineInput,
  shareMachineInput,
} from "@specweave-studio/shared/usageMachineShare";
import { useEffect, useMemo, useRef, useState } from "react";

import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentsWithScope } from "../../../state/session";
import type { EnvironmentUsageStatus } from "../../../state/usage";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useMachineIdentities } from "../../../studio/machineIdentity";
import { readMachineReportCache, saveMachineReports } from "./machineReportCache";
import { type SharePeriod, VIEWER_TIME_ZONE, reportRange } from "./machineShareView";
import { keptCoversStart } from "./keptReport";
import { machineReadState } from "./machineReadState";
import {
  keptMayStandIn,
  type MachineAnswer,
  type MachineReadRound,
  settleReadRound,
  startReadRound,
} from "./machineReadRound";

const EMPTY_SET: ReadonlySet<string> = new Set();

type Answer = MachineAnswer;

/**
 * What every selected machine recorded, for Usage > Machines and Usage >
 * Accounts: asks each one, keeps each answer for when the machine is out of
 * reach, and lets a machine too old to answer stand in with its usage summary.
 */
export function useMachineReports({
  selectedEnvironmentIds,
  usage,
  refreshKey,
  now,
  range: pageRange,
  period,
  withHistory,
}: {
  /** Null selects every machine. */
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  /** The page's usage summaries, for machines that cannot send a report yet. */
  readonly usage: readonly EnvironmentUsageStatus[];
  readonly refreshKey: number;
  readonly now: number;
  /** The page range (1456); a kept report must reach back to its start. */
  readonly range: { readonly sinceDay: string; readonly untilDay: string };
  /** The page range, or each limit's own reset window. */
  readonly period: SharePeriod;
  /** Also read each machine's limit history, which only Machines shows. */
  readonly withHistory: boolean;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const identities = useMachineIdentities();
  const followReset = period.kind === "reset";
  // Answers for one range. A refresh keeps them while the new round reads; each machine's
  // answer lands on its own, and one from an older round is dropped.
  const [read, setRead] = useState<MachineReadRound | null>(null);
  const round = useRef(0);
  const [retryKey, setRetryKey] = useState(0);
  const [histories, setHistories] = useState<ReadonlyArray<ReadonlyArray<UsageLimitHistorySeries>>>(
    [],
  );
  const readReport = useAtomCommand(serverEnvironment.usageMachineReport, {
    reportFailure: false,
    reportDefect: false,
  });
  const readHistory = useAtomCommand(serverEnvironment.usageLimitHistory, {
    reportFailure: false,
    reportDefect: false,
  });

  const machineIds = useMemo(
    () =>
      [...presentations.keys()]
        .filter((id) => selectedEnvironmentIds === null || selectedEnvironmentIds.has(id))
        .sort(),
    [presentations, selectedEnvironmentIds],
  );
  const requested = useMemo(
    () => machineIds.map((environmentId) => ({ environmentId })),
    [machineIds],
  );
  const permitted = useEnvironmentsWithScope(requested, AuthDiagnosticsReadScope);
  const range = reportRange(period, now, VIEWER_TIME_ZONE);
  // Answers only stand for the range they were read for; a new range shows loading until its own arrive.
  const rangeKey = `${range.sinceDay}|${range.untilDay}`;
  const current = read?.rangeKey === rangeKey ? read : null;
  const answers = current?.answers ?? null;
  const reading = current?.reading ?? EMPTY_SET;
  // Only machines that can answer are asked; the key changes when one joins or leaves.
  const askKey = machineIds
    .filter((id) => {
      const presentation = presentations.get(id);
      return (
        permitted.has(id) &&
        presentation?.connection.phase === "connected" &&
        presentation.serverConfig?.environment.capabilities.usageMachineReport === true
      );
    })
    .join("\n");
  const historyKey = machineIds
    .filter((id) => withHistory && presentations.get(id)?.connection.phase === "connected")
    .join("\n");

  useEffect(() => {
    const ids = askKey === "" ? [] : (askKey.split("\n") as EnvironmentId[]);
    const key = `${range.sinceDay}|${range.untilDay}`;
    const mine = (round.current += 1);
    // Reads still in flight after unmount neither land nor overwrite a newer saved report.
    let live = true;
    // A refresh of the same range keeps what is shown until each machine answers again.
    setRead((previous) => startReadRound(previous, { rangeKey: key, round: mine, ids }));
    for (const environmentId of ids) {
      void Promise.resolve(
        readReport({
          environmentId,
          input: {
            sinceDay: range.sinceDay as UsageMachineReport["sinceDay"],
            untilDay: range.untilDay as UsageMachineReport["untilDay"],
            timeZone: VIEWER_TIME_ZONE,
          },
        }),
      )
        .then((result): Answer =>
          // Only an answer for exactly this range counts as live.
          result?._tag === "Success" &&
          result.value.sinceDay === range.sinceDay &&
          result.value.untilDay === range.untilDay
            ? { kind: "report", report: result.value }
            : { kind: "failed" },
        )
        .catch((): Answer => ({ kind: "failed" }))
        .then((answer) => {
          if (!live || round.current !== mine) return;
          // A failed refresh falls back to the kept report, named as such.
          setRead((previous) =>
            settleReadRound(previous, { round: mine, machineId: environmentId, answer }),
          );
          if (answer.kind === "report") {
            saveMachineReports(new Map([[environmentId, answer.report]]), Date.now());
          }
        });
    }
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- refreshKey and retryKey re-read.
  }, [askKey, range.sinceDay, range.untilDay, readReport, refreshKey, retryKey]);

  useEffect(() => {
    let cancelled = false;
    const ids = historyKey === "" ? [] : (historyKey.split("\n") as EnvironmentId[]);
    void Promise.all(
      ids.map((environmentId) =>
        Promise.resolve(readHistory({ environmentId, input: { sinceHours: 336 } }))
          .then((result) => (result?._tag === "Success" ? result.value.series : []))
          .catch((): readonly UsageLimitHistorySeries[] => []),
      ),
    ).then((next) => {
      if (!cancelled) setHistories(next);
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- refreshKey re-reads on refresh.
  }, [historyKey, readHistory, refreshKey]);

  const asked = useMemo(() => new Set(askKey === "" ? [] : askKey.split("\n")), [askKey]);
  const inputs = useMemo((): readonly ShareMachineInput[] => {
    const cache = readMachineReportCache(now);
    const summaries = new Map(usage.map((entry) => [entry.environmentId as string, entry.summary]));
    return machineIds.map((machineId) => {
      const presentation = presentations.get(machineId);
      const answer = answers?.get(machineId);
      return shareMachineInput({
        machineId,
        name: identities(machineId, presentation?.entry.target.label).name,
        connected: presentation?.connection.phase === "connected",
        canReport: presentation?.serverConfig?.environment.capabilities.usageMachineReport === true,
        permitted: permitted.has(machineId),
        heldAccountKeys: (presentation?.serverConfig?.providers ?? [])
          .filter((provider) => provider.auth.status === "authenticated")
          .map((provider) => usageAccountKey(provider)),
        answer: answer === undefined ? null : answer.kind === "report" ? answer.report : "failed",
        // A kept report stands in only when it starts by the first shown day and reaches into the
        // shown days (its tail may be stale: the merge flags reports built before the period ended),
        // and never while this range is still being read.
        kept: (() => {
          const kept = cache[machineId]?.report ?? null;
          if (kept === null || !keptMayStandIn(answer, asked.has(machineId))) return null;
          if (followReset) return kept;
          return keptCoversStart(kept, pageRange.sinceDay) ? kept : null;
        })(),
        summary: summaries.get(machineId) ?? null,
      });
    });
  }, [
    machineIds,
    presentations,
    identities,
    answers,
    permitted,
    usage,
    now,
    asked,
    range.untilDay,
    followReset,
    pageRange.sinceDay,
    pageRange.untilDay,
  ]);

  const machineStates = useMemo(
    () =>
      new Map(
        inputs.map((input) => [
          input.machineId,
          machineReadState(input, {
            connected:
              presentations.get(input.machineId as EnvironmentId)?.connection.phase === "connected",
            reading: reading.has(input.machineId),
          }),
        ]),
      ),
    [inputs, presentations, reading],
  );

  return {
    presentations,
    identities,
    inputs,
    machineStates,
    histories,
    retry: () => setRetryKey((key) => key + 1),
  };
}
