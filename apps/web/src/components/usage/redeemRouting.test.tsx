// @vitest-environment jsdom
/**
 * From several machines' and hubs' readings, through the real collectors, the
 * real button and the real confirmation, to the exact request that is sent.
 * Only the send itself, the session grants and the settings are mocked.
 */
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import {
  collectProviderUsageLimits,
  type LimitPresentations,
} from "@specweave-studio/shared/usageLimits";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../studio/machineNickname", () => ({
  useMachineNickname: (_id: string, label?: string | null) => label ?? "",
  useMachineNicknames: () => (id: string, label?: string | null) => label ?? id,
  machineNickname: (id: string, label?: string | null) => label ?? id,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "locale" }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: (environments: ReadonlyArray<{ readonly environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId)),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { consumeResetCredit: "consume", usageLimitHistory: "history" },
}));
const mocks = vi.hoisted(() => ({
  consume: vi.fn(async (_request: unknown) => ({
    _tag: "Success",
    value: { outcome: "reset" },
  })),
  other: () => Promise.resolve(undefined),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "consume" ? mocks.consume : mocks.other),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: "presentations" },
}));
vi.mock("../../localApi", () => ({ ensureLocalApi: () => ({ shell: { openExternal: vi.fn() } }) }));

import { usageLimitsBannerItem } from "../chat/ComposerUsageLimits";
import { resetBannerModel } from "./alerts/resetBanner.logic";
import { resetExpiryAccounts } from "./alerts/resetExpiry";
import { ResetExpiryBanner } from "./alerts/ResetExpiryBanner";
import { ResetCredits } from "./UsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const HOUR = 3_600_000;
const now = Date.parse("2026-09-03T12:00:00.000Z");
const iso = (hours: number) => new Date(now + hours * HOUR).toISOString();
const codex = ProviderDriverKind.make("codex");
const email = "made-up@example.com";
const local = EnvironmentId.make("local");

type Limits = NonNullable<ServerProvider["usageLimits"]>;
type Presentation = NonNullable<ReturnType<LimitPresentations["get"]>>;
type Host = readonly [EnvironmentId, Presentation];

interface Reading {
  /** Hours before now, or a time that cannot be read. */
  readonly at: number | "unknown";
  readonly balanceAt?: number | "unknown";
  readonly count: number;
  /** Hours until its next reset expires, which is what the screen shows of it. */
  readonly expires: number;
  readonly windows?: boolean;
  readonly named?: boolean;
  readonly offline?: boolean;
  /** The id of its next reset, when it is not the host's own. */
  readonly credit?: string;
  /** False on an older machine, which lets the provider pick the reset. */
  readonly chooses?: boolean;
}
const time = (at: number | "unknown") => (at === "unknown" ? at : iso(-at));

const limits = (name: string, reading: Reading): Limits => ({
  checkedAt: time(reading.at),
  ...(reading.balanceAt === undefined ? {} : { resetCreditsObservedAt: time(reading.balanceAt) }),
  windows:
    reading.windows === false
      ? []
      : [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 60,
            windowDurationMins: 7 * 24 * 60,
            resetsAt: iso(100),
          },
        ],
  resetCredits: {
    availableCount: reading.count,
    nextExpiresAt: iso(reading.expires),
    ...(reading.named === false
      ? {}
      : {
          nextCreditId: reading.credit ?? `${name}-credit`,
          fullResetExpiries: Array.from({ length: reading.count }, (_, index) => ({
            id: `${reading.credit ?? `${name}-credit`}${index === 0 ? "" : `-${index}`}`,
            expiresAt: iso(reading.expires + index),
          })),
        }),
  },
});
/** Only a machine says whether it spends the reset it is asked for. */
const machineLimits = (name: string, reading: Reading): Limits => {
  const read = limits(name, reading);
  return reading.chooses === false || !read.resetCredits
    ? read
    : { ...read, resetCredits: { ...read.resetCredits, redeemsChosenCredit: true } };
};
const connection = (reading: Reading) => ({
  phase: reading.offline ? "offline" : "connected",
});
const provider = (name: string, reading: Reading): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: codex,
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated", email },
  checkedAt: iso(0),
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: machineLimits(name, reading),
});
const source = (name: string, reading: Reading) => ({
  id: UsageLimitSourceId.make(name),
  kind: "cliproxy" as const,
  label: name,
  checkedAt: iso(0),
  accounts: [{ id: "a.json", driver: codex, email, usageLimits: limits(name, reading) }],
});
const machine = (name: string, reading: Reading): Host => [
  EnvironmentId.make(name),
  {
    entry: { target: { label: name } },
    connection: connection(reading),
    serverConfig: { providers: [provider(name, reading)] },
  },
];
const hub = (name: string, reading: Reading): Host => [
  EnvironmentId.make(name),
  {
    entry: { target: { label: name } },
    connection: connection(reading),
    serverConfig: { providers: [], usageLimitSources: [source(name, reading)] },
  },
];

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now, toFake: ["Date"] });
  mocks.consume.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const buttons = (text: RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].filter((button) =>
    text.test(button.textContent ?? ""),
  );
const click = async (button: HTMLElement | undefined | null) => {
  expect(button).toBeTruthy();
  await act(async () => button!.click());
};
const USE = /^Use reset/;
const CONFIRM = /^(Use credit|Use 1 reset)$/;

/** The dialog's button. The banner's own can read the same when the provider picks. */
const confirms = () =>
  buttons(CONFIRM).filter((button) => button.dataset.testid !== "reset-expiry-use");

interface Surface {
  readonly name: "board" | "banner" | "composer";
  readonly view: (hosts: readonly Host[]) => ReactNode;
  readonly shown: () => string;
  /** Presses Use reset, which only asks. */
  readonly ask: () => Promise<void>;
}
/** The balance in the board's popover, which closes when the confirmation opens. */
let boardShown = "";
const board: Surface = {
  name: "board",
  view: (hosts) => <UsageLimitsPooled presentations={new Map(hosts)} now={now} />,
  shown: () =>
    /\d+ banked( · expires in [\dhdm ]+)?/.exec(document.body.textContent ?? "")?.[0] ?? "",
  ask: async () => {
    if (buttons(USE).length === 0)
      await click(container.querySelector<HTMLButtonElement>("button[aria-label*='% left']"));
    expect(buttons(USE)).toHaveLength(1);
    boardShown = board.shown();
    await click(buttons(USE)[0]);
  },
};
const banner: Surface = {
  name: "banner",
  // The wiring of UsagePage.tsx, which draws one banner per warned account.
  view: (hosts) =>
    resetExpiryAccounts(new Map(hosts), now).map((warning) => (
      <ResetExpiryBanner
        key={warning.key}
        {...warning.redeem}
        label={warning.label}
        now={now}
        model={(at) =>
          resetBannerModel({
            expiring: warning.expiring.filter((credit) => Date.parse(credit.expiresAt) > at),
            available: warning.credits.availableCount,
            laterExpiresAt: warning.laterExpiresAt,
            weekly: warning.weekly,
            exact: warning.exact,
            clock: { now: at, timeZone: "UTC", locale: "en-US" },
          })
        }
      />
    )),
  shown: () =>
    [...document.querySelectorAll('[data-testid="reset-expiry-row"]')]
      .map((row) => /(\d+ d )?(\d+ h )?(\d+ min )?left/.exec(row.textContent ?? "")?.[0] ?? "?")
      .join(" + "),
  ask: async () => click(document.querySelector<HTMLElement>('[data-testid="reset-expiry-use"]')),
};
const composer: Surface = {
  name: "composer",
  // ChatView.tsx reads one machine: its own providers and its own hubs.
  view: (hosts) => {
    const configs = hosts.map(([, host]) => host.serverConfig);
    const report = collectProviderUsageLimits(
      ProviderInstanceId.make("codex"),
      configs.flatMap((config) => config?.providers ?? []),
      configs.flatMap((config) => config?.usageLimitSources ?? []),
      now,
    );
    return report ? usageLimitsBannerItem("limits", report, local, () => {}).children : null;
  },
  shown: () =>
    /\d+ reset credits? banked( · next expires in [\dhdm ]+)?/.exec(
      document.body.textContent ?? "",
    )?.[0] ?? "",
  ask: async () => {
    expect(buttons(USE)).toHaveLength(1);
    await click(buttons(USE)[0]);
  },
};

const render = (surface: Surface, hosts: readonly Host[]) =>
  act(async () => root.render(surface.view(hosts)));
const sent = () => mocks.consume.mock.calls.map(([request]) => JSON.stringify(request));

/** Opens, cancels, opens again and confirms, and returns what was shown and sent. */
async function useReset(surface: Surface, hosts: readonly Host[]) {
  await render(surface, hosts);
  let shown = surface.shown();
  await surface.ask();
  if (surface.name === "board") shown = boardShown;
  expect(confirms()).toHaveLength(1);
  expect(mocks.consume).not.toHaveBeenCalled();
  await click(buttons(/^Cancel$/)[0]);
  expect(confirms()).toHaveLength(0);
  expect(mocks.consume).not.toHaveBeenCalled();
  await surface.ask();
  expect(mocks.consume).not.toHaveBeenCalled();
  await click(confirms()[0]);
  return { shown, sent: sent() };
}

const toHub = (name: string, credit = `${name}-credit`, environmentId = name) =>
  JSON.stringify({
    environmentId,
    input: { sourceId: name, accountId: "a.json", creditId: credit },
  });
const toMachine = (name: string, credit?: string) =>
  JSON.stringify({
    environmentId: name,
    input: { instanceId: "codex", ...(credit ? { creditId: credit } : {}) },
  });

interface Case {
  readonly name: string;
  readonly surface: Surface;
  readonly hosts: readonly Host[];
  /** Input order is part of the answer: only the given one is run. */
  readonly oneOrder?: boolean;
  readonly shows: string;
  readonly sends: string;
}
const banked = (count: number, hours: number) =>
  `${count} banked · expires in ${hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${hours}h 0m`}`;
const composed = (count: number, hours: number) =>
  `${count} reset ${count === 1 ? "credit" : "credits"} banked · next expires in ${hours}h 0m`;

const near: Reading = { at: 2, count: 1, expires: 10 };
const away: Reading = { at: 1, count: 2, expires: 12, offline: true };
const noWindows = { windows: false } as const;
const native: Reading = { at: 2, count: 3, expires: 14 };
const unread = { at: "unknown" } as const;

const CASES: Case[] = [
  // 1. A connected hub against a newer offline one.
  {
    name: "1a connected hub, newer offline hub",
    surface: board,
    hosts: [hub("near", near), hub("away", away)],
    shows: banked(1, 10),
    sends: toHub("near"),
  },
  {
    name: "1b connected hub, newer offline hub without windows",
    surface: board,
    hosts: [hub("near", near), hub("away", { ...away, ...noWindows })],
    shows: banked(1, 10),
    sends: toHub("near"),
  },
  {
    name: "1c connected hub without windows, newer offline hub",
    surface: board,
    hosts: [hub("near", { ...near, ...noWindows }), hub("away", away)],
    shows: banked(1, 10),
    sends: toHub("near"),
  },
  {
    name: "1d connected machine and hub, newer offline hub",
    surface: board,
    hosts: [machine("native", { ...native, at: 3 }), hub("near", near), hub("away", away)],
    shows: banked(1, 10),
    sends: toHub("near"),
  },
  {
    name: "1e machine and hub, newer offline hub",
    surface: banner,
    hosts: [machine("native", { ...native, at: 3 }), hub("near", near), hub("away", away)],
    shows: "10 h left",
    sends: toHub("near"),
  },
  // 2. A connected machine against an offline hub that has only a balance.
  {
    name: "2a connected machine, newer offline hub without windows",
    surface: board,
    hosts: [machine("native", native), hub("away", { ...away, ...noWindows })],
    shows: banked(3, 14),
    sends: toMachine("native", "native-credit"),
  },
  {
    name: "2b connected machine, newer offline hub without windows",
    surface: banner,
    hosts: [machine("native", native), hub("away", { ...away, ...noWindows })],
    shows: "14 h left + 15 h left + 16 h left",
    sends: toMachine("native", "native-credit"),
  },
  // 3. A stale or unreadable time against a readable one.
  ...([board, banner, composer] as const).map((surface): Case => {
    const shows = { board: banked(1, 10), banner: "10 h left", composer: composed(1, 10) };
    return {
      name: "3a machine time unreadable, hub readable",
      surface,
      hosts: [machine("native", { ...native, ...unread }), hub("near", near)],
      shows: shows[surface.name],
      sends: surface === composer ? toHub("near", "near-credit", "local") : toHub("near"),
    };
  }),
  {
    name: "3b hub time unreadable, other hub readable",
    surface: board,
    hosts: [hub("bad", { ...away, offline: false, ...unread }), hub("near", near)],
    shows: banked(1, 10),
    sends: toHub("near"),
  },
  ...([banner, composer] as const).map((surface): Case => ({
    name: "3b hub time unreadable, other hub readable",
    surface,
    hosts: [
      machine("native", { ...native, at: 3 }),
      hub("bad", { ...away, offline: false, ...unread }),
      hub("near", near),
    ],
    shows: surface === banner ? "10 h left" : composed(1, 10),
    sends: surface === composer ? toHub("near", "near-credit", "local") : toHub("near"),
  })),
  {
    name: "3c connected machine unreadable, offline machine readable",
    surface: board,
    hosts: [machine("native", { ...native, ...unread }), machine("away", away)],
    shows: banked(2, 12),
    sends: toMachine("native", "away-credit"),
  },
  {
    name: "3d connected hub unreadable, offline hub readable",
    surface: board,
    hosts: [hub("near", { ...near, ...unread }), hub("away", away)],
    shows: banked(2, 12),
    sends: toHub("near", "away-credit"),
  },
  ...([board, composer] as const).map((surface): Case => ({
    name: "3e newer hub carrying an older balance, other hub read since",
    surface,
    hosts: [
      machine("native", { ...native, at: 6 }),
      hub("carried", { at: 1, balanceAt: 5, count: 2, expires: 12 }),
      hub("near", near),
    ],
    shows: surface === board ? banked(1, 10) : composed(1, 10),
    sends: surface === composer ? toHub("near", "near-credit", "local") : toHub("near"),
  })),
  // 4. A newer hub that names no credit keeps the older hub's target.
  ...([board, banner, composer] as const).flatMap((surface) =>
    ([true, false] as const).map((windows): Case => {
      const unnamed: Reading = { at: 1, count: 1, expires: 10, named: false, windows };
      const shows = {
        // Its count, without the expiry of a reset nobody can name.
        board: "1 banked",
        // It lists none, so the banner names as many of the older hub's as it counts.
        banner: "21 h left",
        composer: "1 reset credit banked",
      };
      return {
        name: `4 newer hub ${windows ? "with" : "without"} windows names no credit`,
        surface,
        hosts: [
          machine("native", { ...native, at: 6 }),
          hub("named", { at: 2, count: 2, expires: 20 }),
          hub("unnamed", unnamed),
        ],
        shows: shows[surface.name],
        sends: {
          board: toHub("named"),
          banner: toHub("named", "named-credit-1"),
          composer: toHub("named", "named-credit", "local"),
        }[surface.name],
      };
    }),
  ),
  // 5. The hub stays the target, and is asked for the reset the machine shows.
  ...([board, banner, composer] as const).map((surface): Case => {
    const shows = {
      board: banked(3, 4),
      banner: "4 h left + 5 h left + 6 h left",
      composer: composed(3, 4),
    };
    return {
      name: "5a hub read before the machine",
      surface,
      hosts: [machine("native", { at: 1, count: 3, expires: 4 }), hub("near", near)],
      shows: shows[surface.name],
      sends: toHub("near", "native-credit", surface === composer ? "local" : "near"),
    };
  }),
  {
    name: "5b connected machine, lone offline hub with windows",
    surface: board,
    hosts: [machine("native", native), hub("away", away)],
    shows: banked(3, 14),
    sends: toHub("away", "native-credit"),
  },
  {
    name: "5b connected machine, lone offline hub with windows",
    surface: banner,
    hosts: [machine("native", native), hub("away", away)],
    shows: "14 h left + 15 h left + 16 h left",
    sends: toMachine("native", "native-credit"),
  },
  ...([board, banner, composer] as const).flatMap((surface) =>
    ([0, 1] as const).map((first): Case => {
      const hubs = [
        hub("one", { at: 1, count: 1, expires: 10 }),
        hub("two", { at: 1, count: 1, expires: 12 }),
      ];
      const [name, hours] = first === 0 ? (["one", 10] as const) : (["two", 12] as const);
      const shows = {
        board: banked(1, hours),
        banner: `${hours} h left`,
        composer: composed(1, hours),
      };
      return {
        name: `5c equal times, hub ${name} listed first`,
        surface,
        oneOrder: true,
        hosts: [
          machine("native", { ...native, at: 6 }),
          ...(first === 0 ? hubs : hubs.toReversed()),
        ],
        shows: shows[surface.name],
        sends: surface === composer ? toHub(name, `${name}-credit`, "local") : toHub(name),
      };
    }),
  ),
];

const unnamedHub: Reading = { at: 1, count: 1, expires: 10, named: false };

/** Balances whose next reset cannot be promised, so no expiry stands beside Use reset. */
CASES.push(
  ...([board, composer] as const).flatMap((surface): Case[] => {
    const at = surface === composer ? "local" : "native";
    const count = (many: number) =>
      surface === board
        ? `${many} banked`
        : `${many} reset ${many === 1 ? "credit" : "credits"} banked`;
    return [
      {
        name: "7a machine that lets the provider pick",
        surface,
        hosts: [machine("native", { ...native, chooses: false })],
        shows: count(3),
        sends: toMachine(at),
      },
      {
        name: "7b machine balance that names no reset",
        surface,
        hosts: [machine("native", { at: 1, count: 1, expires: 10, named: false })],
        shows: count(1),
        sends: toMachine(at),
      },
      {
        name: "7c newer machine balance that names no reset, older hub",
        surface,
        hosts: [
          machine("native", { at: 1, count: 1, expires: 10, named: false }),
          hub("near", { ...near, count: 2 }),
        ],
        shows: count(1),
        sends: toHub("near", "near-credit", surface === composer ? "local" : "near"),
      },
      {
        name: "8 connected machine, newer hub with windows that names no reset",
        surface,
        hosts: [machine("native", { ...native, at: 6 }), hub("unnamed", unnamedHub)],
        shows: count(1),
        sends: toMachine(at),
      },
    ];
  }),
  {
    name: "8 connected machine, newer hub with windows that names no reset",
    surface: banner,
    hosts: [machine("native", { ...native, at: 6 }), hub("unnamed", unnamedHub)],
    shows: "16 h left",
    sends: toMachine("native", "native-credit-2"),
  },
  {
    name: "7d connected machine that lets the provider pick, offline balance on show",
    surface: board,
    hosts: [machine("native", { ...native, ...unread, chooses: false }), machine("away", away)],
    shows: "2 banked",
    sends: toMachine("native"),
  },
);

describe("what Use reset sends, from readings to request", () => {
  const runs = CASES.flatMap((entry) =>
    (entry.oneOrder ? ["given"] : ["given", "reversed"]).map((order) => ({
      entry,
      order,
      label: `${entry.surface.name}: ${entry.name} (${order})`,
    })),
  );
  it.each(runs)("$label", async ({ entry, order }) => {
    const hosts = order === "given" ? entry.hosts : entry.hosts.toReversed();
    const result = await useReset(entry.surface, hosts);
    expect(result).toEqual({ shown: entry.shows, sent: [entry.sends] });
  });
});

it("says on the banner that the provider picks when the machine cannot choose", async () => {
  await render(banner, [machine("native", { ...native, chooses: false })]);
  await banner.ask();
  expect(document.body.textContent).toContain("Codex picks which");
  expect(mocks.consume).not.toHaveBeenCalled();
  await click(confirms()[0]);
  expect(sent()).toEqual([toMachine("native")]);
});

describe("a reset that was already used", () => {
  const runs = [board, banner, composer].flatMap((surface) =>
    [
      ["alreadyRedeemed", "That credit was already redeemed."],
      ["noCredit", "No reset credit left."],
    ].map(([outcome, says]) => ({ surface, outcome, says })),
  );
  it.each(runs)(
    "$surface.name: $outcome ends there, with one request",
    async ({ surface, outcome, says }) => {
      mocks.consume.mockResolvedValueOnce({ _tag: "Success", value: { outcome: outcome! } });
      await render(surface, [machine("native", { ...native, at: 3 }), hub("near", near)]);
      await surface.ask();
      await click(confirms()[0]);
      expect(document.body.textContent).toContain(says);
      expect(confirms()).toHaveLength(0);
      expect(sent()).toEqual([
        toHub("near", "near-credit", surface === composer ? "local" : "near"),
      ]);
    },
  );
});

it.each([board, banner, composer])(
  "$name: a double click sends one request, and a later use another",
  async (surface) => {
    await render(surface, [machine("native", { ...native, at: 3 }), hub("near", near)]);
    const request = toHub("near", "near-credit", surface === composer ? "local" : "near");
    await surface.ask();
    const [confirm] = confirms();
    await act(async () => {
      confirm!.click();
      confirm!.click();
    });
    expect(sent()).toEqual([request]);
    await surface.ask();
    await click(confirms()[0]);
    expect(sent()).toEqual([request, request]);
  },
);

it("ends the confirmation when its credits are hidden, even if they return", async () => {
  const draw = (message: string | null) =>
    act(async () =>
      root.render(
        <ResetCredits
          environmentId={local}
          input={{ instanceId: ProviderInstanceId.make("codex") }}
          credits={{ availableCount: 1 }}
          now={now}
          banner={{ label: "studio-host", message }}
        />,
      ),
    );
  await draw("1 full reset expires soon.");
  await click(buttons(USE)[0]);
  expect(confirms()).toHaveLength(1);
  await draw(null);
  expect(confirms()).toHaveLength(0);
  await draw("1 full reset expires soon.");
  expect(confirms()).toHaveLength(0);
  expect(mocks.consume).not.toHaveBeenCalled();
});

describe("the reset on show or its target changes while the confirmation is open", () => {
  const older = { at: 3, count: 1, expires: 10 };
  const newer = { at: 1, count: 1, expires: 12 };
  const base = machine("native", { ...native, at: 6 });
  const picks = { ...native, chooses: false };
  interface Change {
    readonly name: string;
    readonly from: readonly Host[];
    readonly to: readonly Host[];
    readonly closes: boolean;
    /** What asking after the change sends, by the machine that reads the hub. */
    readonly sends: (environmentId?: string) => string;
    readonly surfaces: readonly Surface[];
  }
  const everywhere = [board, banner, composer];
  // The composer reads one machine, so a dropped connection never reaches it.
  const pooled = [board, banner];
  const changes: readonly Change[] = [
    {
      name: "6a another connected hub reports a newer reading",
      from: [base, hub("one", older)],
      to: [base, hub("one", older), hub("two", newer)],
      closes: true,
      sends: (at) => toHub("two", "two-credit", at),
      surfaces: everywhere,
    },
    {
      name: "6b the hub in use drops its connection, an older one stays",
      from: [base, hub("one", older), hub("two", newer)],
      to: [base, hub("one", older), hub("two", { ...newer, offline: true })],
      closes: true,
      sends: (at) => toHub("one", "one-credit", at),
      surfaces: pooled,
    },
    {
      name: "6c a newer hub without windows reports",
      from: [base, hub("one", older)],
      to: [base, hub("one", older), hub("two", { ...newer, ...noWindows })],
      closes: true,
      sends: (at) => toHub("two", "two-credit", at),
      surfaces: everywhere,
    },
    {
      name: "6d an offline hub's newer kept reading loads",
      from: [base, hub("one", older)],
      to: [base, hub("one", older), hub("two", { ...newer, offline: true })],
      closes: false,
      sends: (at) => toHub("one", "one-credit", at),
      surfaces: pooled,
    },
    {
      name: "6e nothing changes",
      from: [base, hub("one", older)],
      to: [base, hub("one", older)],
      closes: false,
      sends: (at) => toHub("one", "one-credit", at),
      surfaces: everywhere,
    },
    {
      name: "6f the machine shows another reset, the hub stays the target",
      from: [base, hub("one", older)],
      to: [machine("native", { at: 1, count: 1, expires: 4 }), hub("one", older)],
      closes: true,
      sends: (at) => toHub("one", "native-credit", at),
      surfaces: everywhere,
    },
    {
      name: "6g another reset is next on a machine that lets the provider pick",
      from: [machine("native", picks)],
      to: [machine("native", { ...picks, at: 1, expires: 4, credit: "later-credit" })],
      closes: true,
      sends: (at = "native") => toMachine(at),
      surfaces: everywhere,
    },
    {
      name: "6i the count drops on a machine that names no reset",
      from: [machine("native", { at: 2, count: 2, expires: 10, named: false })],
      to: [machine("native", { at: 1, count: 1, expires: 10, named: false })],
      closes: true,
      sends: (at = "native") => toMachine(at),
      // The banner lists named resets only.
      surfaces: [board, composer],
    },
    {
      name: "6j the count drops on a machine that lets the provider pick",
      from: [machine("native", picks)],
      to: [machine("native", { ...picks, at: 1, count: 2 })],
      closes: true,
      sends: (at = "native") => toMachine(at),
      surfaces: everywhere,
    },
    {
      name: "6k the expiry left out of a balance that names no reset changes",
      from: [machine("native", { at: 2, count: 2, expires: 10, named: false })],
      to: [machine("native", { at: 1, count: 2, expires: 8, named: false })],
      closes: true,
      sends: (at = "native") => toMachine(at),
      // The composer's report does not carry that expiry.
      surfaces: [board],
    },
    {
      name: "6h the last reset is gone",
      from: [base, hub("one", older)],
      to: [base, hub("one", { at: 1, count: 0, expires: 10, named: false })],
      closes: true,
      sends: () => "",
      surfaces: everywhere,
    },
  ];
  const runs = changes.flatMap((change) =>
    change.surfaces.map((surface) => ({
      surface,
      change,
      label: `${surface.name}: ${change.name}`,
    })),
  );
  it.each(runs)("$label", async ({ surface, change }) => {
    const at = surface === composer ? "local" : undefined;
    await render(surface, change.from);
    await surface.ask();
    expect(confirms()).toHaveLength(1);
    await render(surface, change.to);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(confirms()).toHaveLength(change.closes ? 0 : 1);
    if (change.closes) {
      // It is over: the old target coming back does not ask by itself.
      await render(surface, change.from);
      expect(confirms()).toHaveLength(0);
      await render(surface, change.to);
      expect(mocks.consume).not.toHaveBeenCalled();
      if (!change.sends(at)) return;
      await surface.ask();
    }
    await click(confirms()[0]);
    expect(sent()).toEqual([change.sends(at)]);
  });
});
