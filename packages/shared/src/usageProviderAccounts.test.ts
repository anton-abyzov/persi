import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageBucket,
  type UsageDay,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type EnvironmentUsage, mergeUsage } from "./usageMerge.ts";
import {
  bucketAccountParts,
  groupByProviderAccount,
  keepsProviderAccount,
  narrowBucketToProviderAccount,
} from "./usageProviderAccounts.ts";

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

describe("summary buckets by provider account", () => {
  const figures = (output: number, costUsd: number) => ({
    totals: {
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: output,
      reasoningTokens: 0,
    },
    costUsd,
    cacheSavingsUsd: 0,
    costSource: "modelPriced" as const,
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  });
  const bucket = (
    output: number,
    costUsd: number,
    split: Pick<UsageBucket, "account" | "accounts"> = {},
  ): UsageBucket => ({
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-fable-5",
    ...figures(output, costUsd),
    ...split,
  });
  const summary = (host: string, buckets: readonly UsageBucket[]): EnvironmentUsage => ({
    environmentId: host as EnvironmentId,
    label: host,
    summary: {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: "2026-08-07T00:00:00.000Z",
      timeZone: "UTC",
      sinceDay: "2026-08-01" as UsageDay,
      untilDay: "2026-08-31" as UsageDay,
      buckets,
      sources: [
        {
          fingerprint: {
            hostId: host,
            provider: "claude",
            resolvedHomePath: "/h/.claude/projects",
            volumeId: `vol-${host}`,
          },
          status: "ok",
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
        },
      ],
      pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
      scanDurationMs: 1,
    },
  });
  // A split bucket on one machine, a one-account bucket on another, and one from an old server.
  const environments = [
    summary("mac", [
      {
        ...bucket(30, 0.3, {
          accounts: [{ account: "ann@example.com", ...figures(10, 0.1) }, { ...figures(20, 0.2) }],
        }),
        // The parts' own figures added up: two records of ten input tokens each.
        totals: { ...figures(30, 0.3).totals, uncachedInputTokens: 20 },
        records: 2,
      },
    ]),
    summary("linux", [bucket(40, 0.4, { account: "bob@example.com" })]),
    summary("old", [bucket(50, 0.5)]),
  ];

  it("names every part of a bucket, and an unsplit bucket as one part", () => {
    expect(
      bucketAccountParts(environments[0]!.summary.buckets[0]!).map((part) => [
        part.account,
        part.bucket.totals.outputTokens,
        part.bucket.day,
      ]),
    ).toEqual([
      ["ann@example.com", 10, "2026-08-07"],
      [null, 20, "2026-08-07"],
    ]);
    expect(bucketAccountParts(bucket(5, 0)).map((part) => part.account)).toEqual([null]);
    expect(
      narrowBucketToProviderAccount(environments[1]!.summary.buckets[0]!, { account: null }),
    ).toBeNull();
  });

  it("keeps the split across machines, and the groups add up to the merge", () => {
    const merged = mergeUsage(environments, USAGE_CONTRACT_VERSION);
    const groups = merged.providerAccounts ?? [];
    expect(groups.map((group) => [group.account, group.totalTokens])).toEqual([
      ["bob@example.com", 50],
      ["ann@example.com", 20],
      [null, 90],
    ]);
    expect(groups.reduce((sum, group) => sum + group.totalTokens, 0)).toBe(merged.totalTokens);
    expect(groups.reduce((sum, group) => sum + group.costUsd, 0)).toBeCloseTo(merged.costUsd, 12);
    expect(groups.reduce((sum, group) => sum + group.records, 0)).toBe(merged.records);

    // Narrowed, each account's merge is its group, and the groups' merges add up again.
    for (const group of groups) {
      const narrowed = mergeUsage(environments, USAGE_CONTRACT_VERSION, {
        providerAccount: { account: group.account },
      });
      expect(narrowed.totalTokens).toBe(group.totalTokens);
      expect(narrowed.costUsd).toBeCloseTo(group.costUsd, 12);
      expect(narrowed.models[0]?.totalTokens).toBe(group.totalTokens);
      expect(narrowed.providerAccounts).toEqual(groups);
    }
  });
});
