// @vitest-environment jsdom
import type { UsageDay } from "@specweave-studio/contracts";
import type { ShareReport } from "@specweave-studio/shared/usageMachineShare";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { buildSubscriptionViews } from "./machineShareView";
import { SubscriptionCard } from "./UsageMachines";

const HOUR = 60 * 60 * 1000;
const now = Date.parse("2026-11-19T12:00:00.000Z");
const A = "claudeAgent:ann@example.com";
const cell = (costUsd: number) =>
  ({
    day: "2026-11-18" as UsageDay,
    accountKey: A,
    model: "m",
    origin: "native",
    tokens: 100,
    costUsd,
    requests: 1,
    unpricedRequests: 0,
    sessions: 1,
  }) as const;
const report = {
  version: 1,
  readAt: "2026-11-19T11:30:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-11-01" as UsageDay,
  untilDay: "2026-11-19" as UsageDay,
  accounts: [{ accountKey: A, driver: "claudeAgent", identity: "recorded", signedIn: true }],
  sources: [],
  projects: [],
  cells: [{ ...cell(40), origin: "app" }],
  hourly: [],
  hourlySinceMs: now - 14 * 24 * HOUR,
  otherAccounts: [{ accountId: "acct2", cells: [cell(60)] }],
} as unknown as ShareReport;

describe("SubscriptionCard", () => {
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

  it("lists other accounts on this computer, so its rows add up to the bar", async () => {
    const [view] = buildSubscriptionViews({
      inputs: [{ machineId: "desk", name: "Desk", state: "live", report, heldAccountKeys: [A] }],
      histories: [],
      scopedWindowIds: new Set(),
      period: { kind: "days", days: 7 },
      measure: "cost",
      now,
      timeZone: "UTC",
    });
    await act(() => {
      renderer.render(
        <SubscriptionCard
          view={view!}
          measure="cost"
          unpriced={false}
          identityOf={() => ({ name: "Desk", short: "D", color: "blue" as never })}
          states={new Map()}
          open={false}
          onToggle={() => {}}
        />,
      );
    });
    const rows = [...container.querySelectorAll(".usage-share-machines > li")].map(
      (row) => row.textContent,
    );
    expect(rows).toEqual([
      expect.stringContaining("40%"),
      expect.stringMatching(/Other accounts on this computer.*60%/),
    ]);
  });
});
