import type { EnvironmentId } from "@specweave-studio/contracts";
import { useMemo, useState } from "react";

import type { EnvironmentUsageStatus } from "../../../state/usage";
import { UsageMachines } from "./UsageMachines";
import { buildAccountGrid } from "./machineAccountGridModel";
import { type SharePeriod, VIEWER_TIME_ZONE, buildSubscriptionViews } from "./machineShareView";
import { useMachineReports } from "./useMachineReports";
import { accountProviderKeyResolver } from "../usageProviderFilter";

/**
 * Usage > Machines with live data: asks every selected machine what it
 * recorded, keeps each answer for when the machine is out of reach, and lets a
 * machine too old to answer stand in with the usage summary the page has.
 */
export function UsageMachinesSection({
  selectedEnvironmentIds,
  usage,
  refreshKey,
  now,
  range: pageRange,
  rangeLabel,
  drivers,
}: {
  /** Null selects every machine. */
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  /** The page's usage summaries, for machines that cannot send a report yet. */
  readonly usage: readonly EnvironmentUsageStatus[];
  readonly refreshKey: number;
  readonly now: number;
  /** The page range (1456); Machines reads it unless the reset window is picked. */
  readonly range: { readonly sinceDay: string; readonly untilDay: string };
  readonly rangeLabel: string;
  readonly drivers: ReadonlySet<string>;
}) {
  const [followReset, setFollowReset] = useState(false);
  const period = useMemo<SharePeriod>(
    () =>
      followReset
        ? { kind: "reset" }
        : { kind: "custom", sinceDay: pageRange.sinceDay, untilDay: pageRange.untilDay },
    [followReset, pageRange.sinceDay, pageRange.untilDay],
  );
  const { presentations, identities, inputs, machineStates, histories, retry } = useMachineReports({
    selectedEnvironmentIds,
    usage,
    refreshKey,
    now,
    range: pageRange,
    period,
    withHistory: true,
  });

  const scopedWindowIds = useMemo(() => {
    const ids = new Set<string>();
    for (const presentation of presentations.values()) {
      for (const provider of presentation.serverConfig?.providers ?? []) {
        for (const window of provider.usageLimits?.windows ?? []) {
          if (window.modelScope !== undefined) ids.add(window.id);
        }
      }
    }
    return ids;
  }, [presentations]);

  const providerKeyOf = useMemo(
    () =>
      accountProviderKeyResolver(
        [...presentations.values()].flatMap(
          (presentation) => presentation.serverConfig?.providers ?? [],
        ),
      ),
    [presentations],
  );

  // The report includes extra days for switching periods. Reset boundaries differ by account.
  const resetUsage = useMemo(() => {
    if (!followReset) return undefined;
    const views = buildSubscriptionViews({
      inputs,
      histories,
      scopedWindowIds,
      period,
      measure: "tokens",
      now,
      timeZone: VIEWER_TIME_ZONE,
    });
    return views.flatMap(({ accountKey, subscription }) =>
      subscription.machines.map((machine) => ({
        machineId: machine.machineId,
        accountKey,
        ...machine.total,
      })),
    );
  }, [followReset, inputs, histories, scopedWindowIds, period, now]);

  const grid = useMemo(
    () =>
      buildAccountGrid({
        machines: inputs.map((input) => {
          const presentation = presentations.get(input.machineId as EnvironmentId);
          return {
            machineId: input.machineId,
            name: input.name,
            online: presentation?.connection.phase === "connected",
            providers: presentation?.serverConfig?.providers ?? [],
            report: input.report,
          };
        }),
        drivers,
        sinceDay: pageRange.sinceDay,
        untilDay: pageRange.untilDay,
        resetUsage,
      }),
    [inputs, presentations, drivers, pageRange.sinceDay, pageRange.untilDay, resetUsage],
  );

  return (
    <UsageMachines
      inputs={inputs}
      machineStates={machineStates}
      grid={grid}
      providerKeyOf={providerKeyOf}
      histories={histories}
      scopedWindowIds={scopedWindowIds}
      identityOf={identities}
      now={now}
      period={period}
      pageRangeLabel={rangeLabel}
      onFollowResetChange={setFollowReset}
      drivers={drivers}
      onRetry={retry}
    />
  );
}
