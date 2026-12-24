/**
 * Usage by provider account (2005): the address the work was done with, across
 * Claude, Codex, Copilot and the rest. A filter, and a table whose groups add
 * up to the total shown. Machines groups its subscriptions; Cost and Tokens
 * group the summary's buckets with the same picker and table.
 */
import { maskedAccountText } from "@specweave-studio/shared/accountIdentity";
import { accountMaskNumbers } from "@specweave-studio/shared/maskEmail";
import { formatPercent } from "@specweave-studio/shared/usageFormat";
import { type ShareMeasure, measureOf } from "@specweave-studio/shared/usageMachineShare";
import {
  type ProviderAccountFilter,
  groupByProviderAccount,
} from "@specweave-studio/shared/usageProviderAccounts";
import { useMemo } from "react";

import { useTx } from "../../../i18n";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../ui/table";
import type { SubscriptionView } from "./machineShareView";
import { formatMeasure } from "./UsageMachinesCharts";

const ALL = "all";
const UNATTRIBUTED = "unattributed";
// Addresses are never an option value of their own: a prefix keeps them apart from the two above.
const accountValue = (account: string | null) => (account === null ? UNATTRIBUTED : `@${account}`);

function useAccountLabel(accounts: readonly (string | null)[]) {
  const tx = useTx();
  const numbers = useMemo(() => accountMaskNumbers(accounts), [accounts]);
  return (account: string | null) =>
    account === null
      ? tx("Unattributed")
      : (maskedAccountText(account, numbers.get(account)) ?? account);
}

export function ProviderAccountSelect({
  views,
  value,
  onChange,
}: {
  readonly views: readonly SubscriptionView[];
  readonly value: ProviderAccountFilter;
  readonly onChange: (next: ProviderAccountFilter) => void;
}) {
  const accounts = useMemo(
    () => groupByProviderAccount(views, (view) => view.accountKey).map((group) => group.account),
    [views],
  );
  return <ProviderAccountPicker accounts={accounts} value={value} onChange={onChange} />;
}

/** The filter over these accounts (null: unattributed); hidden with fewer than two. */
export function ProviderAccountPicker({
  accounts,
  value,
  onChange,
}: {
  readonly accounts: readonly (string | null)[];
  readonly value: ProviderAccountFilter;
  readonly onChange: (next: ProviderAccountFilter) => void;
}) {
  const tx = useTx();
  const labelOf = useAccountLabel(accounts);
  // One account and nothing chosen: there is nothing to filter by.
  if (accounts.length < 2 && value === null) return null;
  const selected = value === null ? ALL : accountValue(value.account);
  return (
    <Select
      value={selected}
      onValueChange={(next) => {
        if (next === ALL) onChange(null);
        else if (next === UNATTRIBUTED) onChange({ account: null });
        else if (typeof next === "string" && next.startsWith("@"))
          onChange({ account: next.slice(1) });
      }}
    >
      <SelectTrigger aria-label={tx("Provider account")} size="compact" className="w-auto min-w-0">
        <SelectValue>
          {value === null ? tx("All provider accounts") : labelOf(value.account)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value={ALL}>{tx("All provider accounts")}</SelectItem>
        {accounts.map((account) => (
          <SelectItem key={accountValue(account)} value={accountValue(account)}>
            {labelOf(account)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** Each provider account's use, in the page's measure; hidden with fewer than two. */
export function ProviderAccountGroups({
  views,
  measure,
}: {
  readonly views: readonly SubscriptionView[];
  readonly measure: ShareMeasure;
}) {
  const groups = useMemo(
    () =>
      groupByProviderAccount(views, (view) => view.accountKey).map((group) => ({
        account: group.account,
        providers: [...new Set(group.items.map((view) => view.provider))],
        value: group.items.reduce(
          (sum, view) => sum + measureOf(view.subscription.total, measure),
          0,
        ),
      })),
    [views, measure],
  );
  return <ProviderAccountTable groups={groups} format={(value) => formatMeasure(value, measure)} />;
}

export interface ProviderAccountRow {
  /** Null for the unattributed group. */
  readonly account: string | null;
  readonly providers: readonly string[];
  readonly value: number;
  /** What the Total column says; `format(value)` when absent. */
  readonly text?: string;
}

/** Each provider account's use and share of the whole; hidden with fewer than two groups. */
export function ProviderAccountTable({
  groups,
  format,
}: {
  readonly groups: readonly ProviderAccountRow[];
  readonly format: (value: number) => string;
}) {
  const tx = useTx();
  const labelOf = useAccountLabel(groups.map((group) => group.account));
  if (groups.length < 2) return null;
  const whole = groups.reduce((sum, group) => sum + group.value, 0);
  return (
    <div className="flex flex-col gap-3" data-provider-accounts>
      <h3 className="text-sm font-medium text-foreground">{tx("By provider account")}</h3>
      <Table aria-label={tx("By provider account")}>
        <TableHeader>
          <TableRow>
            <TableHead>{tx("Provider account")}</TableHead>
            <TableHead>{tx("Providers")}</TableHead>
            <TableHead className="text-right">{tx("Total")}</TableHead>
            <TableHead className="text-right">{tx("Share of total")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map((group) => (
            <TableRow
              key={accountValue(group.account)}
              data-provider-account={group.account === null ? UNATTRIBUTED : "named"}
            >
              <TableCell className="whitespace-normal [overflow-wrap:anywhere]">
                {labelOf(group.account)}
              </TableCell>
              <TableCell className="whitespace-normal">{group.providers.join(", ")}</TableCell>
              <TableCell className="text-right">
                <span className="tabular-nums">{group.text ?? format(group.value)}</span>
              </TableCell>
              <TableCell className="text-right">
                <span className="tabular-nums">
                  {whole > 0 ? formatPercent(group.value / whole, 0) : ""}
                </span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {groups.some((group) => group.account === null) ? (
        <p className="text-xs text-muted-foreground">
          {tx("Unattributed: no machine could name the address this use ran on.")}
        </p>
      ) : null}
    </div>
  );
}
