import type { EnvironmentId } from "@specweave-studio/contracts";
import { mergeMachineShare } from "@specweave-studio/shared/usageMachineShare";
import { useMemo } from "react";

import type { EnvironmentUsageStatus } from "../../../state/usage";
import type { SharePeriod } from "../machines/machineShareView";
import { useMachineReports } from "../machines/useMachineReports";
import { UsageAccounts } from "./UsageAccounts";
import { buildAccountsOverview, safeMachineNames } from "./accountsModel";

/**
 * Usage > Accounts with live data. It reads every machine, whatever the page
 * selects: who shares an account, and whether a login is certain, is only
 * known over all of them. The page's machines then narrow the list.
 */
export function UsageAccountsSection({
  selectedEnvironmentIds,
  usage,
  refreshKey,
  now,
  range,
  rangeLabel,
  drivers,
  onDriversChange,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly usage: readonly EnvironmentUsageStatus[];
  readonly refreshKey: number;
  readonly now: number;
  readonly range: { readonly sinceDay: string; readonly untilDay: string };
  readonly rangeLabel: string;
  readonly drivers: ReadonlySet<string>;
  readonly onDriversChange: (drivers: ReadonlySet<string>) => void;
}) {
  const { sinceDay, untilDay } = range;
  const period = useMemo<SharePeriod>(
    () => ({ kind: "custom", sinceDay, untilDay }),
    [sinceDay, untilDay],
  );
  const { presentations, identities, inputs, machineStates, retry } = useMachineReports({
    selectedEnvironmentIds: null,
    usage,
    refreshKey,
    now,
    range,
    period,
    withHistory: false,
  });
  const overview = useMemo(
    () =>
      buildAccountsOverview({
        machines: inputs.map((input) => {
          const presentation = presentations.get(input.machineId as EnvironmentId);
          return {
            machineId: input.machineId,
            name: input.name,
            connected: presentation?.connection.phase === "connected",
            providers: presentation?.serverConfig?.providers ?? [],
            usageLimitSources: presentation?.serverConfig?.usageLimitSources,
            report: input.report,
            state: machineStates.get(input.machineId),
          };
        }),
        share: mergeMachineShare(inputs, { sinceDay, untilDay, periodEndMs: now }),
        now,
      }),
    [inputs, presentations, machineStates, sinceDay, untilDay, now],
  );
  const names = useMemo(() => safeMachineNames(inputs), [inputs]);
  const named = (kinds: readonly string[]) =>
    inputs
      .filter((input) => kinds.includes(machineStates.get(input.machineId)?.kind ?? ""))
      .map((input) => names.get(input.machineId) ?? input.name);
  return (
    <UsageAccounts
      overview={overview}
      identityOf={identities}
      now={now}
      rangeLabel={rangeLabel}
      drivers={drivers}
      onDriversChange={onDriversChange}
      machineIds={selectedEnvironmentIds}
      reading={named(["reading", "updating"])}
      failed={named(["failed"])}
      onRetry={retry}
    />
  );
}
