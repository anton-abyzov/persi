// @vitest-environment jsdom
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderDriverKind,
  UsageLimitSourceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import type { LimitPresentations } from "@specweave-studio/shared/usageLimits";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  replacesBankedNotice,
  expiringFullResets,
  resetExpiryMessage,
  resetExpiryNotices,
  legacyResetExpiryNoticeKey,
  resetExpiryAccounts,
} from "./resetExpiry";
import { ResetCredits } from "../UsageLimits";

vi.mock("../../../notificationConnection", () => ({
  notificationAvailability: () => "granted",
  notificationsConnected: () => true,
}));
vi.mock("../../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../../state/server", () => ({ serverEnvironment: { consumeResetCredit: "consume" } }));
const consume = vi.hoisted(() =>
  vi.fn(async () => ({ _tag: "Success", value: { outcome: "reset" } })),
);
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => consume }));

const now = new Date(2026, 10, 28, 15, 15).getTime();
const hour = 3600000;
const credit = (id: string, offset: number) => ({
  id,
  expiresAt: new Date(now + offset).toISOString(),
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("includes exactly 48 hours and excludes expired and unavailable credits", () => {
  const first = credit("first", 1);
  const last = credit("last", 48 * hour);
  const credits = {
    availableCount: 5,
    fullResetExpiries: [last, credit("later", 48 * hour + 1), first, credit("ended", 0), first],
  };
  expect(expiringFullResets(credits, now)).toEqual([first, last]);
  expect(expiringFullResets({ ...credits, availableCount: 0 }, now)).toEqual([]);
  expect(resetExpiryMessage(2, first.expiresAt)).toContain(
    `2 full resets expire within 48 hours. The first expires ${new Date(first.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`,
  );
});

it("notifies once per credit and stage after reloading, at two days and again at one day", async () => {
  localStorage.clear();
  const shown: string[] = [];
  vi.stubGlobal(
    "Notification",
    class {
      constructor(title: string) {
        shown.push(title);
      }
      addEventListener() {}
    },
  );
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const weekly = { usedPercent: 68, resetsAt: now + 6 * 24 * hour };
  const notify = async (id: string, offset: number) => {
    const { notifyQuotaAlert, quotaAlertNotified } = await import("./quotaAlertNotifications");
    const due = [
      { creditId: id, expiresAt: now + offset, stage: offset > 24 * hour ? "48h" : "24h" },
    ] as const;
    for (const notice of resetExpiryNotices({ key: "codex|a", weekly, due: [...due] }, (key) =>
      quotaAlertNotified(key, 0),
    )) {
      notifyQuotaAlert({ ...notice, onOpen: vi.fn() });
    }
  };
  await notify("first", 40 * hour);
  vi.resetModules();
  await notify("first", 40 * hour);
  await notify("first", 20 * hour);
  await notify("first", 19 * hour);
  expect(shown).toEqual(["A full reset expires in 2 days", "A full reset expires in 1 day"]);
});

it("does not announce again a credit the older single notice announced", () => {
  const due = [
    { creditId: "old", expiresAt: now + 40 * hour, stage: "48h" as const },
    { creditId: "old", expiresAt: now + 20 * hour, stage: "24h" as const },
  ];
  const announced = (key: string) => key === legacyResetExpiryNoticeKey("old");
  expect(resetExpiryNotices({ key: "codex|a", weekly: null, due }, announced)).toEqual([]);
  const notices = resetExpiryNotices({ key: "codex|a", weekly: null, due: due.slice(0, 1) });
  expect(notices[0]?.body).toMatch(/Use it on the Usage page\.$/);
});

it("shows the deadline and spends only after confirming Use reset", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const environmentId = EnvironmentId.make("studio-host");
  const input = { instanceId: ProviderInstanceId.make("codex") };
  try {
    await act(async () =>
      root.render(
        <ResetCredits
          environmentId={environmentId}
          input={input}
          now={now}
          credits={{ availableCount: 1 }}
          banner={{
            label: "studio-host",
            message: resetExpiryMessage(1, credit("first", 48 * hour).expiresAt),
          }}
        />,
      ),
    );
    expect(host.textContent).toContain(
      `1 full reset expires ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(now + 48 * hour)} at ${new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(now + 48 * hour)}.`,
    );
    await act(async () => host.querySelector("button")!.click());
    expect(consume).not.toHaveBeenCalled();
    const confirm = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Use credit",
    );
    expect(confirm).toBeDefined();
    await act(async () => confirm!.click());
    expect(consume).toHaveBeenCalledWith({ environmentId, input });
    await act(async () =>
      root.render(
        <ResetCredits
          environmentId={environmentId}
          input={input}
          now={now}
          credits={{ availableCount: 0 }}
          banner={{ label: "studio-host", message: null }}
        />,
      ),
    );
    expect(host.textContent).toContain("Reset applied.");
    expect(host.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("replaces only the aggregate notification for the same credit expiry", () => {
  const warning = { key: "account", expiring: [credit("first", hour)] };
  const alert = { kind: "bankedReset", accountKey: "account", periodEnd: now + hour };
  expect(replacesBankedNotice(alert, [warning])).toBe(true);
  expect(replacesBankedNotice(alert, [])).toBe(false);
  expect(replacesBankedNotice({ ...alert, kind: "window" }, [warning])).toBe(false);
  expect(replacesBankedNotice({ ...alert, accountKey: "another" }, [warning])).toBe(false);
  // A folded line covers its folded reading's own banked expiry (1713).
  expect(
    replacesBankedNotice(
      {
        ...alert,
        accountKey: "another",
        periodEnd: 1,
        mergedKeys: [{ accountKey: alert.accountKey, periodEnd: alert.periodEnd }],
      },
      [warning],
    ),
  ).toBe(true);
});

it("uses the newest native snapshot even without usage windows or matching timestamp precision", () => {
  const host = (checkedAt: string, availableCount: number, exact = false) => {
    const provider: ServerProvider = {
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      enabled: true,
      installed: true,
      version: "1",
      status: "ready",
      auth: { status: "authenticated", email: "user@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [],
        resetCredits: {
          availableCount,
          fullResetExpiries: [credit("first", hour)],
          ...(exact ? { redeemsChosenCredit: true as const } : {}),
        },
      },
    };
    return { entry: { target: { label: "studio-host" } }, serverConfig: { providers: [provider] } };
  };
  const presentations = new Map([
    [EnvironmentId.make("studio-host"), host("2026-11-28T12:00:00Z", 1)],
    [EnvironmentId.make("studio-host-two"), host("2026-11-28T12:00:00.500Z", 0)],
  ]);
  expect(resetExpiryAccounts(presentations, now).map((item) => item.message)).toEqual([null]);

  // Only a host that redeems the chosen credit is sent one; an older host would drop it.
  const one = (exact: boolean) =>
    resetExpiryAccounts(
      new Map([[EnvironmentId.make("studio-host"), host("2026-11-28T12:00:00Z", 1, exact)]]),
      now,
    )[0]!;
  expect([one(true).exact, one(true).redeem.input]).toEqual([
    true,
    { instanceId: "codex", creditId: "first" },
  ]);
  expect([one(false).exact, one(false).redeem.input]).toEqual([false, { instanceId: "codex" }]);
});

describe("two machines on one account", () => {
  const machine = (reading: {
    checkedAt: string;
    creditsAt?: string;
    left: ReadonlyArray<ReturnType<typeof credit>>;
    /** Null when the reading has no usage windows at all. */
    weeklyUsed?: number | null;
  }) => {
    const provider: ServerProvider = {
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      enabled: true,
      installed: true,
      version: "1",
      status: "ready",
      auth: { status: "authenticated", email: "user@example.com" },
      checkedAt: reading.checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: reading.checkedAt,
        ...(reading.creditsAt ? { resetCreditsObservedAt: reading.creditsAt } : {}),
        windows:
          reading.weeklyUsed === null
            ? []
            : [
                {
                  id: "weekly",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: reading.weeklyUsed ?? 50,
                  resetsAt: new Date(now + 6 * 24 * hour).toISOString(),
                },
              ],
        resetCredits: {
          availableCount: reading.left.length,
          fullResetExpiries: [...reading.left],
          redeemsChosenCredit: true,
        },
      },
    };
    return { entry: { target: { label: "host" } }, serverConfig: { providers: [provider] } };
  };
  const at = (offset: number) => new Date(now + offset).toISOString();
  const used = credit("used", 20 * hour);
  const kept = credit("kept", 40 * hour);
  // Read its usage last, but its balance dates from before the reset was used.
  const staleBalance = machine({
    checkedAt: at(-1 * hour),
    creditsAt: at(-5 * hour),
    left: [used, kept],
    weeklyUsed: 72,
  });
  const first = EnvironmentId.make("a-host");
  const second = EnvironmentId.make("b-host");
  const bothWays = (other: ReturnType<typeof machine>, one = staleBalance) =>
    [
      new Map([
        [first, one],
        [second, other],
      ]),
      new Map([
        [first, other],
        [second, one],
      ]),
    ].map((presentations) => {
      const accounts = resetExpiryAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      return accounts[0]!;
    });

  it("reminds of and lists only the resets the newest balance still has", () => {
    const accounts = bothWays(machine({ checkedAt: at(-2 * hour), left: [kept], weeklyUsed: 40 }));
    for (const account of accounts) {
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
      expect(account.credits.availableCount).toBe(1);
      expect(account.due.map(({ creditId }) => creditId)).toEqual(["kept"]);
      // The hint still reads the newest usage, which the other machine has.
      expect(account.weekly?.usedPercent).toBe(72);
      expect(account.redeem.input).toEqual({ instanceId: "codex", creditId: "kept" });
    }
    // The machine that read the balance is the one asked to redeem from it.
    expect(accounts.map(({ redeem }) => redeem.environmentId)).toEqual([second, first]);
  });

  it("says nothing once the newest balance is empty", () => {
    for (const account of bothWays(machine({ checkedAt: at(-2 * hour), left: [] }))) {
      expect(account.expiring).toEqual([]);
      expect(account.due).toEqual([]);
      expect(account.message).toBeNull();
    }
  });

  it("does not let an older empty balance hide a newer one, whatever its usage time", () => {
    const olderEmpty = machine({ checkedAt: at(-1), creditsAt: at(-6 * hour), left: [] });
    for (const account of bothWays(olderEmpty)) {
      expect(account.expiring.map(({ id }) => id)).toEqual(["used", "kept"]);
    }
  });

  it("compares balance times before an empty pooled balance clears the resets", () => {
    // Without windows the newer balance is not pooled, so the older empty one is all the pool has.
    const unpooled = machine({ checkedAt: at(-2 * hour), left: [kept], weeklyUsed: null });
    const olderEmpty = machine({ checkedAt: at(-1), creditsAt: at(-6 * hour), left: [] });
    for (const account of bothWays(unpooled, olderEmpty)) {
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
    }
  });

  it("keeps the other machine's live weekly reading when the newest usage has none", () => {
    const noWindows = machine({ checkedAt: at(-1), left: [kept], weeklyUsed: null });
    for (const account of bothWays(noWindows)) {
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
      expect(account.weekly?.usedPercent).toBe(72);
    }
  });

  it("reads the same weekly use in either order when both were read at the same time", () => {
    const a = machine({ checkedAt: at(-1), left: [kept], weeklyUsed: 30 });
    const b = machine({ checkedAt: at(-1), left: [kept], weeklyUsed: 60 });
    const weekly = (entries: Array<[EnvironmentId, typeof a]>) =>
      resetExpiryAccounts(new Map(entries), now)[0]?.weekly?.usedPercent;
    expect([
      weekly([
        [first, a],
        [second, b],
      ]),
      weekly([
        [second, b],
        [first, a],
      ]),
    ]).toEqual([30, 30]);
  });

  describe("with a usage hub", () => {
    type HubReading = {
      checkedAt: string;
      left: ReadonlyArray<ReturnType<typeof credit>>;
      lists?: boolean;
      /** False when the reading has a balance but no usage windows. */
      windows?: boolean;
    };
    const withHubs = (native: ReturnType<typeof machine>, ...hubs: HubReading[]) => {
      const presentations = new Map<
        EnvironmentId,
        NonNullable<ReturnType<LimitPresentations["get"]>>
      >([[first, native]]);
      for (const [index, hub] of hubs.entries()) {
        const next = hub.left[0];
        presentations.set(index === 0 ? second : EnvironmentId.make(`hub-host-${index}`), {
          entry: { target: { label: "hub-host" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make(index === 0 ? "cliproxy-hub" : `cliproxy-hub-${index}`),
                kind: "cliproxy" as const,
                label: "Hub",
                checkedAt: hub.checkedAt,
                accounts: [
                  {
                    id: "account.json",
                    driver: ProviderDriverKind.make("codex"),
                    email: "user@example.com",
                    usageLimits: {
                      ...native.serverConfig.providers[0]!.usageLimits!,
                      ...(hub.windows === false ? { windows: [] } : {}),
                      checkedAt: hub.checkedAt,
                      resetCreditsObservedAt: undefined,
                      resetCredits: {
                        availableCount: hub.left.length,
                        ...(next ? { nextCreditId: next.id, nextExpiresAt: next.expiresAt } : {}),
                        ...(hub.lists === false ? {} : { fullResetExpiries: [...hub.left] }),
                      },
                    },
                  },
                ],
              },
            ],
          },
        });
      }
      const accounts = resetExpiryAccounts(presentations, now);
      expect(accounts).toHaveLength(1);
      return accounts[0]!;
    };
    const withHub = (native: ReturnType<typeof machine>, hub: HubReading) => withHubs(native, hub);

    it("drops a reset the hub's newer balance no longer has, and redeems the one it shows", () => {
      const account = withHub(staleBalance, { checkedAt: at(-2 * hour), left: [kept] });
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
      expect(account.due.map(({ creditId }) => creditId)).toEqual(["kept"]);
      expect(account.credits.availableCount).toBe(1);
      expect(account.redeem).toEqual({
        environmentId: second,
        input: { sourceId: "cliproxy-hub", accountId: "account.json", creditId: "kept" },
      });
      expect(account.exact).toBe(true);
    });

    it("keeps the machine's balance when it is the newer one", () => {
      const account = withHub(machine({ checkedAt: at(-1 * hour), left: [kept] }), {
        checkedAt: at(-2 * hour),
        left: [used, kept],
      });
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
    });

    it("names no more of the machine's resets than a newer count from an older hub host", () => {
      const counting = (native: typeof staleBalance, ...left: Array<typeof kept>) => {
        const account = withHub(native, { checkedAt: at(-2 * hour), left, lists: false });
        return [
          account.credits.fullResetExpiries?.map(({ id }) => id),
          account.credits.availableCount,
        ];
      };
      const later = credit("later", 90 * hour);
      // The one that expires first is the one spent first.
      expect(counting(staleBalance, kept)).toEqual([["kept"], 1]);
      expect(counting(staleBalance, used, kept, later)).toEqual([["used", "kept"], 3]);
      // A reset that ended before the count was read is not part of it.
      const ended = machine({
        checkedAt: at(-5 * hour),
        left: [credit("ended", -3 * hour), kept],
      });
      expect(counting(ended, kept, later)).toEqual([["kept"], 2]);
    });

    it("uses a hub balance read without usage windows, whether or not the machine has any", () => {
      const hub = { checkedAt: at(-2 * hour), left: [kept], windows: false };
      const bare = machine({ checkedAt: at(-5 * hour), left: [used, kept], weeklyUsed: null });
      for (const native of [staleBalance, bare]) {
        const account = withHub(native, hub);
        expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
        expect(account.due.map(({ creditId }) => creditId)).toEqual(["kept"]);
        expect(account.redeem).toEqual({
          environmentId: second,
          input: { sourceId: "cliproxy-hub", accountId: "account.json", creditId: "kept" },
        });
        expect(withHub(native, { ...hub, left: [] }).message).toBeNull();
      }
    });

    it("ignores a hub balance whose time cannot be read, and takes one over such a machine", () => {
      const native = machine({ checkedAt: at(-2 * hour), left: [kept] });
      const unread = { checkedAt: "unknown", left: [used, kept] };
      expect(withHub(native, unread).expiring.map(({ id }) => id)).toEqual(["kept"]);
      const account = withHubs(
        machine({ checkedAt: "unknown", left: [used, kept] }),
        { checkedAt: "unknown", left: [used, kept] },
        { checkedAt: at(-2 * hour), left: [kept] },
      );
      expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
      expect(account.redeem.environmentId).toBe("hub-host-1");
    });

    it("uses the newest list when the newest of two hubs sends only a count", () => {
      const listing = { checkedAt: at(-3 * hour), left: [kept] };
      const counting = { checkedAt: at(-2 * hour), left: [kept], lists: false };
      for (const hubs of [
        [listing, counting],
        [counting, listing],
      ]) {
        const account = withHubs(staleBalance, ...hubs);
        expect(account.expiring.map(({ id }) => id)).toEqual(["kept"]);
        expect(account.due.map(({ creditId }) => creditId)).toEqual(["kept"]);
        expect(account.redeem.input).toMatchObject({ creditId: "kept" });
      }
      // The machine's list is the newest one here, so it stays.
      const native = machine({ checkedAt: at(-2.5 * hour), left: [kept] });
      const older = { ...listing, left: [used, kept] };
      expect(withHubs(native, older, counting).expiring.map(({ id }) => id)).toEqual(["kept"]);
    });

    it("names no reset an empty balance ruled out, and keeps the newer count", () => {
      const account = withHubs(
        staleBalance,
        { checkedAt: at(-3 * hour), left: [], lists: false },
        { checkedAt: at(-2 * hour), left: [kept], lists: false },
      );
      expect(account.expiring).toEqual([]);
      expect(account.due).toEqual([]);
      expect(account.credits.availableCount).toBe(1);
    });
  });
});
