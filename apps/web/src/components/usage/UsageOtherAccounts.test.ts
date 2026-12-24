import type { UsageBucket, UsageSummary } from "@specweave-studio/contracts";
import type { EnvironmentUsage } from "@specweave-studio/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { otherAccountUse } from "./UsageOtherAccounts";

const bucket = (provider: UsageBucket["provider"], costUsd: number) =>
  ({
    day: "2026-12-01",
    provider,
    model: "m",
    totals: {
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  }) as unknown as UsageBucket;

const source = (provider: UsageBucket["provider"], host: string, readAt = 0) => ({
  fingerprint: { hostId: host, provider, resolvedHomePath: `/home/${provider}`, volumeId: "1:2" },
  status: "ok",
  distinctSessions: 1,
  readAt,
});

const environment = (
  id: string,
  host: string,
  otherAccounts: UsageSummary["otherAccounts"],
  readAt = "2026-12-01T00:00:00Z",
) =>
  ({
    environmentId: id,
    label: id,
    summary: {
      readAt,
      sources: [source("claude", host), source("codex", host)],
      buckets: [],
      otherAccounts,
    },
  }) as unknown as EnvironmentUsage;

describe("otherAccountUse", () => {
  it("keeps each machine's other accounts apart under the page's filters", () => {
    const use = otherAccountUse(
      [
        environment("a", "host-a", [
          { accountId: "acct2", buckets: [bucket("claude", 2), bucket("codex", 5)] },
        ]),
        environment("b", "host-b", [
          { accountId: "acct2", name: "Work", buckets: [bucket("claude", 1)] },
        ]),
        environment("c", "host-c", undefined),
      ],
      (entry) => entry.provider === "claude",
    );
    // `acct2` on one computer is not `acct2` on another.
    expect(use).toEqual([
      { accountId: "acct2", name: null, costUsd: 2, tokens: 10 },
      { accountId: "acct2", name: "Work", costUsd: 1, tokens: 10 },
    ]);
  });

  it("counts a folder two environments read once", () => {
    const other = [{ accountId: "acct2", buckets: [bucket("claude", 2)] }];
    const use = otherAccountUse([
      environment("a", "host-a", other, "2026-12-01T00:00:00Z"),
      environment("b", "host-a", other, "2026-12-01T00:01:00Z"),
    ]);
    expect(use).toEqual([{ accountId: "acct2", name: null, costUsd: 2, tokens: 10 }]);
  });
});
