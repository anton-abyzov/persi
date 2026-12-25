/**
 * Screen sharing in Settings on Linux (2018). The screen service holds the
 * switch, the grants and the session list; this asks it over the desktop side
 * socket and passes the person's choices on. Nothing here allows anything:
 * the service has the system ask a person first, and turning the service on
 * goes through pkexec.
 *
 * It connects only while Settings asks. A failed connection is tried again
 * later and later, and an unused one is closed.
 */
import type {
  ScreenShareLocalState,
  ScreenShareServiceProblem,
  ScreenShareSystemService,
} from "@specweave-studio/contracts";

import { connectDesktop, type DesktopConnection, type DesktopStream } from "./desktopConnection.ts";
import { parseToSettings, type FromSettingsMessage } from "./desktopSocket.ts";
import { asFields, isWhole } from "./linkFields.ts";

/** How long a read waits for the service, which answers at once. */
const READ_MS = 2_000;
/** A person has two minutes in the system's dialog; the service then says what is true. */
const GRANT_MS = 130_000;
/** Turning off: the service ends sessions, locks if it must, and stops. */
const OFF_MS = 40_000;
/** After it was turned on: how often and how many times its socket is tried. */
const START_EVERY_MS = 500;
const START_TRIES = 20;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Settings reads every few seconds while it is open. */
const IDLE_MS = 60_000;

export type ServiceSwitch = "enable" | "disable";
export type ServiceSwitchResult = "done" | ScreenShareServiceProblem;

export interface SettingsClientDeps {
  /** The broker's file is there: only the .deb brings it. */
  readonly installed: () => boolean;
  /** `/etc/persi/screen-host.conf`, or null when there is none. Throws when it cannot be read. */
  readonly readConfig: () => string | null;
  readonly uid: number;
  readonly open: () => DesktopStream;
  readonly runSwitch: (change: ServiceSwitch) => Promise<ServiceSwitchResult>;
  /** The session agent, which otherwise comes with the next sign-in. One that is not needed leaves. */
  readonly startAgent: () => void;
  /** Whether `sudo` works here without a password. Asked once. */
  readonly passwordlessSudo: () => Promise<boolean>;
  readonly now: () => number;
  /** Runs it later; the answer cancels. */
  readonly after: (ms: number, run: () => void) => () => void;
}

const NOTHING_HERE: ScreenShareLocalState = {
  platform: "linux",
  supported: true,
  enabled: false,
  link: "connecting",
  // Linux has no such permission; the service captures by itself.
  screenRecording: true,
  storeHealthy: true,
  storeWritable: true,
  grants: [],
  audit: [],
  active: null,
};

type Outcome = "state" | "closed" | "timeout";

export class ScreenShareSettingsClient {
  private readonly deps: SettingsClientDeps;
  private link: DesktopConnection | undefined;
  /** What the service last said on this connection. */
  private latest: ScreenShareLocalState | undefined;
  private waiting: Array<(outcome: Outcome) => void> = [];
  private failures = 0;
  private retryAt = 0;
  private stopIdle: (() => void) | undefined;
  private reading: Promise<void> | undefined;
  /** One change at a time: the service answers with states, which do not say what they answer. */
  private changes: Promise<unknown> = Promise.resolve();
  private changing = 0;
  private problem: ScreenShareServiceProblem | undefined;
  /** It was turned off from here and went away, whatever its file says until it answers again. */
  private turnedOff = false;
  private sudo: { known?: boolean } | undefined;

  constructor(deps: SettingsClientDeps) {
    this.deps = deps;
  }

  async getState(): Promise<ScreenShareLocalState> {
    const service = this.service();
    if (service !== "not_installed" && this.sudo === undefined) {
      const probe: { known?: boolean } = {};
      this.sudo = probe;
      void this.deps.passwordlessSudo().then(
        (known) => (probe.known = known),
        () => undefined,
      );
    }
    // While a change waits for its answer, a read would only take that answer away.
    // After it was turned off here, someone may have turned it on again elsewhere.
    if ((service === "on" || this.turnedOff) && this.changing === 0) await this.read();
    return this.current();
  }

  setEnabled(enabled: boolean): Promise<ScreenShareLocalState> {
    return this.change(async () => {
      this.problem = undefined;
      const service = this.service();
      if (enabled) {
        // The other user's sharing has to be turned off first; the broker refuses it too.
        if (service === "not_installed" || service === "other_user") return;
        if (service === "on" && (await this.connected())) return;
        await this.turnOn();
      } else if (service === "on" && (await this.connected())) await this.turnOff();
      else if (service === "on" || service === "other_user") await this.run("disable");
    });
  }

  removeGrant(thumbprint: string): Promise<ScreenShareLocalState> {
    return this.ask({ t: "remove_grant", thumbprint });
  }

  setUnlock(thumbprint: string, on: boolean): Promise<ScreenShareLocalState> {
    return this.ask({ t: "set_unlock", thumbprint, on });
  }

  setLogin(thumbprint: string, on: boolean): Promise<ScreenShareLocalState> {
    return this.ask({ t: "set_login", thumbprint, on });
  }

  dispose(): void {
    this.disconnect();
    this.settle("closed");
  }

  /** `on` says only that it is turned on for this user, not that it answers. */
  private service(): Exclude<ScreenShareSystemService, "not_answering"> {
    if (!this.deps.installed()) return "not_installed";
    let text: string | null;
    try {
      text = this.deps.readConfig();
    } catch {
      return "on";
    }
    if (text === null) this.turnedOff = false;
    if (text === null || this.turnedOff) return "off";
    try {
      const uid = asFields(JSON.parse(text))?.uid;
      if (isWhole(uid, 0, 0xffff_ffff) && uid !== this.deps.uid) return "other_user";
    } catch {
      // Turned on for someone; the service, if it answers, says for whom.
    }
    return "on";
  }

  private current(): ScreenShareLocalState {
    const service = this.service();
    const sudo = this.sudo?.known;
    const extra = {
      ...(sudo === undefined ? {} : { passwordlessSudo: sudo }),
      ...(this.problem === undefined ? {} : { serviceProblem: this.problem }),
    };
    if (service !== "on")
      return {
        ...NOTHING_HERE,
        supported: service !== "not_installed",
        systemService: service,
        ...extra,
      };
    return this.latest === undefined
      ? { ...NOTHING_HERE, enabled: true, systemService: "not_answering", ...extra }
      : { ...this.latest, platform: "linux", systemService: "on", ...extra };
  }

  private change(run: () => Promise<void>): Promise<ScreenShareLocalState> {
    this.changing += 1;
    const done = this.changes.then(async () => {
      try {
        await run();
        return this.current();
      } finally {
        this.changing -= 1;
      }
    });
    this.changes = done.catch(() => undefined);
    return done;
  }

  private ask(message: FromSettingsMessage): Promise<ScreenShareLocalState> {
    return this.change(async () => {
      if (this.service() !== "on" || !(await this.connected())) return;
      await this.tell(message, GRANT_MS);
    });
  }

  private async turnOn(): Promise<void> {
    if (!(await this.run("enable"))) return;
    this.turnedOff = false;
    for (let tries = 0; tries < START_TRIES; tries += 1) {
      if (await this.connected()) return this.deps.startAgent();
      await new Promise<void>((resolve) => this.deps.after(START_EVERY_MS, resolve));
    }
  }

  private async turnOff(): Promise<void> {
    const until = this.deps.now() + OFF_MS;
    let outcome = await this.tell({ t: "off" }, OFF_MS);
    // States about its ending sessions may come before it goes away.
    while (outcome === "state") outcome = await this.next(until - this.deps.now());
    if (outcome === "closed") this.turnedOff = true;
    else this.problem = "failed";
  }

  private async run(change: ServiceSwitch): Promise<boolean> {
    const result = await this.deps.runSwitch(change);
    if (result === "done") {
      this.turnedOff = change === "disable";
      return true;
    }
    this.problem = result;
    return false;
  }

  /** Connects now, whatever the wait after earlier failures, and hears the service once. */
  private async connected(): Promise<boolean> {
    this.retryAt = 0;
    await this.read();
    return this.latest !== undefined;
  }

  private read(): Promise<void> {
    this.reading ??= (async () => {
      if (!this.connect()) return;
      if ((await this.tell({ t: "get" }, READ_MS)) !== "timeout") return;
      // It took the connection and says nothing: what it said before may no longer hold.
      this.disconnect();
      this.failed();
    })().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private connect(): boolean {
    this.stayAWhile();
    if (this.link !== undefined) return true;
    if (this.deps.now() < this.retryAt) return false;
    this.link = connectDesktop("settings", this.deps.open(), {
      message: (value) => {
        const message = parseToSettings(value);
        if (message === null) throw new Error("not a state");
        this.latest = message.state;
        this.failures = 0;
        this.turnedOff = false;
        this.settle("state");
      },
      closed: () => {
        this.link = undefined;
        this.latest = undefined;
        this.failed();
        this.settle("closed");
      },
    });
    return true;
  }

  private failed(): void {
    this.retryAt = this.deps.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** this.failures);
    this.failures = Math.min(this.failures + 1, 5);
  }

  private disconnect(): void {
    this.stopIdle?.();
    this.stopIdle = undefined;
    this.link?.close();
    this.link = undefined;
    this.latest = undefined;
  }

  private stayAWhile(): void {
    this.stopIdle?.();
    this.stopIdle = this.deps.after(IDLE_MS, () => {
      if (this.changing > 0) this.stayAWhile();
      else this.disconnect();
    });
  }

  private tell(message: FromSettingsMessage, ms: number): Promise<Outcome> {
    const outcome = this.next(ms);
    this.link?.send(message);
    return outcome;
  }

  private next(ms: number): Promise<Outcome> {
    return new Promise((resolve) => {
      const cancel = this.deps.after(ms, () => {
        this.waiting = this.waiting.filter((each) => each !== done);
        resolve("timeout");
      });
      const done = (outcome: Outcome) => {
        cancel();
        resolve(outcome);
      };
      this.waiting.push(done);
    });
  }

  private settle(outcome: Outcome): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const each of waiting) each(outcome);
  }
}
