import type { ServerProvider, UsageMachineReport, UsageSummary } from "@specweave-studio/contracts";
import { usageAccountKey } from "@specweave-studio/shared/usageAccountKey";
import { mergeMachineShare, shareMachineInput } from "@specweave-studio/shared/usageMachineShare";
import { describe, expect, it } from "vite-plus/test";

import { machineReadState } from "../machines/machineReadState";
import {
  type AccountMachineSource,
  buildAccountsOverview,
  filterAccounts,
  scopeAccounts,
} from "./accountsModel";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const DAY = "2026-12-19";
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const weekly = (usedPercent: number, resetInHours: number) => ({
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent,
  resetsAt: new Date(NOW + resetInHours * 3_600_000).toISOString(),
});
const reading = (usedPercent: number, agoMinutes = 5, over: object = {}, resetInHours = 72) => ({
  checkedAt: minutesAgo(agoMinutes),
  windows: [weekly(usedPercent, resetInHours)],
  ...over,
});
const digest = (kind: string, fill: string) => `${kind}:sha256:${fill.repeat(64)}`;

function provider(
  driver: string,
  auth: object,
  over: Omit<Partial<ServerProvider>, "usageLimits" | "instanceId"> & {
    usageLimits?: object;
    instanceId?: string;
  } = {},
): ServerProvider {
  return {
    instanceId: driver,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt: minutesAgo(5),
    models: [],
    slashCommands: [],
    skills: [],
    auth: { status: "authenticated", ...auth },
    ...over,
  } as unknown as ServerProvider;
}
const claude = (email: string, over: Parameters<typeof provider>[2] = {}) =>
  provider("claudeAgent", { email, label: "Max" }, over);
const copilot = (auth: object, over: Parameters<typeof provider>[2] = {}) =>
  provider("acpRegistry", auth, {
    displayName: "GitHub Copilot",
    iconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/github-copilot-cli.svg",
    ...over,
  });

interface Machine {
  /** The name, unless the test tells them apart. */
  readonly id?: string;
  readonly name: string;
  readonly providers: readonly ServerProvider[];
  readonly connected?: boolean;
  /** Tokens per usage key; absent when the machine sent no report. */
  readonly tokens?: Readonly<Record<string, number>>;
  /** The transcript folder the use was read from. */
  readonly folder?: string;
  /** Hubs the machine reads limits from. */
  readonly hubs?: AccountMachineSource["usageLimitSources"];
  /** Tokens per transcript provider, from a version too old to send a report. */
  readonly summary?: Readonly<Record<string, number>>;
  /** The names a report gives its accounts. */
  readonly labels?: Readonly<Record<string, string>>;
}

const summaryOf = (tokens: Readonly<Record<string, number>>) =>
  ({
    readAt: minutesAgo(1),
    timeZone: "UTC",
    sinceDay: DAY,
    untilDay: DAY,
    sources: [],
    buckets: Object.entries(tokens).map(([kind, uncachedInputTokens]) => ({
      day: DAY,
      provider: kind,
      model: "m",
      totals: {
        uncachedInputTokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: 1,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    })),
  }) as unknown as UsageSummary;

function overviewOf(machines: readonly Machine[]) {
  const inputs = machines.map((machine) => {
    const report = machine.tokens
      ? ({
          version: 2,
          readAt: minutesAgo(1),
          timeZone: "UTC",
          sinceDay: DAY,
          untilDay: DAY,
          accounts: Object.keys(machine.tokens).map((accountKey) => ({
            accountKey,
            driver: accountKey.split(":")[0],
            label: machine.labels?.[accountKey],
            identity: "recorded",
            signedIn: !accountKey.endsWith(":unknown"),
          })),
          sources: [{ key: machine.folder ?? machine.name, provider: "claude" }],
          projects: [],
          cells: Object.entries(machine.tokens).map(([accountKey, tokens]) => ({
            day: DAY,
            accountKey,
            model: "m",
            origin: "app",
            source: 0,
            tokens,
            costUsd: tokens / 1000,
            requests: 1,
            unpricedRequests: 0,
            sessions: 1,
          })),
          hourly: [],
          hourlySinceMs: 0,
        } as unknown as UsageMachineReport)
      : null;
    const connected = machine.connected !== false;
    return shareMachineInput({
      machineId: machine.id ?? machine.name,
      name: machine.name,
      connected,
      canReport: machine.summary === undefined,
      permitted: true,
      heldAccountKeys: machine.providers.map((entry) => usageAccountKey(entry)),
      answer: connected && !machine.summary ? (report ?? "failed") : null,
      kept: connected ? null : report,
      summary: machine.summary ? summaryOf(machine.summary) : null,
    });
  });
  return buildAccountsOverview({
    machines: machines.map((machine, index) => ({
      machineId: machine.id ?? machine.name,
      name: machine.name,
      connected: machine.connected !== false,
      providers: machine.providers,
      usageLimitSources: machine.hubs,
      report: inputs[index]!.report,
      state: machineReadState(inputs[index]!, {
        connected: machine.connected !== false,
        reading: false,
      }),
    })),
    share: mergeMachineShare(inputs, { sinceDay: DAY, untilDay: DAY, periodEndMs: NOW }),
    now: NOW,
  });
}

const apiKeyAuth = {
  status: "authenticated",
  email: "alex.rivers@example.com",
  apiKeyBilling: true,
} as ServerProvider["auth"];
const A = "alex.rivers@example.com";
const B = "morgan.lee@example.org";

describe("buildAccountsOverview", () => {
  it("counts an account shared by machines once, with the freshest limits and all of its use", () => {
    const overview = overviewOf([
      {
        name: "one",
        providers: [claude(A, { usageLimits: reading(40, 50) })],
        tokens: { [`claudeAgent:${A}`]: 1000 },
      },
      {
        name: "two",
        providers: [claude("Alex.Rivers@Example.com", { usageLimits: reading(60, 2) })],
        tokens: { [`claudeAgent:${A}`]: 500 },
      },
      {
        name: "three",
        providers: [claude(B, { usageLimits: reading(10) })],
        tokens: { [`claudeAgent:${B}`]: 70 },
      },
    ]);
    const [group] = overview.providers;
    expect(group).toMatchObject({ accounts: 2, shared: 1, machines: 3, subscriptions: 2 });
    const [first] = group!.rows;
    expect(first!.machines.map((machine) => machine.name)).toEqual(["one", "two"]);
    expect(first!.limits).toHaveLength(1);
    expect(first!.limits[0]).toMatchObject({ readOn: "two", old: false });
    expect(first!.limits[0]!.row.windows[0]!.leftPercent).toBe(40);
    expect(first!.use?.tokens).toBe(1500);
  });

  it("counts a transcript folder two machines both read once", () => {
    const use = { [`claudeAgent:${A}`]: 1000 };
    const [group] = overviewOf([
      { name: "one", providers: [claude(A)], tokens: use, folder: "shared" },
      { name: "two", providers: [claude(A)], tokens: use, folder: "shared" },
    ]).providers;
    expect(group!.rows[0]!.use?.tokens).toBe(1000);
  });

  it("keeps two accounts on one machine apart and folds two sign-ins to one", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [
          claude(A, { instanceId: "work", displayName: "Work" }),
          claude(A, { instanceId: "spare", displayName: "Spare" }),
          claude(B, { instanceId: "home", displayName: "Home" }),
        ],
        tokens: { [`claudeAgent:${A}`]: 9, [`claudeAgent:${B}`]: 5 },
      },
    ]).providers;
    expect(group).toMatchObject({ accounts: 2, shared: 0, machines: 1 });
    expect(group!.rows.map((row) => row.machines[0])).toMatchObject([
      { signIns: 2, instances: ["Work", "Spare"], use: { tokens: 9 } },
      { signIns: 1, instances: ["Home"], use: { tokens: 5 } },
    ]);
  });

  it("never merges or counts sign-ins that name nobody, even under one instance id", () => {
    const key = "acpRegistry:instance:acpRegistry";
    const [group] = overviewOf([
      { name: "one", providers: [copilot({})], tokens: { [key]: 10 } },
      { name: "two", providers: [copilot({})], tokens: { [key]: 20 } },
    ]).providers;
    expect(group).toMatchObject({ accounts: 0, unnamed: 2, shared: 0 });
    expect(group!.rows.map((row) => row.use?.tokens).toSorted()).toEqual([10, 20]);
  });

  it("joins a login to the one address that carries it, and guesses none of several", () => {
    const same = [
      { name: "one", providers: [copilot({ email: A, login: "octo" })] },
      { name: "two", providers: [copilot({ login: "Octo" })] },
    ];
    expect(overviewOf(same).providers[0]).toMatchObject({ accounts: 1, shared: 1 });
    const overview = overviewOf([
      ...same,
      { name: "three", providers: [copilot({ email: B, login: "octo" })] },
    ]);
    expect(overview.providers[0]).toMatchObject({ accounts: 2, shared: 0, unnamed: 1 });
    expect(overview.providers[0]!.rows.find((row) => row.kind === "unnamed")!.ambiguous).toBe(true);
    // Hiding the machine that makes it doubtful must not settle it.
    const scoped = scopeAccounts(overview.providers, {
      drivers: new Set(),
      machineIds: new Set(["one", "two"]),
    });
    expect(scoped[0]).toMatchObject({ accounts: 1, unnamed: 1 });
  });

  it("ties unnamed sign-ins by credential, but never by a Codex workspace", () => {
    const keyed = (fingerprint: string) =>
      provider(
        "opencode",
        {},
        { usageLimits: reading(5, 5, { credentialFingerprint: fingerprint }) },
      );
    expect(
      overviewOf([
        { name: "one", providers: [keyed("aa11")] },
        { name: "two", providers: [keyed("aa11")] },
        { name: "three", providers: [keyed("bb22")] },
      ]).providers[0],
    ).toMatchObject({ accounts: 0, unnamed: 2 });
    const codex = { usageLimits: reading(5, 5, { quotaPoolId: digest("codex", "a") }) };
    expect(
      overviewOf([
        { name: "one", providers: [provider("codex", { email: A }, codex)] },
        { name: "two", providers: [provider("codex", {}, codex)] },
      ]).providers[0],
    ).toMatchObject({ accounts: 1, shared: 0, unnamed: 1 });
  });

  it("shows two subscriptions of one address apart, each with its own reading", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [
          claude(A, {
            usageLimits: reading(90, 5, { subscriptionKey: digest("claude", "a") }, 20),
          }),
        ],
      },
      {
        name: "two",
        providers: [
          claude(A, {
            usageLimits: reading(10, 5, { subscriptionKey: digest("claude", "b") }, 90),
          }),
        ],
      },
    ]).providers;
    expect(group).toMatchObject({ accounts: 1, subscriptions: 2, shared: 1 });
    expect(
      group!.rows[0]!.limits.map((entry) => [entry.readOn, entry.row.windows[0]!.leftPercent]),
    ).toEqual([
      ["one", 10],
      ["two", 90],
    ]);
  });

  it("reads one subscription that two versions describe differently once", () => {
    const described = (fill: string) =>
      claude(A, { usageLimits: reading(30, 5, { subscriptionKey: digest("claude", fill) }) });
    const [group] = overviewOf([
      { name: "one", providers: [described("a")] },
      { name: "two", providers: [described("b")] },
    ]).providers;
    expect(group!.subscriptions).toBe(1);
    expect(group!.rows[0]!.limits).toHaveLength(1);
  });

  it("keeps API keys and open models out of the count, and off the address they share", () => {
    const overview = overviewOf([
      {
        name: "one",
        providers: [
          claude(A),
          claude(A, { instanceId: "vendor", displayName: "DeepSeek", openModelPreset: "deepseek" }),
        ],
      },
      { name: "two", providers: [provider("claudeAgent", { email: A, apiKeyBilling: true })] },
    ]);
    expect(overview.accounts).toBe(1);
    expect(overview.providers.map((group) => [group.key, group.accounts, group.apiKeys])).toEqual(
      expect.arrayContaining([
        ["claudeAgent", 1, 1],
        ["deepseek", 0, 1],
      ]),
    );
  });

  it("does not call an API key unused when its use is filed under a subscription", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [claude(A), claude(A, { instanceId: "console", auth: apiKeyAuth })],
        tokens: { [`claudeAgent:${A}`]: 7 },
      },
    ]).providers;
    expect(group!.rows).toMatchObject([
      { kind: "account", use: { tokens: 7 }, useIncludesApiKey: true },
      { kind: "apiKey", use: null, machines: [{ useCountedElsewhere: true }] },
    ]);
  });

  it("says what is old, out of reach or missing instead of showing zero", () => {
    const overview = overviewOf([
      { name: "live", providers: [claude(A)], tokens: { [`claudeAgent:${A}`]: 5 } },
      { name: "silent", providers: [claude(A)] },
      {
        name: "away",
        connected: false,
        providers: [claude(B, { usageLimits: reading(20, 600) })],
      },
      { name: "never", connected: false, providers: [] },
    ]);
    const [shared, away] = overview.providers[0]!.rows;
    expect(shared).toMatchObject({ usePartial: true, use: { tokens: 5 } });
    expect(shared!.machines.find((machine) => machine.name === "silent")!.use).toBeNull();
    expect(away).toMatchObject({ use: null, attention: ["oldReading", "outOfReach"] });
    expect(overview.providers[0]!.lastSeen).toBe(1);
    expect(overview.unseenMachines).toEqual(["never"]);
  });

  it("files use of an account signed in elsewhere, nowhere or unknown without adding accounts", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [claude(A)],
        tokens: {
          [`claudeAgent:${A}`]: 1,
          [`claudeAgent:${B}`]: 2,
          "claudeAgent:gone@example.net": 3,
          "claudeAgent:unknown": 4,
        },
      },
      { name: "two", providers: [claude(B)], tokens: {} },
    ]).providers;
    expect(group!.accounts).toBe(2);
    expect(group!.shared).toBe(0);
    expect(group!.rows.map((row) => [row.kind, row.use?.tokens])).toEqual([
      ["account", 2],
      ["account", 1],
      ["past", 3],
      ["unattributed", 4],
    ]);
  });
});

describe("what the reports and snapshots leave open", () => {
  it("takes an agent that never confirms its sign-in as signed in, and a failed check as last known", () => {
    const status = (over: object) =>
      overviewOf([
        { name: "one", providers: [copilot({ status: "unknown", login: "octo" }, over)] },
      ]).providers[0]!.rows[0]!;
    expect(status({})).toMatchObject({ kind: "account", attention: [] });
    expect(status({}).machines[0]!.signIn).toBe("in");
    const failed = { lastKnownAuth: { status: "authenticated", login: "octo" }, status: "error" };
    expect(status(failed).machines[0]!.signIn).toBe("lastKnown");
  });

  it("bills Codex on Amazon Bedrock per token", () => {
    const [group] = overviewOf([
      { name: "one", providers: [provider("codex", { type: "amazonBedrock" })] },
    ]).providers;
    expect(group).toMatchObject({ accounts: 0, unnamed: 0, apiKeys: 1 });
  });

  it("never reads two Codex workspaces as one, and joins a hub's reading to the one it matches", () => {
    const pool = (fill: string, usedPercent: number, resetInHours: number) =>
      provider(
        "codex",
        { email: A },
        {
          usageLimits: reading(
            usedPercent,
            5,
            { quotaPoolId: digest("codex", fill) },
            resetInHours,
          ),
        },
      );
    const together = overviewOf([
      { name: "one", providers: [pool("a", 100, 72)] },
      { name: "two", providers: [pool("b", 5, 72)] },
    ]).providers[0]!;
    expect(together.subscriptions).toBe(2);
    expect(together.rows[0]!.attention).toContain("atLimit");
    const hubs = [
      {
        id: "cliproxy-hub",
        label: "Hub",
        accounts: [{ id: "h", driver: "codex", email: A, usageLimits: reading(30, 1, {}, 20) }],
      },
    ] as unknown as AccountMachineSource["usageLimitSources"];
    const apart = overviewOf([
      { name: "one", providers: [pool("a", 30, 20)] },
      { name: "two", providers: [pool("b", 5, 90)], hubs },
    ]).providers[0]!;
    expect(apart.rows[0]!.limits).toHaveLength(2);
  });

  it("says when one of two subscriptions has no reading", () => {
    const key = (fill: string) => ({ subscriptionKey: digest("claude", fill) });
    const failed = {
      checkedAt: minutesAgo(5),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
      ...key("b"),
    };
    const row = overviewOf([
      { name: "one", providers: [claude(A, { usageLimits: reading(10, 5, key("a")) })] },
      { name: "two", providers: [claude(A, { usageLimits: failed })] },
    ]).providers[0]!.rows[0]!;
    expect(row).toMatchObject({ subscriptions: 2, noLimits: null, attention: ["noReading"] });
    expect(row.unread).toMatchObject([{ machines: ["two"], message: "Could not read limits." }]);
  });

  it("does not call use zero that an older version's totals cannot name", () => {
    const overview = overviewOf([
      {
        name: "old",
        providers: [
          claude(A, { instanceId: "a" }),
          claude(B, { instanceId: "b" }),
          provider("cursor", { email: A }),
          provider("codex", { email: A }),
        ],
        summary: { claude: 100, cursor: 5 },
      },
    ]);
    const use = (key: string) =>
      overview.providers
        .find((group) => group.key === key)!
        .rows.map((row) => [row.kind, row.use?.tokens ?? null]);
    expect(use("claudeAgent")).toEqual([
      ["account", null],
      ["account", null],
      ["unattributed", 100],
    ]);
    expect(use("cursor")).toEqual([["account", null]]);
    expect(use("codex")).toEqual([["account", 0]]);
  });

  it("does not call an open model unused when its use is filed under a Claude address", () => {
    const overview = overviewOf([
      {
        name: "one",
        providers: [claude(A), claude(A, { instanceId: "kimi", openModelPreset: "kimi" })],
        tokens: { [`claudeAgent:${A}`]: 7 },
      },
    ]);
    const row = (key: string) => overview.providers.find((group) => group.key === key)!.rows[0]!;
    expect(row("kimi")).toMatchObject({ use: null, machines: [{ useCountedElsewhere: true }] });
    expect(row("claudeAgent")).toMatchObject({ use: { tokens: 7 }, useIncludesApiKey: true });
  });

  it("groups a machine known only by its report under the agent, not the instance's name", () => {
    const limits = { usageLimits: reading(5, 5, { subscriptionKey: digest("copilot", "a") }) };
    const key = `acpRegistry:subscription:${digest("copilot", "a")}`;
    const { providers } = overviewOf([
      { name: "one", providers: [copilot({ login: "octo" }, limits)] },
      {
        name: "away",
        connected: false,
        providers: [],
        tokens: { [key]: 5 },
        labels: { [key]: "Work" },
      },
    ]);
    expect(providers.map((group) => [group.label, group.accounts, group.shared])).toEqual([
      ["GitHub Copilot", 1, 1],
    ]);
  });

  it("does not claim an account is signed out where its provider is off", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [provider("codex", { email: A }, { enabled: false })],
        tokens: { [`codex:${A}`]: 5 },
      },
    ]).providers;
    expect(group!.rows[0]).toMatchObject({ kind: "past", machines: [{ signInUnknown: true }] });
  });

  it("prints no address from a name a person gave an agent", () => {
    const named = (displayName: string) =>
      provider("acpRegistry", { login: "octo" }, { displayName, iconUrl: undefined });
    const { providers } = overviewOf([
      {
        name: "one",
        providers: [named(`Agent (${A})`), { ...named(`Agent (${A})`), instanceId: "b" as never }],
      },
      { name: "two", providers: [named(B)] },
    ]);
    const printed = providers.flatMap((group) => [
      group.label,
      ...group.rows.flatMap((row) => [
        row.provider,
        row.noLimits?.message,
        ...row.machines.flatMap((machine) => machine.instances),
      ]),
    ]);
    expect(printed.join("\n")).not.toMatch(/alex\.rivers|morgan\.lee/);
  });
});

describe("machine nicknames", () => {
  it("masks an address in one, and still finds and tells the machines apart", () => {
    const failed = {
      checkedAt: minutesAgo(5),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    };
    const signedOut = provider("codex", { status: "unauthenticated" });
    const { providers, unseenMachines, quiet } = overviewOf([
      { id: "m1", name: A, providers: [claude(A, { usageLimits: reading(5) }), signedOut] },
      { id: "m2", name: `Mac of (${B})`, providers: [claude(A, { usageLimits: failed })] },
      { id: "m3", name: "alex.stevens@example.com", providers: [claude(A)] },
      { id: "m4", name: `${B}`, connected: false, providers: [] },
    ]);
    const row = providers[0]!.rows[0]!;
    const { search, ...printed } = row;
    expect(
      JSON.stringify([
        {
          ...printed,
          limits: row.limits.map(({ readOn, failedOn, machines }) => [readOn, failedOn, machines]),
        },
        unseenMachines,
        quiet,
      ]),
    ).not.toMatch(/alex\.|morgan\.lee/);
    expect(search).toContain("morgan.lee");
    expect(new Set(row.machines.map((machine) => machine.name)).size).toBe(3);
    expect(row.limits[0]!.machines).toHaveLength(3);
  });
});

describe("two plans at one address", () => {
  const hubOf = (...accounts: readonly (readonly [string, object])[]) =>
    [
      {
        id: "cliproxy-hub",
        label: "Hub",
        accounts: accounts.map(([plan, usageLimits], index) => ({
          id: `h${index}`,
          driver: "codex",
          email: A,
          plan,
          usageLimits,
        })),
      },
    ] as unknown as AccountMachineSource["usageLimitSources"];
  const codex = (label: string, usageLimits: object) =>
    provider("codex", { email: A, label }, { usageLimits });
  const pool = { quotaPoolId: digest("codex", "a") };
  const only = (machines: readonly Machine[]) => overviewOf(machines).providers[0]!.rows[0]!;
  const left = (row: ReturnType<typeof only>) =>
    row.limits.map((entry) => entry.row.windows[0]!.leftPercent);

  it("keeps a spent plan beside another plan that a hub reads without a key", () => {
    const row = only([
      {
        name: "one",
        providers: [codex("ChatGPT Plus Subscription", reading(100, 10, pool, 20))],
        hubs: hubOf(["Team", reading(10, 1, {}, 90)]),
      },
    ]);
    expect(row).toMatchObject({ subscriptions: 2, attention: ["atLimit"] });
    expect(left(row)).toEqual([0, 90]);
    const hubOnly = only([
      {
        name: "one",
        providers: [],
        hubs: hubOf(["Plus", reading(100, 10, {}, 20)], ["Team", reading(10, 1, {}, 90)]),
      },
    ]);
    expect(hubOnly.subscriptions).toBe(2);
    expect(hubOnly.attention).toContain("atLimit");
  });

  it("still reads one plan once when a hub reads it too", () => {
    const row = only([
      {
        name: "one",
        providers: [codex("ChatGPT Plus Subscription", reading(40, 10, pool, 20))],
        hubs: hubOf(["Plus", reading(45, 1, {}, 20)]),
      },
    ]);
    expect(row.subscriptions).toBe(1);
    expect(left(row)).toEqual([55]);
  });

  it("names a plan whose first read failed, without a key", () => {
    const failed = {
      checkedAt: minutesAgo(5),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    };
    const signedIn = (label: string, usageLimits: object) =>
      provider("claudeAgent", { email: A, label }, { usageLimits });
    const key = { subscriptionKey: digest("claude", "a") };
    const max = signedIn("Claude Max Subscription", reading(10, 5, key));
    const row = only([
      { name: "one", providers: [max] },
      { name: "two", providers: [signedIn("Claude Team Subscription", failed)] },
    ]);
    expect(row).toMatchObject({ subscriptions: 2, attention: ["noReading"] });
    expect(row.unread).toMatchObject([
      { plan: "Claude Team Subscription", machines: ["two"], message: "Could not read limits." },
    ]);
    // One subscription, whose failed read is named beside the reading the other machine has.
    const same = only([
      { name: "one", providers: [max] },
      { name: "two", providers: [signedIn("Claude Max Subscription", failed)] },
    ]);
    expect(same).toMatchObject({ subscriptions: 1, unread: [], attention: ["noReading"] });
    expect(same.limits).toMatchObject([{ readOn: "one", failedOn: ["two"] }]);
  });

  it("keeps two plans apart that turn over at the same moment", () => {
    const signedIn = (label: string, usedPercent: number, fill: string) =>
      provider(
        "claudeAgent",
        { email: A, label },
        { usageLimits: reading(usedPercent, 5, { subscriptionKey: digest("claude", fill) }) },
      );
    const row = only([
      { name: "one", providers: [signedIn("Claude Max Subscription", 100, "a")] },
      { name: "two", providers: [signedIn("Claude Team Subscription", 10, "b")] },
    ]);
    expect(row).toMatchObject({ subscriptions: 2, attention: ["atLimit"] });
    expect(left(row)).toEqual([0, 90]);
  });
});

describe("readings that disagree at one address", () => {
  /** What the row shows, whichever way round the machines are listed. */
  const shown = (machines: readonly Machine[]) => {
    const views = [machines, machines.toReversed()].map((order) => {
      const row = overviewOf(order).providers[0]!.rows[0]!;
      return {
        left: row.limits.map((entry) => entry.row.windows[0]!.leftPercent),
        plans: row.limits.map((entry) => entry.row.plan),
        unread: row.unread.map((entry) => entry.plan),
        subscriptions: row.subscriptions,
        attention: row.attention,
      };
    });
    expect(views[1]).toEqual(views[0]);
    return views[0]!;
  };
  const hub = (id: string, usageLimits: object, plan?: string): Machine => ({
    name: id,
    providers: [],
    hubs: [
      {
        id: `cliproxy-${id}`,
        label: id,
        accounts: [{ id, driver: "codex", email: A, plan, usageLimits }],
      },
    ] as unknown as AccountMachineSource["usageLimitSources"],
  });
  const codex = (name: string, label: string, usageLimits: object, connected = true): Machine => ({
    name,
    connected,
    providers: [provider("codex", { email: A, label }, { usageLimits })],
  });
  const pool = { quotaPoolId: digest("codex", "a") };

  it("shows a spent workspace whichever hub is read first", () => {
    const a = hub("a", reading(100, 10, {}, 20), "Business");
    const b = hub("b", reading(0, 1, {}, 90), "Business");
    const c = hub("c", reading(12, 4, {}, 90), "Business");
    for (const order of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
    ]) {
      const view = shown(order);
      expect(view).toMatchObject({ subscriptions: 1, attention: ["atLimit"] });
      expect(view.left).toEqual([0, 100, 88]);
    }
    expect(shown([a, b]).left).toEqual([0, 100]);
    const native = codex("n", "Business", reading(100, 10, pool, 20));
    expect(shown([native, hub("b", reading(0, 1, {}, 90))]).left).toEqual([0, 100]);
    // The free workspace's reading is the older one here.
    expect(
      shown([hub("a", reading(100, 1, {}, 20)), hub("b", reading(0, 9, {}, 90))]).left,
    ).toEqual([0, 100]);
  });

  it("keeps two organizations on one plan apart when their limits turn over together", () => {
    const team = (name: string, used: number, ago: number, fill: string): Machine => ({
      name,
      providers: [
        provider(
          "claudeAgent",
          { email: A, label: "Claude Team" },
          { usageLimits: reading(used, ago, { subscriptionKey: digest("claude", fill) }) },
        ),
      ],
    });
    expect(shown([team("one", 100, 30, "a"), team("two", 10, 2, "b")])).toMatchObject({
      left: [0, 90],
      subscriptions: 2,
      attention: ["atLimit"],
    });
  });

  it("names the plan that came with the reading shown", () => {
    const view = shown([
      codex("one", "Plus", reading(100, 90, pool, 20), false),
      codex("two", "Pro 20x", reading(10, 1, pool, 90)),
    ]);
    expect(view).toMatchObject({ left: [90], plans: ["Pro 20x"], subscriptions: 1 });
  });

  it("joins an unused limit whose reset moved, and one hub two machines read", () => {
    expect(
      shown([
        codex("one", "Plus", reading(0, 60, pool, 100)),
        hub("h", reading(4, 1, {}, 101), "Plus"),
      ]).left,
    ).toEqual([96]);
    const read = (name: string, usageLimits: object): Machine => ({
      ...hub("shared", usageLimits, "Plus"),
      name,
    });
    expect(
      shown([read("one", reading(80, 50, {}, 20)), read("two", reading(1, 2, {}, 160))]).left,
    ).toEqual([99]);
  });

  it("keeps a spending block that a hub's reading says nothing about", () => {
    const blocked = (used: number, over: object) =>
      codex("n", "Business", reading(used, 10, { ...pool, ...over }, 20));
    for (const denial of [{ spendControlReached: true }, { ordinaryUsageAllowed: false }]) {
      const view = shown([blocked(20, denial), hub("b", reading(25, 1, {}, 20), "Business")]);
      expect(view).toMatchObject({ subscriptions: 1, attention: ["atLimit"] });
      expect(view.left.toSorted()).toEqual([75, 80]);
      expect(
        shown([blocked(0, denial), hub("b", reading(0, 1, {}, 90), "Business")]).attention,
      ).toEqual(["atLimit"]);
    }
    // The machine's own newer reading does lift it.
    expect(
      shown([
        blocked(20, { spendControlReached: true }),
        codex("m", "Business", reading(25, 1, pool, 20)),
      ]),
    ).toMatchObject({ left: [75], attention: [] });
  });

  it("credits the read that worked when a failed one has the same time", () => {
    const failed = {
      checkedAt: minutesAgo(5),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    };
    const row = overviewOf([
      codex("a", "Business", failed),
      codex("b", "Business", reading(20, 5, pool)),
    ]).providers[0]!.rows[0]!;
    expect(row).toMatchObject({ attention: ["noReading"] });
    expect(row.limits).toMatchObject([{ readOn: "b", failedOn: ["a"] }]);
    const auth = { email: A, label: "Business" };
    const one = overviewOf([
      {
        name: "a",
        providers: [
          provider("codex", auth, { instanceId: "x", displayName: "Work", usageLimits: failed }),
          provider("codex", auth, { instanceId: "y", usageLimits: reading(20, 5, pool) }),
        ],
      },
    ]).providers[0]!.rows[0]!;
    expect(one.limits).toMatchObject([{ readOn: "a", failedOn: ["a (Work)"] }]);
  });

  it("counts two known plans whichever machine the reading without a plan is on", () => {
    for (const [none, plus, business] of ["abc", "bac", "cab", "cba"]) {
      const view = shown([
        hub(none!, reading(0, 5)),
        hub(plus!, reading(15, 4), "Plus"),
        hub(business!, reading(40, 3), "Business"),
      ]);
      expect(view.subscriptions).toBe(2);
      expect(view.left.toSorted()).toEqual([100, 60, 85]);
    }
  });

  it("names every plan whose read failed beside a reading that names none", () => {
    const failed = {
      checkedAt: minutesAgo(5),
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    };
    const view = shown([
      hub("a", reading(10)),
      codex("m", "Plus", failed),
      codex("t", "Team", failed),
    ]);
    expect(view.left).toEqual([90]);
    expect(view.unread.toSorted()).toEqual(["Plus", "Team"]);
    expect(view.attention).toEqual(["noReading"]);
  });
});

describe("limits a machine reached without a percentage to show", () => {
  const row = (machines: readonly Machine[]) => {
    const [a, b] = [machines, machines.toReversed()].map(
      (order) => overviewOf(order).providers[0]!.rows[0]!,
    );
    expect(b!.attention).toEqual(a!.attention);
    expect(b!.limits.map((entry) => entry.refusedOn)).toEqual(
      a!.limits.map((entry) => entry.refusedOn),
    );
    return a!;
  };
  const codex = (name: string, usageLimits: object): Machine => ({
    name,
    providers: [
      provider("codex", { email: A, label: "ChatGPT Business Subscription" }, { usageLimits }),
    ],
  });
  const pool = { quotaPoolId: digest("codex", "a") };
  const key = { subscriptionKey: digest("claude", "a") };

  it("keeps a Codex spending block that came without windows", () => {
    for (const id of [{}, pool]) {
      const blocked = codex("one", {
        checkedAt: minutesAgo(2),
        windows: [],
        spendControlReached: true,
        ...id,
      });
      const beside = row([blocked, codex("two", reading(20, 40, pool))]);
      expect(beside.attention).toContain("atLimit");
      expect(beside.limits).toMatchObject([{ readOn: "two", refusedOn: ["one"] }]);
      const alone = row([blocked]);
      expect(alone.attention).toContain("atLimit");
      expect(alone.noLimits?.refusedOn).toEqual(["one"]);
    }
    // A later reading of the same workspace lifts it.
    const old = { checkedAt: minutesAgo(30), windows: [], spendControlReached: true, ...pool };
    expect(row([codex("one", old), codex("two", reading(20, 4, pool))]).attention).toEqual([]);
  });

  it("keeps a spent Claude limit when the next lookup returns nothing", () => {
    const kept = reading(100, 5, {
      ...key,
      ordinaryUsageAllowed: false,
      nativeDenialObservedAt: minutesAgo(20),
      unavailable: { reason: "unsupported", message: "Claude did not return its usage." },
    });
    const beside = row([
      { name: "one", providers: [claude(A, { usageLimits: kept })] },
      { name: "two", providers: [claude(A, { usageLimits: reading(55, 40, key) })] },
    ]);
    expect(beside.attention).toEqual(["atLimit", "noReading"]);
    expect(beside.limits).toMatchObject([{ failedOn: ["one"], refusedOn: ["one"] }]);
  });

  it("keeps a Codex block that names only the limit reached", () => {
    const depleted = { rateLimitReachedType: "workspace_owner_credits_depleted" };
    // From a notification: no spending status, no permission, and its own time.
    const blocked = {
      checkedAt: minutesAgo(2),
      windows: [],
      nativeCreditDenialObservedAt: minutesAgo(30),
      ...depleted,
      ...pool,
    };
    const alone = row([codex("one", blocked)]);
    expect(alone.attention).toEqual(["atLimit"]);
    expect(alone.noLimits?.refusedOn).toEqual(["one"]);
    const earlier = row([codex("one", blocked), codex("two", reading(20, 40, pool))]);
    expect(earlier.limits).toMatchObject([{ readOn: "two", refusedOn: ["one"] }]);
    // Read after the block was seen, though before the blocked machine last checked.
    const later = row([codex("one", blocked), codex("two", reading(20, 10, pool))]);
    expect(later.attention).toEqual([]);
    // A newer hub reading knows nothing of the block, so both show.
    const hub = {
      name: "two",
      providers: [],
      hubs: [
        {
          id: "cliproxy-hub",
          label: "Hub",
          accounts: [
            {
              id: "h",
              driver: "codex",
              email: A,
              plan: "Business",
              usageLimits: reading(25, 1, {}, 72),
            },
          ],
        },
      ] as unknown as AccountMachineSource["usageLimitSources"],
    };
    const beside = row([codex("one", reading(20, 10, { ...pool, ...depleted })), hub]);
    expect(beside.attention).toEqual(["atLimit"]);
    expect(beside.limits).toHaveLength(2);
  });

  it("says a kept Claude reading was not read, also with no other machine", () => {
    const kept = (used: number, over: object = {}) =>
      reading(used, 5, {
        ...key,
        unavailable: { reason: "unsupported", message: "Claude did not return its usage." },
        ...over,
      });
    const on = (name: string, label: string, usageLimits: object): Machine => ({
      name,
      providers: [provider("claudeAgent", { email: A, label }, { usageLimits })],
    });
    expect(row([on("one", "Max", kept(55))]).attention).toEqual(["noReading"]);
    expect(row([on("one", "Max", kept(100))]).attention).toEqual(["atLimit", "noReading"]);
    const other = reading(10, 5, { subscriptionKey: digest("claude", "b") });
    const beside = row([on("one", "Max", kept(55)), on("two", "Team", other)]);
    expect(beside.unread).toMatchObject([{ plan: "Max" }]);
    expect(beside.attention).toEqual(["noReading"]);
  });

  it("drops a refusal whose own reset has passed", () => {
    const lapsed = {
      ...reading(40, 600, { ...key, ordinaryUsageAllowed: false }, 60),
      nativeDenialResetsAt: minutesAgo(300),
    };
    expect(
      row([{ name: "one", connected: false, providers: [claude(A, { usageLimits: lapsed })] }])
        .attention,
    ).toEqual(["oldReading", "outOfReach"]);
  });
});

describe("what a sign-in's label and use do not say", () => {
  it("reads no plan from a status message, a key's name or a way of signing in", () => {
    const count = (driver: string, auths: readonly object[]) => {
      const row = overviewOf(
        auths.map((auth, index) => ({
          name: `m${index}`,
          providers: [
            provider(
              driver,
              { email: A, ...auth },
              index === 0 ? { usageLimits: reading(40, 5, { planLabel: "Max" }) } : {},
            ),
          ],
        })),
      ).providers[0]!.rows[0]!;
      return [row.subscriptions, row.plans, row.signedInOn];
    };
    for (const type of ["subscription-auth-unverified", "status-check-failed"]) {
      const unknown = { status: "unknown", type, label: "Subscription authorization unverified" };
      expect(count("claudeAgent", [{ label: "Claude Max Subscription" }, unknown])).toEqual([
        1,
        ["Max"],
        2,
      ]);
    }
    expect(
      count("cursor", [
        { type: "browser", label: "Cursor account" },
        { type: "api-key", label: "Cursor API key (laptop)" },
        { type: "api-key", label: "Cursor API key (desktop)" },
      ]),
    ).toEqual([1, ["Max"], 3]);
    expect(count("grok", [{}, { type: "cached_token", label: "Grok account" }])).toEqual([
      1,
      ["Max"],
      2,
    ]);
  });

  it("files a sign-in the provider never confirms under its instance", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [copilot({ status: "unknown", login: "octo" }, { instanceId: "copilot" })],
        tokens: { "acpRegistry:instance:copilot": 500 },
      },
    ]).providers;
    expect(group!.rows).toMatchObject([
      { kind: "account", use: { tokens: 500 }, useInferred: true },
    ]);
  });

  it("calls use a minimum, never zero, beside use that names no account", () => {
    const account = `antigravity:${A}`;
    const signedIn = provider("antigravity", { email: A });
    const [group] = overviewOf([
      { name: "one", providers: [signedIn], tokens: { "antigravity:instance:antigravity": 500 } },
      { name: "two", providers: [signedIn], tokens: { [account]: 5 } },
    ]).providers;
    const [named, unnamed] = group!.rows;
    expect(named).toMatchObject({ kind: "account", use: { tokens: 5 }, usePartial: true });
    expect(named!.machines.find((machine) => machine.name === "one")).toMatchObject({
      use: null,
      useUnnamed: true,
    });
    expect(unnamed).toMatchObject({ kind: "unattributed", use: { tokens: 500 } });
    expect(unnamed!.machines[0]!.signInUnknown).toBe(true);
  });

  it("does not claim an address is signed out beside a sign-in that names nobody", () => {
    const [group] = overviewOf([
      {
        name: "one",
        providers: [provider("antigravity", { type: "oauth-personal" })],
        tokens: { [`antigravity:${A}`]: 500 },
      },
    ]).providers;
    const past = group!.rows.find((row) => row.kind === "past")!;
    expect(past.machines[0]).toMatchObject({ signIn: null, signInUnknown: true });
  });
});

describe("doubtful and local sign-ins", () => {
  it("keeps a login that fits two accounts apart on each machine, unless a key settles it", () => {
    const key = { subscriptionKey: digest("copilot", "a") };
    const machines = [
      {
        name: "m1",
        providers: [copilot({ email: A, login: "octo" }, { usageLimits: reading(5, 5, key) })],
      },
      { name: "m2", providers: [copilot({ email: B, login: "octo" })] },
      { name: "m3", providers: [copilot({ login: "octo" }, { usageLimits: reading(90) })] },
      { name: "m4", providers: [copilot({ login: "octo" }, { usageLimits: reading(10) })] },
    ];
    const [group] = overviewOf(machines).providers;
    expect(group).toMatchObject({ accounts: 2, unnamed: 2, shared: 0 });
    const left = group!.rows
      .filter((row) => row.kind === "unnamed")
      .map((row) => row.limits[0]!.row.windows[0]!.leftPercent);
    expect(left.toSorted((a, b) => a! - b!)).toEqual([10, 90]);
    const settled = overviewOf([
      ...machines.slice(0, 2),
      { name: "m3", providers: [copilot({ login: "octo" }, { usageLimits: reading(6, 5, key) })] },
    ]).providers[0]!;
    expect(settled).toMatchObject({ accounts: 2, unnamed: 0, shared: 1 });
  });

  it("files use under a doubtful login that is signed in nowhere here as unnamed use", () => {
    const [group] = overviewOf([
      { name: "m1", providers: [copilot({ email: A, login: "octo" })] },
      {
        name: "m2",
        providers: [copilot({ email: B, login: "octo" })],
        tokens: { "acpRegistry:login:octo": 4 },
      },
    ]).providers;
    expect(group!.rows.map((row) => [row.kind, row.use?.tokens ?? null])).toEqual(
      expect.arrayContaining([["unattributed", 4]]),
    );
    expect(group).toMatchObject({ accounts: 2, unnamed: 0 });
  });

  it("shows the freshest reading of a login, also from a machine now out of reach", () => {
    const [group] = overviewOf([
      { name: "m1", providers: [copilot({ login: "octo" }, { usageLimits: reading(10, 180) })] },
      {
        name: "m2",
        connected: false,
        providers: [copilot({ login: "octo" }, { usageLimits: reading(90, 5) })],
      },
    ]).providers;
    expect(group!.rows[0]!.limits[0]).toMatchObject({ readOn: "m2", old: false });
  });

  it("counts models that run on a machine apart", () => {
    const ollama = provider(
      "claudeAgent",
      { type: "local" },
      { openModelPreset: "ollama", instanceId: "ollama" },
    );
    const [group] = overviewOf([
      { name: "m1", providers: [ollama] },
      { name: "m2", providers: [ollama] },
    ]).providers;
    expect(group).toMatchObject({ accounts: 0, apiKeys: 0, local: 2 });
  });
});

describe("scopeAccounts", () => {
  it("narrows every count to the selected machine, and keeps what its hub reports", () => {
    const hubs = [
      {
        id: "cliproxy-hub",
        label: "Hub",
        accounts: [{ id: "h", driver: "codex", email: B, usageLimits: reading(30) }],
      },
    ] as unknown as AccountMachineSource["usageLimitSources"];
    const { providers } = overviewOf([
      { name: "one", providers: [claude(A)], hubs },
      { name: "two", providers: [claude(B)] },
      { name: "three", providers: [claude(B)] },
      { name: "four", providers: [provider("claudeAgent", { status: "unauthenticated" })] },
    ]);
    const scoped = scopeAccounts(providers, { drivers: new Set(), machineIds: new Set(["one"]) });
    const group = (key: string) => scoped.find((entry) => entry.key === key);
    expect(group("claudeAgent")).toMatchObject({ accounts: 1, machines: 1, signedOutOn: [] });
    expect(group("codex")).toMatchObject({ accounts: 1, machines: 0 });
  });
});

describe("filterAccounts", () => {
  it("searches by address and narrows by sharing, leaving the counts alone", () => {
    const { providers } = overviewOf([
      { name: "one", providers: [claude(A)] },
      { name: "two", providers: [claude(A), claude(B, { instanceId: "b" })] },
    ]);
    const rows = (text: string, show: "all" | "shared" | "single") =>
      filterAccounts(providers, { text, show }).flatMap((group) =>
        group.rows.map((row) => row.name),
      );
    expect(rows("morgan.lee", "all")).toHaveLength(1);
    expect(rows("", "shared")).toEqual(rows("alex.rivers", "all"));
    expect(rows("morgan.lee", "shared")).toEqual([]);
    expect(filterAccounts(providers, { text: "", show: "single" })[0]!.accounts).toBe(2);
    // The shown name never holds the address.
    expect(rows("", "all").join()).not.toContain("alex.rivers");
  });
});
