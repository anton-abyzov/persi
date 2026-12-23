import { describe, expect, it } from "vite-plus/test";

import { groupByProviderAccount, keepsProviderAccount } from "./usageProviderAccounts.ts";

describe("usage by provider account", () => {
  const rows = [
    { accountKey: "claudeAgent:Ann@example.com", cost: 5 },
    { accountKey: "codex:ann@example.com", cost: 3 },
    { accountKey: "acpRegistry:login:octo", cost: 2 },
    { accountKey: "claudeAgent:unknown", cost: 1 },
    { accountKey: "acpRegistry:instance:copilot", cost: 4 },
  ];

  it("groups one address across providers, and keys naming nobody as unattributed", () => {
    const groups = groupByProviderAccount(rows, (row) => row.accountKey);
    const sums = groups.map((group) => [
      group.account,
      group.items.reduce((sum, row) => sum + row.cost, 0),
    ]);
    expect(sums).toEqual([
      ["ann@example.com", 8],
      ["octo", 2],
      [null, 5],
    ]);
    expect(sums.reduce((sum, [, cost]) => sum + (cost as number), 0)).toBe(15);
  });

  it("filters to one account or to the unattributed use", () => {
    const kept = (filter: Parameters<typeof keepsProviderAccount>[0]) =>
      rows.filter((row) => keepsProviderAccount(filter, row.accountKey)).length;
    expect(kept(null)).toBe(5);
    expect(kept({ account: "ann@example.com" })).toBe(2);
    expect(kept({ account: null })).toBe(2);
  });
});
