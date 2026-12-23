import type { UsageBucket, UsageSummary } from "@specweave-studio/contracts";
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

const summary = (otherAccounts: UsageSummary["otherAccounts"]) =>
  ({ otherAccounts }) as unknown as UsageSummary;

describe("otherAccountUse", () => {
  it("sums each other account across machines under the page's filters", () => {
    const use = otherAccountUse(
      [
        summary([{ accountId: "acct2", buckets: [bucket("claude", 2), bucket("codex", 5)] }]),
        summary([{ accountId: "acct2", name: "Work", buckets: [bucket("claude", 1)] }]),
        summary(undefined),
        null,
      ],
      (entry) => entry.provider === "claude",
    );
    expect(use).toEqual([{ accountId: "acct2", name: "Work", costUsd: 3, tokens: 20 }]);
  });
});
