import type { EnvironmentId, ProviderDriverKind } from "@specweave-studio/contracts";
import type { LimitAccount, LimitPool } from "@specweave-studio/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { accountCensus } from "./UsageLimitsAccounts";

const driver = "antigravity" as ProviderDriverKind;

function account(key: string, machines: readonly string[], unidentified = false): LimitAccount {
  return {
    key,
    driver,
    displayName: null,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: machines.map((label) => ({ environmentId: label as EnvironmentId, label })),
    sourceLabel: null,
    offline: false,
    redeem: null,
    limits: { checkedAt: "2026-12-17T12:00:00.000Z", windows: [] },
    ...(unidentified ? { unidentified: true as const } : {}),
  };
}

const pool = (accounts: readonly LimitAccount[]): LimitPool => ({ driver, accounts, windows: [] });

describe("accountCensus", () => {
  it("counts one account read on five machines once", () => {
    expect(accountCensus(pool([account("a", ["m1", "m2", "m3", "m4", "m5"])]), [])).toBe(
      "1 account · 5 machines",
    );
  });

  it("does not call five sign-ins with no account named five accounts", () => {
    const unnamed = ["m1", "m2", "m3", "m4", "m5"].map((name) => account(name, [name], true));
    expect(accountCensus(pool(unnamed), [])).toBe(
      "5 sign-ins with no account named · 5 machines",
    );
  });

  it("counts named accounts and unnamed sign-ins apart", () => {
    expect(
      accountCensus(
        pool([account("a", ["m1", "m2"]), account("b", ["m3"]), account("m4", ["m4"], true)]),
        [],
      ),
    ).toBe("2 accounts pooled, 1 sign-in with no account named · 4 machines");
  });
});
