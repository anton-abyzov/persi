import type {
  MachineResourceAccountRow,
  MachineResourceSnapshot,
} from "@specweave-studio/contracts";
import type { ReactNode } from "react";

import { type TranslatePhrase, useTx } from "../../i18n";
import { accountInitial } from "../account/signInAddress";
import {
  formatCoreValue,
  formatGigabyteValue,
  formatShare,
  type LeaderboardSort,
} from "./machineResources.logic";
import { ShareLine } from "./ResourceMeter";

interface AccountRowView {
  readonly key: string;
  readonly kind: "account" | "user" | "rest";
  readonly name: string;
  readonly sub: string | null;
  readonly current: boolean;
  readonly row: MachineResourceAccountRow;
}

/** What each row of the table says. */
function accountRowViews(
  rows: ReadonlyArray<MachineResourceAccountRow>,
  tx: TranslatePhrase,
): ReadonlyArray<AccountRowView> {
  return rows.map((row, index): AccountRowView => {
    if (row.accountId !== undefined) {
      const name = row.name ?? row.email;
      return {
        key: `account:${row.accountId}`,
        kind: "account",
        name: name ?? tx(row.removed === true ? "Removed account" : "Persi account"),
        sub: row.name !== undefined && row.email !== undefined ? row.email : null,
        current: row.current === true,
        row,
      };
    }
    if (row.uid !== undefined) {
      return {
        key: `user:${row.uid}`,
        kind: "user",
        name: row.name ?? String(row.uid),
        sub: tx("Another user of this computer · estimate"),
        current: false,
        row,
      };
    }
    return {
      key: `rest:${index}`,
      kind: "rest",
      name: tx("Everything else"),
      sub: tx("Other apps, the system and what could not be read"),
      current: false,
      row,
    };
  });
}

/**
 * CPU and memory by account on this computer (2005 AC-10). The server sends rows only when the
 * computer has two or more Persi accounts or other people are busy on it.
 */
export function AccountBreakdown(props: {
  readonly snapshot: MachineResourceSnapshot;
  readonly sort: LeaderboardSort;
}): ReactNode {
  const tx = useTx();
  const rows = props.snapshot.byAccount;
  if (rows === undefined || rows.length === 0) return null;
  const { totals } = props.snapshot;
  const capacity = props.sort === "cpu" ? totals.cpuCount : totals.memoryTotalBytes;
  // The server fits these rows to the machine's total by its own rule (accounts and users
  // first, the rest is what remains), so each percent is the row's own cores or GB over the
  // machine. When more is attributed than the machine has, it can differ from the bars.
  const shareOf = (value: number, whole: number) =>
    formatShare(whole > 0 ? Math.min(1, value / whole) : null);
  return (
    <section className="mr-acct" aria-labelledby="mr-acct-title">
      <h3 id="mr-acct-title">{tx("By account")}</h3>
      <p className="mr-muted">
        {tx(
          "Each Persi account on this computer, other people signed in to it, and the rest. The rows add up to the machine's total.",
        )}
      </p>
      <table className="mr-lb-table">
        <thead>
          <tr>
            <th scope="col">{tx("Account")}</th>
            <th scope="col" className="mr-lb-r">
              {tx("CPU, cores")}
            </th>
            <th scope="col" className="mr-lb-r">
              {tx("RAM, GB")}
            </th>
          </tr>
        </thead>
        <tbody>
          {accountRowViews(rows, tx).map((view) => {
            const value = props.sort === "cpu" ? view.row.cpuCores : view.row.memoryBytes;
            const share = capacity > 0 ? Math.min(1, value / capacity) : 0;
            return (
              <tr key={view.key} className="mr-acct-row" data-kind={view.kind}>
                <td>
                  <span className="mr-acct-who">
                    {view.kind === "rest" ? (
                      <span className="mr-acct-avatar" aria-hidden />
                    ) : (
                      <span className="mr-acct-avatar" aria-hidden>
                        {accountInitial(view.name)}
                      </span>
                    )}
                    <span className="mr-lb-label">{view.name}</span>
                    {view.current ? (
                      <span className="mr-badge" data-badge="persi">
                        {tx("This account")}
                      </span>
                    ) : null}
                  </span>
                  {view.sub === null ? null : <span className="mr-lb-sub">{view.sub}</span>}
                  {share >= 0.005 ? (
                    <span
                      className="mr-lb-share mr-seg"
                      data-kind={view.kind === "account" ? "app" : "other"}
                      style={{ width: `${(share * 100).toFixed(1)}%` }}
                      aria-hidden
                    />
                  ) : null}
                </td>
                <td className="mr-lb-r mr-num">
                  {formatCoreValue(view.row.cpuCores)}
                  <ShareLine share={shareOf(view.row.cpuCores, totals.cpuCount)} />
                </td>
                <td className="mr-lb-r mr-num">
                  {formatGigabyteValue(view.row.memoryBytes)}
                  <ShareLine share={shareOf(view.row.memoryBytes, totals.memoryTotalBytes)} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
