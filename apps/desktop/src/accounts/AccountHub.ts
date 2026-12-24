// @effect-diagnostics globalTimers:off -- Supervises processes with deadlines outside any Effect fiber.
import type {
  DesktopAccountClaimResult,
  DesktopAccountProfile,
  DesktopAccountsState,
  DesktopAccountSwitchResult,
} from "@specweave-studio/contracts";

import { ACCOUNT_RELAUNCH_EXIT_CODE } from "./accountChildMode.ts";
import {
  activateEntry,
  addEntry,
  canAddEntry,
  claimEntry,
  findEntry,
  listedEntries,
  MAIN_ACCOUNT_ENTRY_ID,
  removeEntry,
  restoreEntry,
  setEntryPort,
  signOutEntry,
  type AccountEntries,
} from "./accountEntries.ts";
import {
  readChildMessage,
  type AccountRequest,
  type AccountResponse,
  type AccountWindowPlacement,
  type HubMessage,
} from "./hubProtocol.ts";

/** One running account process, as far as the hub uses it. */
export interface AccountProcess {
  readonly send: (message: HubMessage) => void;
  readonly onMessage: (listener: (raw: unknown) => void) => void;
  readonly onExit: (listener: (code: number | null) => void) => void;
  readonly kill: () => void;
}

export interface AccountHubDependencies {
  readonly initial: AccountEntries;
  /** Resolves once the list is on disk. */
  readonly save: (state: AccountEntries) => Promise<void>;
  readonly newId: () => string;
  /** Deletes the sign-in kept in an extra account's home. The rest of the home stays. */
  readonly forgetSignIn: (id: string) => Promise<void>;
  /** Resolves once no server runs on an extra account's home; rejects when one stays. */
  readonly serverGone: (id: string) => Promise<void>;
  /** The stored port when it is free, else another free one not in `taken`. */
  readonly pickPort: (stored: number | null, taken: ReadonlySet<number>) => Promise<number>;
  readonly spawn: (input: {
    readonly id: string;
    readonly port: number;
    /** It opens on screen by itself, as the app does with one account. */
    readonly shown: boolean;
  }) => AccountProcess;
  /** The main account's own window. */
  readonly own: {
    readonly show: (placement: AccountWindowPlacement | null) => Promise<void>;
    readonly hide: () => void;
    readonly placement: () => AccountWindowPlacement | null;
    readonly publish: (state: DesktopAccountsState) => void;
    readonly signOut: () => void;
    /** Off macOS: the shown account closed its last window. */
    readonly windowsClosed: () => void;
    readonly quit: () => void;
  };
  readonly log: (message: string, details?: Readonly<Record<string, unknown>>) => void;
  /**
   * False while the main account's server is an older build that does not know other
   * accounts: its cleanup could stop their processes or delete their homes. Asked before
   * every start, so an updated service lets them start without an app restart. Omitted: true.
   */
  readonly othersAllowed?: () => Promise<boolean>;
  readonly limits?: Partial<typeof ACCOUNT_HUB_LIMITS>;
}

export const ACCOUNT_HUB_LIMITS = {
  readyMs: 90_000,
  shownMs: 20_000,
  stopMs: 10_000,
  signOutMs: 10_000,
  idleMs: 10_000,
  restartDelayMs: 5_000,
  warmUpMs: 10_000,
  /** How often a refused start looks again at the main account's server. */
  serviceCheckMs: 15_000,
  /** Crashes in a row before the hub leaves an account closed until it is opened again. */
  restarts: 3,
};

interface RunningAccount {
  readonly process: AccountProcess;
  readonly ready: Promise<boolean>;
  readonly exited: Promise<void>;
  placement: AccountWindowPlacement | null;
  unread: number;
  /** Set while this account's window waits for a sign-in link; the newest wins. */
  waitingSince: number | null;
  stopping: boolean;
  shown: (() => void) | null;
  signedOut: (() => void) | null;
  idle: { readonly request: number; readonly answer: (idle: boolean) => void } | null;
}

/** Resolves to `fallback` when `promise` takes longer than `ms`. */
const within = <A>(promise: Promise<A>, ms: number, fallback: A): Promise<A> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });

/**
 * Owns the account list and the processes of the extra accounts. Exactly one account's
 * main window is shown at a time (`shownId`); a switch hides the old one only after the new
 * one has said it is on screen.
 */
export class AccountHub {
  private readonly deps: AccountHubDependencies;
  private readonly limits: typeof ACCOUNT_HUB_LIMITS;
  private entries: AccountEntries;
  private readonly running = new Map<string, RunningAccount>();
  private readonly starting = new Map<string, Promise<RunningAccount | null>>();
  private readonly crashes = new Map<string, number>();
  private shownId: string;
  private switching: Promise<unknown> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private stopped = false;
  private counter = 0;
  private ownWaitingSince: number | null = null;
  private ownUnread = 0;
  /** Set while `othersAllowed` says no; a timer asks again until it says yes. */
  private othersBlocked = false;
  private blockedCheck: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: AccountHubDependencies) {
    this.deps = deps;
    this.limits = { ...ACCOUNT_HUB_LIMITS, ...deps.limits };
    this.entries = deps.initial;
    // The account last used opens first, and nothing of another one shows before it.
    const last = findEntry(deps.initial, deps.initial.activeId);
    this.shownId = last !== undefined && last.profile !== null ? last.id : MAIN_ACCOUNT_ENTRY_ID;
  }

  get shown(): string {
    return this.shownId;
  }

  stateFor(id: string): DesktopAccountsState {
    const self = findEntry(this.entries, id);
    return {
      accounts: listedEntries(this.entries).map((entry) => ({
        id: entry.id,
        name: entry.profile?.name ?? null,
        email: entry.profile?.email ?? null,
        imageUrl: entry.profile?.imageUrl ?? null,
        signedIn: entry.signedIn,
        current: entry.id === id,
        main: entry.id === MAIN_ACCOUNT_ENTRY_ID,
        unread:
          entry.id === MAIN_ACCOUNT_ENTRY_ID
            ? this.ownUnread
            : (this.running.get(entry.id)?.unread ?? 0),
      })),
      canAdd: canAddEntry(this.entries),
      adding: id !== MAIN_ACCOUNT_ENTRY_ID && self?.profile === null,
      ...(id === MAIN_ACCOUNT_ENTRY_ID ? {} : { extraAccount: true }),
      ...(this.othersBlocked ? { othersBlocked: "service-outdated" as const } : {}),
    };
  }

  /**
   * Whether another account may start beside the main account's server. A change is
   * published; while it says no, it is asked again every `serviceCheckMs`, and the signed-in
   * accounts start once it says yes.
   */
  private async othersAllowed(): Promise<boolean> {
    const ask = this.deps.othersAllowed;
    const allowed = ask === undefined ? true : await ask().catch(() => false);
    if (this.blockedCheck !== null) {
      clearTimeout(this.blockedCheck);
      this.blockedCheck = null;
    }
    if (!allowed && !this.stopped) {
      this.blockedCheck = setTimeout(() => {
        this.blockedCheck = null;
        void this.othersAllowed();
      }, this.limits.serviceCheckMs);
      this.blockedCheck.unref?.();
    }
    if (allowed === !this.othersBlocked) return allowed;
    this.othersBlocked = !allowed;
    this.deps.log(
      allowed ? "other accounts may start" : "other accounts wait for a service update",
    );
    this.publish();
    if (allowed) void this.startSignedIn();
    return allowed;
  }

  private isRunning(id: string): boolean {
    const account = this.running.get(id);
    return account !== undefined && !account.stopping;
  }

  /** Opens the account last used, then starts the other signed-in ones one at a time. */
  async restore(): Promise<void> {
    if (this.shownId !== MAIN_ACCOUNT_ENTRY_ID && (await this.reveal()) !== "ok") {
      await this.switchTo(MAIN_ACCOUNT_ENTRY_ID);
    }
    await this.startSignedIn(this.limits.warmUpMs);
  }

  async startSignedIn(delayMs = 0): Promise<void> {
    const waiting = listedEntries(this.entries).filter(
      (entry) =>
        entry.id !== MAIN_ACCOUNT_ENTRY_ID && entry.signedIn && !this.running.has(entry.id),
    );
    // The window on screen comes first; the others start behind it.
    if (waiting.length > 0 && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    for (const entry of waiting) {
      if (this.stopped) return;
      if (findEntry(this.entries, entry.id)?.signedIn !== true) continue;
      const account = await this.ensureRunning(entry.id);
      if (account !== null) await within(account.ready, this.limits.readyMs, false);
    }
  }

  /** Handles a request from an account's window, the main one included. */
  async handle(from: string, request: AccountRequest): Promise<AccountResponse> {
    switch (request._tag) {
      case "switch":
        return { _tag: "switched", result: await this.switchTo(request.accountId) };
      case "add":
        return { _tag: "switched", result: await this.add() };
      case "claim":
        return {
          _tag: "claimed",
          result: await this.claim(from, request.profile, request.previousOwner),
        };
      case "signed-out":
        this.running.get(from)?.signedOut?.();
        await this.update(signOutEntry(this.entries, from));
        return { _tag: "done" };
      case "remove":
        await this.remove(request.accountId);
        return { _tag: "done" };
      case "sign-out-all":
        await this.signOutAll();
        return { _tag: "done" };
      case "reveal":
        return { _tag: "switched", result: await this.switchTo(from) };
      case "quit-all":
        this.deps.own.quit();
        return { _tag: "done" };
    }
  }

  switchTo(id: string): Promise<DesktopAccountSwitchResult> {
    const next = this.switching.then(() => this.performSwitch(id));
    this.switching = next.catch(() => undefined);
    return next;
  }

  /** The Dock, a second launch or a notification asks for the app: bring its account forward. */
  reveal(): Promise<DesktopAccountSwitchResult> {
    return this.switchTo(this.shownId);
  }

  private async performSwitch(id: string): Promise<DesktopAccountSwitchResult> {
    if (this.stopped) return "failed";
    const next = activateEntry(this.entries, id);
    if (next === null) return "not-found";
    // Never a new process beside a server that could stop it or delete its home.
    if (id !== MAIN_ACCOUNT_ENTRY_ID && !this.isRunning(id) && !(await this.othersAllowed())) {
      this.deps.log("account waits for a service update", { account: id });
      this.closeAbandonedAdd(id);
      return "service-outdated";
    }
    const previousId = this.shownId;
    const placement =
      previousId === id
        ? null
        : previousId === MAIN_ACCOUNT_ENTRY_ID
          ? this.deps.own.placement()
          : (this.running.get(previousId)?.placement ?? null);
    if (id === MAIN_ACCOUNT_ENTRY_ID) {
      await this.deps.own.show(placement);
    } else if (!(await this.showChild(id, placement))) {
      this.deps.log("account window did not open", { account: id });
      this.closeAbandonedAdd(id);
      return "failed";
    }
    this.shownId = id;
    if (previousId !== id) {
      if (previousId === MAIN_ACCOUNT_ENTRY_ID) this.deps.own.hide();
      else this.running.get(previousId)?.process.send({ _tag: "hide" });
      this.closeAbandonedAdd(previousId);
    }
    await this.update(
      next.activeId === this.entries.activeId ? this.entries : { ...this.entries, activeId: id },
    );
    return "ok";
  }

  private async showChild(id: string, placement: AccountWindowPlacement | null): Promise<boolean> {
    const account = await this.ensureRunning(id);
    if (account === null || !(await within(account.ready, this.limits.readyMs, false)))
      return false;
    const shown = new Promise<boolean>((resolve) => {
      account.shown = () => resolve(true);
      void account.exited.then(() => resolve(false));
    });
    account.process.send({ _tag: "show", placement });
    const answered = await within(shown, this.limits.shownMs, false);
    account.shown = null;
    // A late window must not come up over the account that stayed.
    if (!answered) account.process.send({ _tag: "hide" });
    return answered;
  }

  /** An "Add account" nobody signed in to is stopped once its window is left. */
  private closeAbandonedAdd(id: string): void {
    if (id !== MAIN_ACCOUNT_ENTRY_ID && findEntry(this.entries, id)?.profile === null) {
      void this.stopAccount(id);
    }
  }

  private async add(): Promise<DesktopAccountSwitchResult> {
    const added = addEntry(this.entries, this.deps.newId());
    if (added === null) return "full";
    if (!(await this.othersAllowed())) return "service-outdated";
    await this.update(added.state);
    return this.switchTo(added.id);
  }

  private async claim(
    from: string,
    profile: DesktopAccountProfile,
    previousOwner: string | null,
  ): Promise<DesktopAccountClaimResult> {
    const { state, outcome } = claimEntry(
      this.entries,
      from,
      profile,
      from === MAIN_ACCOUNT_ENTRY_ID ? previousOwner : null,
    );
    let next = state;
    if (outcome.status === "elsewhere") {
      const restored = restoreEntry(state, outcome.accountId, from);
      if (restored === null) return { status: "separate" };
      next = restored;
    }
    // Saved first, so a crash right after cannot leave the data without its owner.
    await this.update(next);
    return outcome;
  }

  private async remove(id: string): Promise<void> {
    // In line with the switches, so none can show the account while it goes.
    const removal = this.switching.then(() => this.takeOff(id));
    this.switching = removal.catch(() => undefined);
    const taken = await removal;
    if (taken === null) return;
    await within(taken.signedOut, this.limits.signOutMs, undefined);
    // Signed in again meanwhile and put back: the process and its sign-in are in use.
    if (findEntry(this.entries, id)?.removed !== true) return;
    await this.stopAccount(id);
    // Also when the account was offline, or its process was not running.
    await this.deps.forgetSignIn(id);
  }

  /** Null when nothing is left to do: no such entry, or the main account's. */
  private async takeOff(id: string): Promise<{ readonly signedOut: Promise<unknown> } | null> {
    const entry = findEntry(this.entries, id);
    if (entry === undefined || entry.removed) return null;
    const next = removeEntry(this.entries, id);
    if (next === this.entries) return null;
    const account = this.running.get(id);
    let signedOut: Promise<unknown> = Promise.resolve();
    if (id === MAIN_ACCOUNT_ENTRY_ID) this.deps.own.signOut();
    else if (account !== undefined && entry.signedIn) {
      signedOut = Promise.race([
        new Promise<void>((resolve) => (account.signedOut = resolve)),
        account.exited,
      ]);
      account.process.send({ _tag: "sign-out" });
    }
    if (this.shownId === id && (await this.performSwitch(next.activeId)) !== "ok") {
      await this.performSwitch(MAIN_ACCOUNT_ENTRY_ID);
    }
    await this.update(removeEntry(this.entries, id));
    return id === MAIN_ACCOUNT_ENTRY_ID ? null : { signedOut };
  }

  private async signOutAll(): Promise<void> {
    for (const account of this.running.values()) account.process.send({ _tag: "sign-out" });
    this.deps.own.signOut();
    // Without a process no window signs them out: their sign-in ends here.
    const idle = this.entries.entries.filter(
      (entry) =>
        entry.id !== MAIN_ACCOUNT_ENTRY_ID && entry.signedIn && !this.running.has(entry.id),
    );
    await this.update(idle.reduce((state, entry) => signOutEntry(state, entry.id), this.entries));
    await Promise.all(idle.map((entry) => this.deps.forgetSignIn(entry.id)));
  }

  get othersRunning(): boolean {
    return this.running.size > 0;
  }

  setOwnUnread(count: number): void {
    if (count === this.ownUnread) return;
    this.ownUnread = count;
    this.publish();
  }

  /** The main account's own window waits for a sign-in link, or no longer does. */
  setOwnWaitingForLink(waiting: boolean): void {
    this.ownWaitingSince = waiting ? this.nextNumber() : null;
  }

  /**
   * Sends a link the system gave to this process on to the account that waits for one, else
   * to the account on screen. True when an extra account took it.
   */
  routeLink(url: string, kind: "sign-in" | "other"): boolean {
    let target: RunningAccount | undefined;
    if (kind === "sign-in") {
      let newest = this.ownWaitingSince ?? -1;
      for (const account of this.running.values()) {
        if (!account.stopping && account.waitingSince !== null && account.waitingSince > newest) {
          newest = account.waitingSince;
          target = account;
        }
      }
      if (target === undefined) return false;
    } else {
      target = this.running.get(this.shownId);
    }
    if (target === undefined || target.stopping) return false;
    target.process.send({ _tag: "link", url });
    return true;
  }

  /** True when every running account took a hold on new work. Release it with `releaseIdle`. */
  async holdIdle(): Promise<boolean> {
    const answers = await Promise.all(
      [...this.running.values()].map((account) => {
        const request = this.nextNumber();
        const answer = new Promise<boolean>((resolve) => {
          account.idle = { request, answer: resolve };
          void account.exited.then(() => resolve(false));
        });
        account.process.send({ _tag: "idle-hold", request });
        return within(answer, this.limits.idleMs, false);
      }),
    );
    const idle = answers.every(Boolean);
    if (!idle) this.releaseIdle();
    return idle;
  }

  releaseIdle(): void {
    for (const account of this.running.values()) account.process.send({ _tag: "idle-release" });
  }

  /** Stops every extra account, for a quit or an update. `resume` undoes it. */
  async stopAll(): Promise<void> {
    this.stopped = true;
    if (this.blockedCheck !== null) clearTimeout(this.blockedCheck);
    this.blockedCheck = null;
    // A start still on its way checks `stopped` before it spawns; one past it is running.
    await Promise.all([...this.running.keys()].map((id) => this.stopAccount(id)));
    await this.saving;
  }

  /** An update that did not go through: the accounts come back. */
  async resume(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    // `stopAll` ended the re-check: a blocked hub asks again, so the menu hint cannot stay.
    if (this.othersBlocked) void this.othersAllowed();
    if (this.shownId !== MAIN_ACCOUNT_ENTRY_ID && (await this.reveal()) !== "ok") {
      await this.switchTo(MAIN_ACCOUNT_ENTRY_ID);
    }
    await this.startSignedIn();
  }

  private async stopAccount(id: string): Promise<void> {
    const account = this.running.get(id);
    if (account === undefined) return;
    account.stopping = true;
    account.process.send({ _tag: "stop" });
    const exited = account.exited.then(() => true);
    if (await within(exited, this.limits.stopMs, false)) return;
    this.deps.log("account process did not stop; ending it", { account: id });
    account.process.kill();
    await within(exited, this.limits.stopMs, false);
  }

  private ensureRunning(id: string): Promise<RunningAccount | null> {
    const current = this.running.get(id);
    if (current !== undefined && !current.stopping) return Promise.resolve(current);
    const pending = this.starting.get(id);
    if (pending !== undefined) return pending;
    const start = this.startAccount(id, current).finally(() => this.starting.delete(id));
    this.starting.set(id, start);
    return start;
  }

  private async startAccount(
    id: string,
    leaving: RunningAccount | undefined,
  ): Promise<RunningAccount | null> {
    try {
      // Two processes on one home would write one database.
      if (leaving !== undefined) await leaving.exited;
      await this.deps.serverGone(id);
      const taken = new Set(
        this.entries.entries.flatMap((entry) =>
          entry.id !== id && entry.port !== null ? [entry.port] : [],
        ),
      );
      const port = await this.deps.pickPort(findEntry(this.entries, id)?.port ?? null, taken);
      if (!this.mayStart(id) || !(await this.othersAllowed())) return null;
      await this.update(setEntryPort(this.entries, id, port));
      if (!this.mayStart(id)) return null;
      return this.supervise(id, this.deps.spawn({ id, port, shown: this.shownId === id }));
    } catch (error) {
      this.deps.log("could not start an account process", { account: id, error: String(error) });
      return null;
    }
  }

  /** Not while stopping everything, and never an account taken off the list meanwhile. */
  private mayStart(id: string): boolean {
    return !this.stopped && findEntry(this.entries, id)?.removed === false;
  }

  private supervise(id: string, process: AccountProcess): RunningAccount {
    let markReady: (ready: boolean) => void = () => undefined;
    let markExited: () => void = () => undefined;
    const account: RunningAccount = {
      process,
      ready: new Promise((resolve) => (markReady = resolve)),
      exited: new Promise((resolve) => (markExited = resolve)),
      placement: null,
      unread: 0,
      waitingSince: null,
      stopping: false,
      shown: null,
      signedOut: null,
      idle: null,
    };
    this.running.set(id, account);
    process.onMessage((raw) => {
      const message = readChildMessage(raw);
      if (message === null) return;
      switch (message._tag) {
        case "ready":
          process.send({ _tag: "state", state: this.stateFor(id) });
          markReady(true);
          return;
        case "shown":
          this.crashes.delete(id);
          account.shown?.();
          return;
        case "placed":
          account.placement = message.placement;
          return;
        case "windows-closed":
          if (this.shownId === id) this.deps.own.windowsClosed();
          return;
        case "waiting-for-link":
          account.waitingSince = message.waiting ? this.nextNumber() : null;
          return;
        case "unread":
          if (account.unread === message.count) return;
          account.unread = message.count;
          this.publish();
          return;
        case "idle-held":
          if (account.idle?.request === message.request) account.idle.answer(message.idle);
          return;
        case "request":
          void this.handle(id, message.body).then((response) =>
            process.send({ _tag: "response", request: message.request, response }),
          );
          return;
      }
    });
    process.onExit((code) => {
      if (this.running.get(id) === account) this.running.delete(id);
      markReady(false);
      markExited();
      if (account.unread > 0) this.publish();
      if (account.stopping || this.stopped) return;
      this.recover(id, code);
    });
    return account;
  }

  /** An account process ended by itself: a relaunch it asked for, or a crash. */
  private recover(id: string, code: number | null): void {
    const wasShown = this.shownId === id;
    const relaunch = code === ACCOUNT_RELAUNCH_EXIT_CODE;
    this.deps.log("account process ended", { account: id, code, relaunch });
    if (relaunch && wasShown) {
      void this.switchTo(id).then((result) => {
        if (result !== "ok") void this.switchTo(MAIN_ACCOUNT_ENTRY_ID);
      });
      return;
    }
    if (wasShown) void this.switchTo(MAIN_ACCOUNT_ENTRY_ID);
    const crashes = relaunch ? 0 : (this.crashes.get(id) ?? 0) + 1;
    this.crashes.set(id, crashes);
    if (crashes > this.limits.restarts || findEntry(this.entries, id)?.signedIn !== true) return;
    setTimeout(
      () => {
        if (!this.stopped && findEntry(this.entries, id)?.signedIn === true) {
          void this.ensureRunning(id);
        }
      },
      relaunch ? 0 : this.limits.restartDelayMs,
    );
  }

  /** Tells every window the list as it is now. */
  private publish(): void {
    this.deps.own.publish(this.stateFor(MAIN_ACCOUNT_ENTRY_ID));
    for (const [id, account] of this.running) {
      account.process.send({ _tag: "state", state: this.stateFor(id) });
    }
  }

  private nextNumber(): number {
    this.counter += 1;
    return this.counter;
  }

  /** Applies a new list, tells every window, and resolves once it is saved. */
  private update(state: AccountEntries): Promise<void> {
    if (state === this.entries) return this.saving;
    this.entries = state;
    this.publish();
    this.saving = this.saving
      .then(() => this.deps.save(this.entries))
      .catch((error: unknown) =>
        this.deps.log("could not save the account list", { error: String(error) }),
      );
    return this.saving;
  }
}
