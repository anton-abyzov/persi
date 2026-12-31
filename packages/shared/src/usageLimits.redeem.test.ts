import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderResetCredits,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  collectLimitAccounts,
  collectProviderUsageLimits,
  type LimitPresentations,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");
const early = "2026-09-03T10:00:00.000Z";
const late = "2026-09-03T11:30:00.000Z";
const email = "made-up@example.com";
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

type Host = readonly [EnvironmentId, NonNullable<ReturnType<LimitPresentations["get"]>>];
const expiry = (id: string) =>
  id === "first" ? "2026-09-04T00:00:00.000Z" : "2026-09-08T00:00:00.000Z";
/** A balance whose next reset is `id`, listed as a full reset. */
const names = (id: string): ServerProviderResetCredits => ({
  availableCount: 2,
  nextCreditId: id,
  nextExpiresAt: expiry(id),
  fullResetExpiries: [{ id, expiresAt: expiry(id) }],
});
const chooses = (credits: ServerProviderResetCredits): ServerProviderResetCredits => ({
  ...credits,
  redeemsChosenCredit: true,
});
const unnamed: ServerProviderResetCredits = { availableCount: 1, nextExpiresAt: expiry("first") };
const window = {
  id: "seven_day",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 60,
};
const read = (
  checkedAt: string,
  resetCredits?: ServerProviderResetCredits,
  windows = [window],
) => ({
  checkedAt,
  windows,
  ...(resetCredits ? { resetCredits } : {}),
});
const provider = (usageLimits: NonNullable<ServerProvider["usageLimits"]>): ServerProvider => ({
  instanceId,
  driver: codex,
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated", email },
  checkedAt: early,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits,
});
const host = (name: string, connected: boolean, serverConfig: Host[1]["serverConfig"]): Host => [
  EnvironmentId.make(name),
  {
    entry: { target: { label: name } },
    connection: { phase: connected ? "connected" : "offline" },
    serverConfig,
  },
];
const machine = (name: string, limits: ReturnType<typeof read>, connected = true) =>
  host(name, connected, { providers: [provider(limits)] });
const hub = (name: string, limits: ReturnType<typeof read>, connected = true) =>
  host(name, connected, {
    providers: [],
    usageLimitSources: [
      {
        id: UsageLimitSourceId.make(name),
        kind: "cliproxy",
        label: name,
        checkedAt: early,
        accounts: [{ id: "a.json", driver: codex, email, usageLimits: limits }],
      },
    ],
  });

/** What stands beside Use reset, and what it sends, on the board and in the composer. */
const board = (...hosts: Host[]) => {
  const [account] = collectLimitAccounts(new Map(hosts));
  return {
    count: account?.limits.resetCredits?.availableCount,
    expires: account?.limits.resetCredits?.nextExpiresAt,
    host: account?.redeem?.environmentId,
    input: account?.redeem?.input,
  };
};
const composer = (...hosts: Host[]) => {
  const configs = hosts.map(([, { serverConfig }]) => serverConfig);
  const [account] =
    collectProviderUsageLimits(
      instanceId,
      configs.flatMap((config) => config?.providers ?? []),
      configs.flatMap((config) => config?.usageLimitSources ?? []),
      now,
    )?.accounts ?? [];
  return {
    count: account?.limits.resetCredits?.availableCount,
    expires: account?.limits.resetCredits?.nextExpiresAt,
    input: account?.resetCreditInput,
  };
};
const orders = (...hosts: Host[]) => [hosts, hosts.toReversed()];
const viaHub = (name: string, creditId: string) => ({
  sourceId: name,
  accountId: "a.json",
  creditId,
});

describe("the reset on show and the one a request spends", () => {
  it("asks the hub for the reset a newer machine balance shows", () => {
    // The machine's own way to redeem does not matter: the hub is the one asked.
    for (const credits of [names("first"), chooses(names("first"))]) {
      for (const hosts of orders(
        machine("native", read(late, credits)),
        hub("hub", read(early, names("second"))),
      )) {
        const expected = { count: 2, expires: expiry("first"), input: viaHub("hub", "first") };
        expect(board(...hosts)).toEqual({ ...expected, host: "hub" });
        expect(composer(...hosts)).toEqual(expected);
      }
    }
  });

  it("names the reset only to a machine that spends the one it is asked for", () => {
    const exact = machine("native", read(early, chooses(names("first"))));
    const expected = {
      count: 2,
      expires: expiry("first"),
      input: { instanceId, creditId: "first" },
    };
    expect(board(exact)).toEqual({ ...expected, host: "native" });
    expect(composer(exact)).toEqual(expected);
    const picks = machine("native", read(early, names("first")));
    const count = { count: 2, expires: undefined, input: { instanceId } };
    expect(board(picks)).toEqual({ ...count, host: "native" });
    expect(composer(picks)).toEqual(count);
  });

  it("keeps the count and the older hub's reset when the newest balance names none", () => {
    const named = hub("named", read(early, names("second")));
    for (const newest of [
      hub("newest", read(late, unnamed)),
      hub("newest", read(late, unnamed, [])),
    ]) {
      for (const hosts of orders(
        machine("native", read("2026-09-03T09:00:00.000Z", names("first"))),
        named,
        newest,
      )) {
        const expected = { count: 1, expires: undefined, input: viaHub("named", "second") };
        expect(board(...hosts)).toEqual({ ...expected, host: "named" });
        expect(composer(...hosts)).toEqual(expected);
      }
    }
    for (const hosts of orders(machine("native", read(late, chooses(unnamed))), named))
      expect(board(...hosts)).toEqual({
        count: 1,
        expires: undefined,
        host: "named",
        input: viaHub("named", "second"),
      });
  });

  it("redeems on a connected machine when a newer hub with windows names no reset", () => {
    const newest = hub("newest", read(late, unnamed));
    const count = { count: 1, expires: undefined };
    const native = machine("native", read(early, chooses(names("first"))));
    const away = machine("away", read(early, chooses(names("first"))), false);
    for (const machines of [[native], [native, away]])
      for (const hosts of orders(...machines, newest))
        expect(board(...hosts)).toEqual({ ...count, host: "native", input: { instanceId } });
    // A machine out of reach is not a way to redeem; the count and expiry only inform.
    for (const hosts of orders(away, newest))
      expect(board(...hosts)).toEqual({
        count: 1,
        expires: expiry("first"),
        host: undefined,
        input: undefined,
      });
  });

  it("asks a connected host for the reset an offline balance shows", () => {
    for (const hosts of orders(
      hub("near", read("unknown", names("second"))),
      hub("away", read(late, names("first")), false),
    ))
      expect(board(...hosts)).toEqual({
        count: 2,
        expires: expiry("first"),
        host: "near",
        input: viaHub("near", "first"),
      });
    const away = machine("away", read(late, chooses(names("first"))), false);
    for (const hosts of orders(machine("near", read("unknown", chooses(names("second")))), away))
      expect(board(...hosts)).toEqual({
        count: 2,
        expires: expiry("first"),
        host: "near",
        input: { instanceId, creditId: "first" },
      });
    // Whether the reading on show could choose says nothing about the machine asked.
    for (const hosts of orders(machine("near", read("unknown", names("second"))), away))
      expect(board(...hosts)).toEqual({
        count: 2,
        expires: undefined,
        host: "near",
        input: { instanceId },
      });
  });

  it("does not ask for a next reset that is not listed as a full one", () => {
    const { fullResetExpiries: _, ...other } = names("first");
    const native = machine("native", read(late, chooses(other)));
    const count = { count: 2, expires: undefined };
    expect(board(native)).toEqual({ ...count, host: "native", input: { instanceId } });
    expect(composer(native)).toEqual({ ...count, input: { instanceId } });
    const named = hub("hub", read(early, names("second")));
    expect(composer(native, named)).toEqual({ ...count, input: viaHub("hub", "second") });
    // An older hub lists none, but its own next reset is the one it spends.
    expect(
      composer(machine("native", read(early, names("second"))), hub("hub", read(late, other))),
    ).toEqual({
      count: 2,
      expires: expiry("first"),
      input: viaHub("hub", "first"),
    });
  });
});
