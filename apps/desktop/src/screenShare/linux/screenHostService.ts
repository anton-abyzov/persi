// @effect-diagnostics globalDate:off -- A plain class outside any Effect fiber; its clock is handed in and only formatted here.
/**
 * Screen sharing on a Linux machine (2018): the same store, session rules and
 * server link as in a Mac's app, in a service of its own user. Everything the
 * app does with macOS goes through the native broker instead.
 *
 * The service is on because an administrator turned it on, so the switch in
 * the store follows it. Every permission is given by a person in the system's
 * own dialog; the programs of the desktop user can only take away.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- one byte stream handed in, outside any Effect.
import type * as NodeStream from "node:stream";

import {
  SCREEN_SHARE_FEATURES,
  type ScreenShareControlBlock,
  type ScreenShareHostLink,
  type ScreenShareLocalState,
} from "@specweave-studio/contracts";

import {
  relockWithFreshHelper,
  releaseWithFreshHelper,
  startScreenControlHelper,
} from "../ScreenControlHelper.ts";
import {
  ScreenShareHost,
  type HostSocket,
  type ScreenShareHostTarget,
} from "../ScreenShareHost.ts";
import type { ScreenShareSessionDeps } from "../screenShareSession.deps.ts";
import { ScreenShareSessions } from "../screenShareSession.logic.ts";
import { screenShareHostAccess } from "../screenShareTakeBack.logic.ts";
import { ScreenShareStore, type ScreenShareStoreIo } from "../ScreenShareStore.ts";
import { BrokerControl } from "./brokerControl.ts";
import { BrokerLink, type BrokerHello } from "./brokerLink.ts";
import type { ToRulesMessage } from "./brokerMessages.ts";
import { BrokerQuestions } from "./brokerQuestions.ts";
import { BrokerScreen } from "./brokerScreen.ts";
import { DesktopPrograms } from "./desktopPrograms.ts";
import type { FromSettingsMessage } from "./desktopSocket.ts";

/** The broker says hello at once; a link that stays silent is not a broker. */
export const HELLO_MS = 10_000;
/** Long enough for the last word to reach the viewer. */
export const LAST_WORD_MS = 500;
/** How long an end waits for the screen to be locked again. The broker locks it if this is not enough. */
export const RELOCK_WAIT_MS = 8_000;
/** A store that could not be read or written is tried again this often. */
const STORE_RETRY_MS = 30_000;
/** Named to the starter of the Mac's helper, which starts nothing here. */
const BROKER = "broker";

export interface ScreenHostDeps {
  readonly now: () => number;
  /** Runs `run` once after `ms`; the result cancels it. */
  readonly after: (ms: number, run: () => void) => () => void;
  readonly store: ScreenShareStoreIo;
  readonly attempts: NonNullable<ScreenShareSessionDeps["attempts"]>;
  /** The machine's own server, for the enrolled user. */
  readonly server: (uid: number) => {
    readonly target: () => Promise<ScreenShareHostTarget | null>;
    readonly attached: () => void;
  };
  readonly open: (url: string) => HostSocket;
  /** Words only: never a payload, a name or a key. */
  readonly log: (line: string) => void;
  /** Ends the process. The broker then lets go of all input and locks if it must. */
  readonly exit: (code: number) => void;
}

interface Running {
  readonly store: ScreenShareStore;
  readonly sessions: ScreenShareSessions;
  readonly host: ScreenShareHost;
  readonly screen: BrokerScreen;
  readonly control: BrokerControl;
  readonly questions: BrokerQuestions;
  readonly programs: DesktopPrograms;
}

export class ScreenHostService {
  private readonly deps: ScreenHostDeps;
  private readonly link: BrokerLink;
  private readonly cancelHello: () => void;
  private running: Running | null = null;
  /** Hosting was turned off at this machine: nothing opens any more. */
  private turnedOff = false;
  private ending = false;

  constructor(stream: NodeStream.Duplex, deps: ScreenHostDeps) {
    this.deps = deps;
    this.cancelHello = deps.after(HELLO_MS, () => this.link.fail("no hello"));
    this.link = new BrokerLink(stream, {
      hello: (hello) => this.start(hello),
      message: (message) => this.heard(message),
      lost: (why) => {
        deps.log(`The link to the screen broker is lost: ${why}.`);
        void this.finish(1);
      },
    });
  }

  /** The service is being stopped. */
  stop(): Promise<void> {
    return this.finish(0);
  }

  private async within(ms: number, work: Promise<unknown>): Promise<void> {
    let cancel = () => {};
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        cancel = this.deps.after(ms, resolve);
      }),
    ]);
    cancel();
  }

  private async finish(code: number): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    this.cancelHello();
    const { running } = this;
    if (running !== null) {
      const { sessions, control, host, screen } = running;
      sessions.shutdown();
      // Without the broker no answer comes any more: whoever waits for one is told so.
      if (this.link.lost) {
        control.lost();
        screen.lost();
      }
      await this.within(LAST_WORD_MS, sessions.idle());
      if (!this.link.lost) await this.within(RELOCK_WAIT_MS, sessions.controlGone());
      host.stop();
    }
    this.deps.exit(code);
  }

  // -------------------------------------------------------------------------

  private start(hello: BrokerHello): void {
    this.cancelHello();
    const { deps, link } = this;
    const { now, after, log } = deps;
    const store = new ScreenShareStore(deps.store);
    const server = deps.server(hello.uid);
    const screen = new BrokerScreen(link, after);
    const questions = new BrokerQuestions(link, {
      after,
      desktop: () => screen.front() === "desktop",
      log,
    });
    // These depend on each other; each reaches the others only when called.
    const control: BrokerControl = new BrokerControl(link, {
      after,
      armed: () => screen.armed,
      login: () => sessions.loginOpen(),
    });
    const programs: DesktopPrograms = new DesktopPrograms(
      link,
      { after, now, front: screen.front, places: screen.places, displaySet: screen.displaySet },
      {
        answer: (sid, answer, unlock) => void sessions.answerPrompt(sid, answer, unlock),
        stop: () => sessions.stop(),
        bannerLost: () => sessions.bannerLost(),
        bannerChanged: screen.invalidate,
        promptGone: questions.promptGone,
        settings: (message) => this.choice(message),
        state: () => this.state(),
      },
    );
    const supported = () => !screen.unsupported && !this.turnedOff;
    const sessions: ScreenShareSessions = new ScreenShareSessions({
      store,
      get platformSupported() {
        return supported();
      },
      // There is no such permission here: what cannot be shown says why itself.
      screenRecording: () => true,
      now,
      after,
      send: (sid, payload) => host.send(sid, payload),
      close: (sid, reason) => host.close(sid, reason),
      authenticate: (_reason, approval) => questions.approve(approval),
      prompt: programs.promptDeps,
      banner: programs.bannerDeps,
      capture: {
        lockState: screen.lockState,
        generation: screen.generation,
        displays: screen.displays,
        grab: screen.grab,
        keepAwake: screen.keepAwake,
      },
      changed: () => {
        host.publishStatus();
        programs.changed();
      },
      control: {
        lockScreen: true,
        status: () => Promise.resolve(this.controlBlocked()),
        start: (events) =>
          startScreenControlHelper({ path: BROKER, ...events, spawn: control.spawn }),
        bounds: screen.bounds,
        relockOrphaned: () => relockWithFreshHelper(BROKER, control.spawn),
        releaseOrphaned: (held) => releaseWithFreshHelper(BROKER, held, control.spawn),
        // Computer use runs in the user's own app, which this service has no word to.
        controlled: () => {},
      },
      system: {
        platform: "linux",
        front: screen.front,
        noDisplay: screen.noDisplay,
        openedRemotely: () => screen.armed,
        bannerWaitMs: programs.bannerWaitMs,
        features: [SCREEN_SHARE_FEATURES.keys2],
      },
      attempts: deps.attempts,
    });
    const host: ScreenShareHost = new ScreenShareHost({
      target: server.target,
      // Only an app proves itself with one; this link signs.
      proof: () => Promise.resolve(null),
      open: deps.open,
      after,
      sessions: {
        status: () => sessions.status(),
        opened: (sid, environmentId, device, sessionLeftMs) =>
          sessions.opened(sid, environmentId, device, sessionLeftMs),
        received: (sid, payload) => sessions.received(sid, payload),
        closed: (sid, reason) => sessions.closed(sid, reason),
        disconnected: () => sessions.disconnected(),
      },
      onLink: (state) => {
        if (state === "attached") server.attached();
        log(`The link to this machine's server: ${state}.`);
        this.recordLink(store, state);
        programs.changed();
      },
      readiness: () => ({
        screenRecording: true,
        control: this.controlBlocked(),
        controlList: "",
        controlWasAllowed: false,
        platform: "linux",
        ...(screen.noDisplay() ? { reason: "no_display" } : {}),
      }),
      // 2081 D-06: this service has no window to keep a reminder in, and says so.
      onSetupRequest: () => "cannot",
      access: screenShareHostAccess(store, (thumbprint, by) =>
        sessions.removeGrant(thumbprint, by),
      ),
    });
    this.running = { store, sessions, host, screen, control, questions, programs };
    this.turnOn();
    host.start();
  }

  /** The switch follows the service. A store that cannot be kept leaves it off, and is tried again. */
  private turnOn(): void {
    const { running } = this;
    if (running === null || this.ending || this.turnedOff) return;
    const { store, host, programs } = running;
    if (!store.enabled) {
      if (!store.storeHealthy)
        this.deps.log(
          "The screen sharing store could not be opened. Every device is asked about again.",
        );
      if (!store.setEnabled(true)) {
        this.deps.log("The screen sharing store could not be written. Sharing stays off.");
        this.deps.after(STORE_RETRY_MS, () => this.turnOn());
      }
    }
    host.publishStatus();
    programs.changed();
  }

  private heard(message: ToRulesMessage): void {
    const { running } = this;
    if (running === null) return;
    const { sessions, host, screen, control, questions, programs } = running;
    switch (message.t) {
      case "control":
        return control.heard(message.line);
      case "control_ended":
        return control.ended(message.code);
      case "picture":
        return screen.heardPicture(message);
      case "ask_answer":
        return questions.heard(message.id, message.result);
      case "displays":
        if (screen.heardDisplays(message)) sessions.displaysChanged();
        break;
      case "session":
        screen.heardSession(message);
        programs.frontChanged();
        sessions.frontChanged();
        break;
      case "desktop_opened":
        return programs.opened(message.conn, message.role);
      case "desktop_message":
        return programs.heard(message.conn, message.data);
      case "desktop_closed":
        return programs.closed(message.conn);
      case "hello":
        return;
    }
    host.publishStatus();
    programs.changed();
  }

  /** What Settings asked for. Taking away happens at once; giving asks a person first. */
  private async choice(message: Exclude<FromSettingsMessage, { t: "get" }>): Promise<void> {
    const { running } = this;
    if (running === null) return;
    const { sessions } = running;
    switch (message.t) {
      case "remove_grant":
        return void sessions.removeGrant(message.thumbprint);
      case "set_unlock":
        return void (await sessions.setUnlockGrant(message.thumbprint, message.on));
      case "set_login":
        return void (await sessions.setLoginGrant(message.thumbprint, message.on));
      case "off":
        return this.turnOff(running);
    }
  }

  /** Ends what runs, waits for the lock, and only then asks the broker to turn the service off. */
  private async turnOff({ sessions, host }: Running): Promise<void> {
    if (this.turnedOff) return;
    this.turnedOff = true;
    this.deps.log("Screen sharing was turned off at this machine.");
    await sessions.setEnabled(false);
    await this.within(LAST_WORD_MS, sessions.idle());
    await this.within(RELOCK_WAIT_MS, sessions.controlGone());
    host.stop();
    this.link.send({ t: "hosting_off" });
  }

  private controlBlocked(): ScreenShareControlBlock | null {
    const screen = this.running?.screen;
    if (screen === undefined) return "helper_missing";
    if (screen.noDisplay()) return "no_display";
    return screen.front() === "other" ? "other_session" : null;
  }

  private recordLink(store: ScreenShareStore, link: ScreenShareHostLink): void {
    if (link !== "refused" && link !== "replaced") return;
    const at = new Date(this.deps.now()).toISOString();
    store.recordAudit({
      id: `link-${at}`,
      at,
      label: "This machine's screen service",
      shortId: "",
      mode: "view",
      outcome: "refused",
      reason: link === "refused" ? "host_refused" : "host_replaced",
      endedAt: at,
    });
  }

  /** What Settings shows, the oldest sessions first: `DesktopPrograms` cuts them to one line. */
  private state(): ScreenShareLocalState {
    const { store, sessions, host } = this.running!;
    return {
      platform: "linux",
      systemService: "on",
      supported: sessions.status().supported,
      enabled: store.enabled,
      link: host.state,
      screenRecording: true,
      storeHealthy: store.storeHealthy,
      storeWritable: store.storeWritable,
      grants: [...store.grants],
      controlGrants: [...store.controlGrants],
      unlockGrants: [...store.unlockGrants],
      loginGrants: [...store.loginGrants],
      controlBlocked: this.controlBlocked(),
      audit: [...store.audit],
      active: sessions.active(),
    };
  }
}
