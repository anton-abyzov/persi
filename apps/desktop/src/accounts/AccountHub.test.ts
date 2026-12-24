import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AccountHub } from "./AccountHub.ts";
import { initialAccountEntries, type AccountEntries } from "./accountEntries.ts";
import type { ChildMessage, HubMessage } from "./hubProtocol.ts";

const placement = {
  x: 1,
  y: 2,
  width: 900,
  height: 700,
  maximized: false,
  fullScreen: false,
};
const person = (userId: string) => ({ userId, name: userId, email: null, imageUrl: null });
const entry = (id: string, userId: string, signedIn = true) => ({
  id,
  profile: person(userId),
  signedIn,
  removed: false,
  port: null,
});
const listOf = (...entries: ReadonlyArray<AccountEntries["entries"][number]>): AccountEntries => ({
  version: 1,
  activeId: "main",
  entries,
});

class FakeProcess {
  readonly sent: Array<HubMessage> = [];
  private listener: (raw: unknown) => void = () => undefined;
  private exitListener: (code: number | null) => void = () => undefined;
  behaviour: { ready: boolean; shows: boolean; stops: boolean };
  killed = false;
  readonly id: string;
  constructor(id: string, behaviour: FakeProcess["behaviour"]) {
    this.id = id;
    this.behaviour = behaviour;
    if (behaviour.ready) queueMicrotask(() => this.say({ _tag: "ready" }));
  }
  say(message: ChildMessage) {
    this.listener(message);
  }
  exit(code: number | null) {
    this.exitListener(code);
  }
  send = (message: HubMessage) => {
    this.sent.push(message);
    if (message._tag === "show" && this.behaviour.shows) this.say({ _tag: "shown" });
    if (message._tag === "stop" && this.behaviour.stops) queueMicrotask(() => this.exit(0));
  };
  onMessage = (listener: (raw: unknown) => void) => {
    this.listener = listener;
  };
  onExit = (listener: (code: number | null) => void) => {
    this.exitListener = listener;
  };
  kill = () => {
    this.killed = true;
    this.exit(null);
  };
  tags() {
    return this.sent.map((message) => message._tag).filter((tag) => tag !== "state");
  }
}

function harness(
  initial: AccountEntries = initialAccountEntries,
  signOutMs = 30,
  othersAllowed?: () => Promise<boolean>,
) {
  const processes: Array<FakeProcess> = [];
  const behaviour = { ready: true, shows: true, stops: true };
  const saved: Array<AccountEntries> = [];
  const own = {
    show: vi.fn(async () => undefined),
    hide: vi.fn(),
    placement: () => placement,
    publish: vi.fn(),
    signOut: vi.fn(),
    windowsClosed: vi.fn(),
    quit: vi.fn(),
  };
  const forgetSignIn = vi.fn(async (_id: string) => undefined);
  const serverGone = vi.fn(async (_id: string) => undefined as void);
  let ids = 1;
  const hub = new AccountHub({
    initial,
    save: async (state) => void saved.push(state),
    forgetSignIn,
    serverGone,
    newId: () => `n${(ids += 1)}`,
    pickPort: async (stored, taken) => {
      let port = stored ?? 9000;
      while (taken.has(port)) port += 1;
      return port;
    },
    spawn: ({ id }) => {
      const created = new FakeProcess(id, { ...behaviour });
      processes.push(created);
      return created;
    },
    own,
    log: () => undefined,
    ...(othersAllowed === undefined ? {} : { othersAllowed }),
    limits: {
      readyMs: 30,
      shownMs: 30,
      stopMs: 30,
      idleMs: 30,
      restartDelayMs: 5,
      restarts: 1,
      warmUpMs: 1,
      signOutMs,
      serviceCheckMs: 5,
    },
  });
  const last = () => saved[saved.length - 1]!;
  return { hub, processes, behaviour, own, saved, last, forgetSignIn, serverGone };
}

describe("AccountHub", () => {
  afterEach(() => vi.useRealTimers());

  it("adds an account, shows it at the same place and hides the current one after it", async () => {
    const { hub, processes, own, last } = harness();
    expect(await hub.handle("main", { _tag: "add" })).toEqual({ _tag: "switched", result: "ok" });
    const [child] = processes;
    expect(child!.sent).toContainEqual({ _tag: "show", placement });
    expect(own.hide).toHaveBeenCalledOnce();
    expect(hub.stateFor(child!.id).adding).toBe(true);
    await hub.handle(child!.id, { _tag: "claim", profile: person("u2"), previousOwner: null });
    expect(hub.stateFor(child!.id)).toMatchObject({
      adding: false,
      accounts: [{}, { id: child!.id, signedIn: true }],
    });
    expect(last().activeId).toBe(child!.id);
  });

  it("keeps the current window when the other account does not open", async () => {
    const { hub, processes, behaviour, own } = harness(
      listOf(entry("main", "u1"), entry("b", "u2")),
    );
    behaviour.shows = false;
    expect(await hub.switchTo("b")).toBe("failed");
    expect(own.hide).not.toHaveBeenCalled();
    expect(hub.shown).toBe("main");
    // It may still come up late: it is told to stay hidden.
    expect(processes[0]!.tags()).toEqual(["show", "hide"]);
  });

  it("runs quick switches in order and ends on the last one", async () => {
    const { hub, own } = harness(listOf(entry("main", "u1"), entry("b", "u2"), entry("c", "u3")));
    const results = await Promise.all([hub.switchTo("b"), hub.switchTo("c"), hub.switchTo("main")]);
    expect(results).toEqual(["ok", "ok", "ok"]);
    expect(hub.shown).toBe("main");
    expect(own.show).toHaveBeenCalledOnce();
  });

  it("starts one process per account and gives each its own port", async () => {
    const { hub, processes, last } = harness(
      listOf(entry("main", "u1"), entry("b", "u2"), entry("c", "u3"), entry("d", "u4", false)),
    );
    await Promise.all([hub.startSignedIn(), hub.switchTo("b")]);
    expect(processes.map((process) => process.id).toSorted()).toEqual(["b", "c"]);
    const ports = last().entries.flatMap((item) => (item.port === null ? [] : [item.port]));
    expect(new Set(ports).size).toBe(2);
  });

  it("stops an add that was left without a sign-in and lists nothing for it", async () => {
    const { hub, processes } = harness(listOf(entry("main", "u1")));
    await hub.handle("main", { _tag: "add" });
    await hub.switchTo("main");
    await vi.waitFor(() => expect(processes[0]!.tags()).toContain("stop"));
    expect(hub.stateFor("main").accounts).toHaveLength(1);
    // Adding again waits for that process to be gone, on the same home.
    await hub.handle("main", { _tag: "add" });
    expect(processes.map((process) => process.id)).toEqual(["n2", "n2"]);
  });

  it("refuses an account that has its own entry and never accepts a stranger's data", async () => {
    const { hub } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    const claim = (from: string, userId: string) =>
      hub.handle(from, { _tag: "claim", profile: person(userId), previousOwner: "u9" });
    expect(await claim("main", "u2")).toMatchObject({
      result: { status: "elsewhere", accountId: "b" },
    });
    expect(await claim("main", "u3")).toMatchObject({ result: { status: "separate" } });
  });

  it("goes back to the main account when the shown one crashes, and starts it again once", async () => {
    vi.useFakeTimers();
    const { hub, processes, own } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.switchTo("b");
    processes[0]!.exit(1);
    await vi.waitFor(() => expect(hub.shown).toBe("main"));
    expect(own.show).toHaveBeenCalled();
    await vi.waitFor(() => expect(processes).toHaveLength(2));
    processes[1]!.exit(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(processes).toHaveLength(2);
  });

  it("never starts an account beside its previous server", async () => {
    const { hub, processes, serverGone } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    let gone: () => void = () => undefined;
    serverGone.mockImplementationOnce(() => new Promise<void>((resolve) => (gone = resolve)));
    const switching = hub.switchTo("b");
    await vi.waitFor(() => expect(serverGone).toHaveBeenCalledWith("b"));
    expect(processes).toHaveLength(0);
    gone();
    expect(await switching).toBe("ok");
    expect(processes).toHaveLength(1);

    const stuck = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    stuck.serverGone.mockRejectedValueOnce(new Error("still runs"));
    expect(await stuck.hub.switchTo("b")).toBe("failed");
    expect(stuck.processes).toHaveLength(0);
  });

  it("opens an account again when it asked for a relaunch", async () => {
    const { hub, processes } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.switchTo("b");
    processes[0]!.exit(75);
    await vi.waitFor(() => expect(processes[1]?.tags()).toEqual(["show"]));
    expect(hub.shown).toBe("b");
  });

  it("stops every account before a quit or an update and brings them back if it fails", async () => {
    const { hub, processes, behaviour } = harness(
      listOf(entry("main", "u1"), entry("b", "u2"), entry("c", "u3")),
    );
    await hub.startSignedIn();
    processes[1]!.behaviour.stops = false;
    await hub.stopAll();
    expect(processes.map((process) => process.killed)).toEqual([false, true]);
    expect(await hub.switchTo("b")).toBe("failed");
    behaviour.stops = true;
    await hub.resume();
    expect(processes).toHaveLength(4);
  });

  it("holds new work only when every account agrees", async () => {
    const { hub, processes } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    expect(await hub.holdIdle()).toBe(true);
    await hub.startSignedIn();
    const child = processes[0]!;
    const answer = (idle: boolean) => {
      const held = hub.holdIdle();
      const asked = child.sent.filter((message) => message._tag === "idle-hold").at(-1)!;
      child.say({ _tag: "idle-held", request: asked.request, idle });
      return held;
    };
    expect(await answer(true)).toBe(true);
    expect(await answer(false)).toBe(false);
    expect(child.tags().at(-1)).toBe("idle-release");
    // No answer is not idle.
    expect(await hub.holdIdle()).toBe(false);
  });

  it("opens the account used last and falls back to the main one", async () => {
    const list = { ...listOf(entry("main", "u1"), entry("b", "u2")), activeId: "b" };
    const good = harness(list);
    expect(good.hub.shown).toBe("b");
    await good.hub.restore();
    expect(good.own.show).not.toHaveBeenCalled();
    expect(good.processes[0]!.sent).toContainEqual({ _tag: "show", placement: null });

    const bad = harness(list);
    bad.behaviour.ready = false;
    await bad.hub.restore();
    expect(bad.hub.shown).toBe("main");
    expect(bad.own.show).toHaveBeenCalled();
  });

  it("shows every window how much is unread in the other accounts", async () => {
    const { hub, processes, own } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.startSignedIn();
    processes[0]!.say({ _tag: "unread", count: 3 });
    expect(own.publish.mock.lastCall?.[0].accounts[1]).toMatchObject({ id: "b", unread: 3 });
    processes[0]!.exit(1);
    expect(own.publish.mock.lastCall?.[0].accounts[1]).toMatchObject({ id: "b", unread: 0 });
  });

  it("sends a sign-in link to the account that asked last", async () => {
    const { hub, processes } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.startSignedIn();
    const child = processes[0]!;
    expect(hub.routeLink("studio://app/?a", "sign-in")).toBe(false);
    child.say({ _tag: "waiting-for-link", waiting: true });
    expect(hub.routeLink("studio://app/?a", "sign-in")).toBe(true);
    hub.setOwnWaitingForLink(true);
    expect(hub.routeLink("studio://app/?a", "sign-in")).toBe(false);
    expect(hub.routeLink("studio://app/x", "other")).toBe(false);
  });

  it("removes an account: signs it out, shows another one and stops its process", async () => {
    const { hub, processes, last, forgetSignIn } = harness(
      listOf(entry("main", "u1"), entry("b", "u2")),
    );
    await hub.switchTo("b");
    await hub.handle("main", { _tag: "remove", accountId: "b" });
    expect(forgetSignIn).toHaveBeenCalledExactlyOnceWith("b");
    expect(processes[0]!.tags()).toEqual(["show", "sign-out", "hide", "stop"]);
    expect(hub.shown).toBe("main");
    expect(last().entries[1]).toMatchObject({ removed: true, signedIn: false });
  });

  it("removes only an entry on the list", async () => {
    const { hub, forgetSignIn } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.handle("main", { _tag: "remove", accountId: ".." });
    expect(forgetSignIn).not.toHaveBeenCalled();
  });

  it("never leaves an account running that was removed while it started", async () => {
    const { hub, processes, serverGone } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    let gone: () => void = () => undefined;
    serverGone.mockImplementationOnce(() => new Promise<void>((resolve) => (gone = resolve)));
    const starting = hub.startSignedIn();
    await vi.waitFor(() => expect(serverGone).toHaveBeenCalledWith("b"));
    await hub.handle("main", { _tag: "remove", accountId: "b" });
    gone();
    await starting;
    expect(processes).toHaveLength(0);

    // A switch on its way finishes first; the removal then takes the account off the screen.
    const shown = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    let shownGone: () => void = () => undefined;
    shown.serverGone.mockImplementationOnce(
      () => new Promise<void>((resolve) => (shownGone = resolve)),
    );
    const switching = shown.hub.switchTo("b");
    await vi.waitFor(() => expect(shown.serverGone).toHaveBeenCalledWith("b"));
    const removing = shown.hub.handle("main", { _tag: "remove", accountId: "b" });
    shownGone();
    await Promise.all([switching, removing]);
    expect(shown.hub.shown).toBe("main");
    expect(shown.hub.othersRunning).toBe(false);
    expect(shown.last().activeId).toBe("main");
  });

  it("keeps an account that was signed in again while its removal waited", async () => {
    const { hub, processes, forgetSignIn } = harness(
      listOf(entry("main", "u1"), entry("b", "u2")),
      5_000,
    );
    await hub.startSignedIn();
    const removing = hub.handle("main", { _tag: "remove", accountId: "b" });
    await vi.waitFor(() => expect(processes[0]!.tags()).toContain("sign-out"));
    await hub.handle("main", { _tag: "claim", profile: person("u2"), previousOwner: null });
    expect(await hub.switchTo("b")).toBe("ok");
    processes[0]!.say({ _tag: "request", request: 1, body: { _tag: "signed-out" } });
    await removing;
    expect(processes[0]!.tags()).not.toContain("stop");
    expect(forgetSignIn).not.toHaveBeenCalled();
    expect(hub.shown).toBe("b");
  });

  it("signs out the accounts that do not run too", async () => {
    const { hub, forgetSignIn } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    await hub.handle("main", { _tag: "sign-out-all" });
    expect(forgetSignIn).toHaveBeenCalledExactlyOnceWith("b");
    expect(hub.stateFor("main").accounts[1]).toMatchObject({ id: "b", signedIn: false });
  });

  it("stops an added account whose window did not open", async () => {
    const { hub, processes, behaviour } = harness(listOf(entry("main", "u1")));
    behaviour.shows = false;
    expect(await hub.handle("main", { _tag: "add" })).toEqual({
      _tag: "switched",
      result: "failed",
    });
    await vi.waitFor(() => expect(processes[0]!.tags()).toContain("stop"));
    expect(hub.othersRunning).toBe(false);
  });

  it("stops at once while a start waits for an old server", async () => {
    const { hub, processes, serverGone } = harness(listOf(entry("main", "u1"), entry("b", "u2")));
    let gone: () => void = () => undefined;
    serverGone.mockImplementationOnce(() => new Promise<void>((resolve) => (gone = resolve)));
    const starting = hub.startSignedIn();
    await vi.waitFor(() => expect(serverGone).toHaveBeenCalledWith("b"));
    await hub.stopAll();
    gone();
    await starting;
    expect(processes).toHaveLength(0);
  });

  it("starts no account beside an older background service, and starts them once it is updated", async () => {
    let updated = false;
    const { hub, processes, own } = harness(
      listOf(entry("main", "u1"), entry("b", "u2")),
      30,
      async () => updated,
    );
    expect(await hub.switchTo("b")).toBe("service-outdated");
    expect(await hub.handle("main", { _tag: "add" })).toEqual({
      _tag: "switched",
      result: "service-outdated",
    });
    expect(processes).toHaveLength(0);
    expect(own.hide).not.toHaveBeenCalled();
    expect(hub.stateFor("main")).toMatchObject({ othersBlocked: "service-outdated" });
    expect(hub.stateFor("main").accounts).toHaveLength(2);
    updated = true;
    await vi.waitFor(() => expect(processes.map((process) => process.id)).toEqual(["b"]));
    expect(hub.stateFor("main").othersBlocked).toBeUndefined();
    expect(hub.stateFor("b").extraAccount).toBe(true);
    expect(hub.stateFor("main").extraAccount).toBeUndefined();
    await hub.stopAll();
  });
});
