// @vitest-environment jsdom
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageBucket,
  type UsageSummary,
} from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentUsageStatus } from "../../state/usage";
import { ProviderAccountPicker } from "./machines/ProviderAccounts";
import {
  UsageProviderAccountTable,
  mergeProviderAccountUsage,
  providerAccountsOf,
} from "./UsageProviderAccounts";

const figures = (output: number, costUsd: number) => ({
  totals: {
    uncachedInputTokens: 0,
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

function environment(buckets: readonly UsageBucket[]): EnvironmentUsageStatus {
  const summary: UsageSummary = {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-08-11T12:00:00.000Z",
    timeZone: "UTC",
    sinceDay: UsageDay.make("2026-08-10"),
    untilDay: UsageDay.make("2026-08-11"),
    buckets,
    sources: [
      {
        fingerprint: {
          hostId: "mac",
          provider: "claude",
          resolvedHomePath: "/h/.claude/projects",
          volumeId: "1:2",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 2,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
  return {
    environmentId: EnvironmentId.make("mac"),
    label: "Mac",
    isPending: false,
    canReadDiagnostics: true,
    error: null,
    summary,
    needsCursorKeychainAccess: false,
  };
}

const where = { day: UsageDay.make("2026-08-11"), provider: "claude" as const, model: "fable" };
const split = environment([
  {
    ...where,
    ...figures(30, 3),
    records: 2,
    accounts: [{ account: "ann@example.com", ...figures(10, 1) }, { ...figures(20, 2) }],
  },
]);
const single = environment([{ ...where, ...figures(30, 3), account: "ann@example.com" }]);
const twoNamed = environment([
  {
    ...where,
    ...figures(60, 6),
    records: 3,
    accounts: [
      { account: "ann@example.com", ...figures(10, 1) },
      { account: "bob@example.com", ...figures(30, 3) },
      { ...figures(20, 2) },
    ],
  },
]);

describe("Cost and Tokens by provider account", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
  });

  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("narrows the merge to one account, and its groups add up to the whole", () => {
    const whole = mergeProviderAccountUsage([split], undefined, null);
    const ann = mergeProviderAccountUsage([split], undefined, { account: "ann@example.com" });
    const rest = mergeProviderAccountUsage([split], undefined, { account: null });
    expect([ann.totalTokens, rest.totalTokens]).toEqual([10, 20]);
    expect(ann.totalTokens + rest.totalTokens).toBe(whole.totalTokens);
    expect(ann.costUsd + rest.costUsd).toBeCloseTo(whole.costUsd, 12);
    // One login beside unattributed use is still one account: no filter.
    expect(providerAccountsOf(ann)).toEqual([]);
    expect(
      providerAccountsOf(mergeProviderAccountUsage([twoNamed], undefined, { account: null })),
    ).toEqual(["bob@example.com", "ann@example.com", null]);
  });

  it("shows the table and the filter only with two or more named accounts", async () => {
    const render = (environments: readonly EnvironmentUsageStatus[]) => {
      const merged = mergeProviderAccountUsage(environments, undefined, null);
      return act(() => {
        renderer.render(
          <>
            <ProviderAccountPicker
              accounts={providerAccountsOf(merged)}
              value={null}
              onChange={() => {}}
            />
            <UsageProviderAccountTable merged={merged} metric="tokens" />
          </>,
        );
      });
    };
    await render([single]);
    expect(container.querySelector("[data-provider-accounts]")).toBeNull();
    expect(container.textContent).not.toContain("All provider accounts");

    await render([split]);
    expect(container.querySelector("[data-provider-accounts]")).toBeNull();
    expect(container.textContent).not.toContain("All provider accounts");

    await render([twoNamed]);
    const rows = [...container.querySelectorAll("[data-provider-account]")];
    expect(rows.map((row) => row.getAttribute("data-provider-account"))).toEqual([
      "named",
      "named",
      "unattributed",
    ]);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Claude Code"),
      expect.stringContaining("Claude Code"),
      expect.stringContaining("Unattributed"),
    ]);
    expect(container.textContent).toContain("All provider accounts");

    // Narrowed to one account, the table would list every account under that one's figures.
    const ann = mergeProviderAccountUsage([twoNamed], undefined, { account: "ann@example.com" });
    await act(() => {
      renderer.render(
        <UsageProviderAccountTable
          merged={ann}
          metric="tokens"
          providerAccount={{ account: "ann@example.com" }}
        />,
      );
    });
    expect(container.querySelector("[data-provider-accounts]")).toBeNull();
  });
});
